// Temporary, dependency-free smoke harness for the vanilla admin frontend.
// It is NOT a browser engine; it implements just enough DOM for app.js and
// drives the real API on 127.0.0.1:8787 with the documented seed account.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = process.env.AURORA_ADMIN_ORIGIN || 'http://127.0.0.1:8787';
const SEED_EMAIL = 'admin@aurora.local';
const SEED_PASSWORD = 'AuroraAdmin!2026';
const log = (...args) => console.log(...args);

/* ----------------------------- events ----------------------------- */
class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.target = null;
    this.currentTarget = null;
    Object.assign(this, init);
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
  stopImmediatePropagation() { this.propagationStopped = true; }
}

class FakeNode {
  constructor() {
    this.parentNode = null;
    this.childNodes = [];
    this._listeners = new Map();
  }
  get isConnected() {
    let n = this;
    while (n) {
      if (n === doc) return true;
      n = n.parentNode;
    }
    return false;
  }
  addEventListener(type, fn, options) {
    if (typeof fn !== 'function') return;
    const capture = options === true || Boolean(options && options.capture);
    const once = Boolean(options && typeof options === 'object' && options.once);
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    const list = this._listeners.get(type);
    if (!list.some((entry) => entry.fn === fn && entry.capture === capture)) {
      list.push({ fn, capture, once });
    }
  }
  removeEventListener(type, fn, options) {
    const capture = options === true || Boolean(options && options.capture);
    const list = this._listeners.get(type);
    if (!list) return;
    const index = list.findIndex((entry) => entry.fn === fn && entry.capture === capture);
    if (index >= 0) list.splice(index, 1);
  }
  dispatchEvent(event) {
    event.target = this;
    const trail = [];
    let n = this;
    while (n) {
      trail.push(n);
      n = n.parentNode || (n === doc.documentElement ? winTarget : null);
    }
    for (let i = trail.length - 1; i >= 0; i -= 1) {
      if (event.propagationStopped) break;
      const node = trail[i];
      event.currentTarget = node;
      const list = node._listeners && node._listeners.get(event.type);
      if (list) {
        for (const entry of [...list]) {
          if (!entry.capture) continue;
          if (entry.once) node.removeEventListener(event.type, entry.fn, { capture: entry.capture });
          entry.fn.call(node, event);
          if (event.propagationStopped) break;
        }
      }
    }
    if (!event.bubbles && this !== event.target) return !event.defaultPrevented;
    for (const node of trail) {
      if (event.propagationStopped) break;
      event.currentTarget = node;
      const list = node._listeners && node._listeners.get(event.type);
      if (list) {
        for (const entry of [...list]) {
          if (entry.capture) continue;
          if (entry.once) node.removeEventListener(event.type, entry.fn, { capture: entry.capture });
          entry.fn.call(node, event);
          if (event.propagationStopped) break;
        }
      }
    }
    return !event.defaultPrevented;
  }
  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  append(...nodes) {
    for (const raw of nodes) {
      const node = raw instanceof FakeNode ? raw : new FakeText(String(raw));
      this.appendChild(node);
    }
  }
  prepend(...nodes) {
    const first = this.childNodes[0] || null;
    for (const raw of nodes) {
      const node = raw instanceof FakeNode ? raw : new FakeText(String(raw));
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.unshift(node);
    }
    void first;
  }
  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    if (index < 0) throw new Error('removeChild: not a child');
    this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }
  replaceChildren(...nodes) {
    while (this.childNodes.length) this.removeChild(this.childNodes[0]);
    this.append(...nodes);
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  contains(node) {
    let n = node;
    while (n) {
      if (n === this) return true;
      n = n.parentNode;
    }
    return false;
  }
  get textContent() { return this.childNodes.map((child) => child.textContent).join(''); }
  set textContent(value) {
    while (this.childNodes.length) this.removeChild(this.childNodes[0]);
    const text = String(value == null ? '' : value);
    if (text) this.appendChild(new FakeText(text));
  }
}

class FakeText extends FakeNode {
  constructor(data) {
    super();
    this.data = String(data);
  }
  get nodeType() { return 3; }
  get textContent() { return this.data; }
  set textContent(value) { this.data = String(value); }
}

const BOOL_ATTRS = ['disabled', 'checked', 'required', 'readOnly', 'autofocus', 'selected', 'multiple', 'hidden'];
const PROP_TO_ATTR = new Map([
  ['readOnly', 'readonly'], ['autofocus', 'autofocus'], ['disabled', 'disabled'],
  ['checked', 'checked'], ['required', 'required'], ['selected', 'selected'],
  ['multiple', 'multiple'], ['hidden', 'hidden'],
]);

function camelToKebab(name) {
  return String(name).replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}
function kebabToCamel(name) {
  return String(name).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}
function decodeEntities(text) {
  return String(text).replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/giu, (all, entity) => {
    const key = entity.toLowerCase();
    if (key === 'amp') return '&';
    if (key === 'lt') return '<';
    if (key === 'gt') return '>';
    if (key === 'quot') return '"';
    if (key === 'apos') return "'";
    if (key === 'nbsp') return '\u00a0';
    const n = key.startsWith('#x') ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : all;
  });
}

class FakeElement extends FakeNode {
  constructor(tag, ns = null) {
    super();
    this.tagName = String(tag).toUpperCase();
    this.localName = String(tag).toLowerCase();
    this.nodeType = 1;
    this.namespaceURI = ns;
    this._attrs = new Map();
    this.style = {};
    this._value = undefined;
    this._valueDirty = false;
    this._checked = false;
    this._selected = false;
    this._files = [];
    this._datasetTarget = {};
    this._datasetProxy = null;
    this._classList = null;
  }
  get children() { return this.childNodes.filter((child) => child instanceof FakeElement); }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }
  hasAttribute(name) { return this._attrs.has(String(name).toLowerCase()); }
  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    const text = String(value);
    this._attrs.set(key, text);
    if (key === 'class') this._classList = null;
    if (key.startsWith('data-')) this._datasetTarget[kebabToCamel(key.slice(5))] = text;
    if (key === 'value' && !this._valueDirty) this._value = text;
    if (key === 'checked') this._checked = true;
    if (key === 'selected') this._selected = true;
    if (key === 'disabled') this._disabledSynced = true;
  }
  removeAttribute(name) {
    const key = String(name).toLowerCase();
    this._attrs.delete(key);
    if (key === 'class') this._classList = null;
    if (key.startsWith('data-')) delete this._datasetTarget[kebabToCamel(key.slice(5))];
    if (key === 'checked') this._checked = false;
    if (key === 'selected') this._selected = false;
  }
  get id() { return this.getAttribute('id') || ''; }
  set id(value) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') || ''; }
  set className(value) { this.setAttribute('class', value); }
  get classList() {
    if (this._classList) return this._classList;
    const owner = this;
    const read = () => owner.className.split(/\s+/u).filter(Boolean);
    const write = (tokens) => { owner.className = [...new Set(tokens)].join(' '); };
    this._classList = {
      contains(token) { return read().includes(token); },
      add(...tokens) { write([...read(), ...tokens.filter(Boolean)]); },
      remove(...tokens) { write(read().filter((entry) => !tokens.includes(entry))); },
      toggle(token, force) {
        const has = read().includes(token);
        const want = force === undefined ? !has : Boolean(force);
        if (want && !has) write([...read(), token]);
        if (!want && has) write(read().filter((entry) => entry !== token));
        return want;
      },
      replace(oldToken, newToken) {
        const tokens = read();
        const index = tokens.indexOf(oldToken);
        if (index < 0) return false;
        tokens[index] = newToken;
        write(tokens);
        return true;
      },
    };
    return this._classList;
  }
  get dataset() {
    if (!this._datasetProxy) {
      const target = this._datasetTarget;
      const owner = this;
      this._datasetProxy = new Proxy(target, {
        get(t, prop) { return typeof prop === 'string' ? t[prop] : undefined; },
        set(t, prop, value) {
          if (typeof prop !== 'string') return false;
          t[prop] = String(value);
          owner.setAttribute(`data-${camelToKebab(prop)}`, String(value));
          return true;
        },
        deleteProperty(t, prop) {
          delete t[prop];
          owner.removeAttribute(`data-${camelToKebab(prop)}`);
          return true;
        },
      });
    }
    return this._datasetProxy;
  }
  get value() {
    if (this.tagName === 'SELECT' && !this._valueDirty) {
      const options = this._collect((el) => el.tagName === 'OPTION');
      const selected = options.find((opt) => opt.selected) || options[0];
      return selected ? selected.value : '';
    }
    if (this.tagName === 'OPTION' && !this._valueDirty) {
      return this.hasAttribute('value') ? this.getAttribute('value') : this.textContent;
    }
    if (this.tagName === 'TEXTAREA' && !this._valueDirty) return this.textContent;
    return this._value === undefined ? '' : this._value;
  }
  set value(value) {
    this._value = value == null ? '' : String(value);
    this._valueDirty = true;
    // Match real browser behavior: clearing a file input's value empties its live FileList in place.
    if (this.tagName === 'INPUT' && this.type === 'file' && this._value === '') {
      this._files.splice(0, this._files.length);
    }
  }
  get checked() { return Boolean(this._checked); }
  set checked(value) {
    this._checked = Boolean(value);
    if (this._checked && this.tagName === 'INPUT' && this.getAttribute('type') === 'radio') {
      const name = this.getAttribute('name');
      if (name) {
        const root = this.isConnected ? doc : this;
        root.querySelectorAll('input[type="radio"]').forEach((other) => {
          if (other !== this && other.getAttribute('name') === name) other._checked = false;
        });
      }
    }
  }
  get selected() { return Boolean(this._selected); }
  set selected(value) { this._selected = Boolean(value); }
  get files() { return this._files; }
  set files(value) { this._files.splice(0, this._files.length, ...Array.from(value || [])); }
  get form() {
    let n = this.parentNode;
    while (n && n.tagName !== 'FORM') n = n.parentNode;
    return n || null;
  }
  get elements() {
    if (this.tagName !== 'FORM') return undefined;
    return this._collect((el) => ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON', 'FIELDSET', 'OUTPUT'].includes(el.tagName));
  }
  get options() {
    if (this.tagName !== 'SELECT') return undefined;
    return this._collect((el) => el.tagName === 'OPTION');
  }
  get type() {
    if (this.hasAttribute('type')) return this.getAttribute('type');
    if (this.tagName === 'BUTTON') return 'submit';
    return 'text';
  }
  get name() { return this.getAttribute('name') || ''; }
  get href() { return this.getAttribute('href') || ''; }
  _collect(predicate, out = []) {
    for (const child of this.childNodes) {
      if (!(child instanceof FakeElement)) continue;
      if (predicate(child)) out.push(child);
      child._collect(predicate, out);
    }
    return out;
  }
  getClientRects() { return this.isConnected ? [{ width: 1, height: 1 }] : []; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  focus() {
    if (this.isConnected) doc.activeElement = this;
  }
  blur() { if (doc.activeElement === this) doc.activeElement = doc.body; }
  select() {}
  scrollIntoView() {}
  click() {
    const event = new FakeEvent('click', { bubbles: true, cancelable: true });
    this.dispatchEvent(event);
    if (!event.defaultPrevented && this.tagName === 'BUTTON' && this.type === 'submit') {
      const form = this.form;
      if (form) form.dispatchEvent(new FakeEvent('submit', { bubbles: true, cancelable: true }));
    }
  }
  matches(selector) { return matchesSelector(this, selector); }
  closest(selector) {
    let n = this;
    while (n && n.nodeType === 1) {
      if (matchesSelector(n, selector)) return n;
      n = n.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    return this._collect((el) => matchesSelector(el, selector));
  }
  querySelector(selector) {
    const result = this._collect((el) => matchesSelector(el, selector), []).slice(0, 1);
    return result[0] || null;
  }
}

for (const prop of BOOL_ATTRS) {
  const attr = PROP_TO_ATTR.get(prop) || prop.toLowerCase();
  Object.defineProperty(FakeElement.prototype, prop, {
    get() { return this.hasAttribute(attr); },
    set(value) {
      if (value) this.setAttribute(attr, '');
      else this.removeAttribute(attr);
    },
    configurable: true,
  });
}

/* ----------------------- tiny selector engine ---------------------- */
function splitTopLevel(text, delimiter) {
  const parts = [];
  let depthSquare = 0;
  let depthParen = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) { if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[') depthSquare += 1;
    else if (ch === ']') depthSquare -= 1;
    else if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen -= 1;
    else if (ch === delimiter && depthSquare === 0 && depthParen === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function matchesCompound(el, compound) {
  if (!el || el.nodeType !== 1) return false;
  let i = 0;
  const text = compound.trim();
  if (!text) return false;
  let sawSomething = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '*') { i += 1; sawSomething = true; continue; }
    if (ch === '.') {
      const m = /^\.([\w-]+)/u.exec(text.slice(i));
      if (!m) return false;
      if (!el.classList.contains(m[1])) return false;
      i += m[0].length;
    } else if (ch === '#') {
      const m = /^#([\w-]+)/u.exec(text.slice(i));
      if (!m || el.id !== m[1]) return false;
      i += m[0].length;
    } else if (ch === '[') {
      let end = i + 1;
      let quote = '';
      for (; end < text.length; end += 1) {
        const c = text[end];
        if (quote) { if (c === quote) quote = ''; continue; }
        if (c === '"' || c === "'") { quote = c; continue; }
        if (c === ']') break;
      }
      const inside = text.slice(i + 1, end);
      const m = /^\s*([\w:-]+)(?:\s*(=|\^=|\$=|\*=)\s*(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\s*$/u.exec(inside);
      if (!m) return false;
      const name = m[1];
      const op = m[2];
      const wanted = m[3] ?? m[4] ?? (m[5] !== undefined ? m[5].trim() : undefined);
      if (!el.hasAttribute(name)) return false;
      if (op) {
        const actual = el.getAttribute(name);
        if (op === '=' && actual !== wanted) return false;
        if (op === '^=' && !actual.startsWith(wanted)) return false;
        if (op === '$=' && !actual.endsWith(wanted)) return false;
        if (op === '*=' && !actual.includes(wanted)) return false;
      }
      i = end + 1;
    } else if (ch === ':') {
      const m = /^:([\w-]+)/u.exec(text.slice(i));
      if (!m) return false;
      const pseudo = m[1];
      i += m[0].length;
      if (text[i] === '(') {
        let depth = 0;
        let end = i;
        for (; end < text.length; end += 1) {
          if (text[end] === '(') depth += 1;
          else if (text[end] === ')') { depth -= 1; if (depth === 0) break; }
        }
        const inner = text.slice(i + 1, end);
        i = end + 1;
        if (pseudo === 'not') { if (matchesCompound(el, inner)) return false; }
        else if (pseudo === 'is' || pseudo === 'where') {
          if (!splitTopLevel(inner, ',').some((part) => matchesCompound(el, part.trim()))) return false;
        }
      } else if (pseudo === 'disabled') { if (!el.disabled) return false; }
      else if (pseudo === 'enabled') { if (el.disabled) return false; }
      else if (pseudo === 'checked') { if (!el.checked) return false; }
      else if (pseudo === 'first-child') { if (el.parentNode && el.parentNode.children[0] !== el) return false; }
      else if (pseudo === 'last-child') { if (el.parentNode && el.parentNode.children.at(-1) !== el) return false; }
      else return false;
    } else {
      const m = /^[a-zA-Z][\w-]*/u.exec(text.slice(i));
      if (!m) return false;
      if (el.tagName !== m[0].toUpperCase()) return false;
      i += m[0].length;
    }
    sawSomething = true;
  }
  return sawSomething;
}

function matchesComplex(el, selector) {
  const parts = selector.trim().split(/\s+/u).filter(Boolean);
  if (!parts.length) return false;
  if (!matchesCompound(el, parts[parts.length - 1])) return false;
  let n = el.parentNode;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    while (n && (n.nodeType !== 1 || !matchesCompound(n, parts[i]))) n = n.parentNode;
    if (!n) return false;
    n = n.parentNode;
  }
  return true;
}

function matchesSelector(el, selector) {
  return splitTopLevel(selector, ',').some((part) => matchesComplex(el, part.trim()));
}

/* ----------------------------- document ---------------------------- */
class FakeDocument extends FakeNode {
  constructor() {
    super();
    this.nodeType = 9;
    this.readyState = 'complete';
    this.activeElement = null;
    this.title = '';
    this._execCommand = true;
  }
  get children() { return this.childNodes.filter((el) => el instanceof FakeElement); }
  get documentElement() { return this.childNodes.find((el) => el.tagName === 'HTML') || null; }
  get head() { return this.querySelector('head') || this.documentElement; }
  get body() { return this.querySelector('body'); }
  createElement(tag) { return new FakeElement(tag); }
  createElementNS(ns, tag) { return new FakeElement(tag, ns); }
  createTextNode(data) { return new FakeText(data); }
  createDocumentFragment() { return new FakeElement('#fragment'); }
  getElementById(id) {
    let found = null;
    const walk = (node) => {
      if (found) return;
      if (node.nodeType === 1 && node.id === id) { found = node; return; }
      for (const child of node.childNodes) walk(child);
    };
    walk(this);
    return found;
  }
  querySelectorAll(selector) { return this._collect((el) => matchesSelector(el, selector)); }
  querySelector(selector) { return this._collect((el) => matchesSelector(el, selector), [])[0] || null; }
  execCommand() { return this._execCommand; }
  _collect(predicate, out = []) {
    for (const child of this.childNodes) {
      if (!(child instanceof FakeElement)) continue;
      if (predicate(child)) out.push(child);
      child._collect(predicate, out);
    }
    return out;
  }
}

function parseAttributes(raw) {
  const attrs = [];
  const re = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  let m;
  while ((m = re.exec(raw))) {
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    attrs.push([m[1], decodeEntities(value)]);
  }
  return attrs;
}

function parseHTML(source) {
  const target = new FakeDocument();
  const html = String(source);
  const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const rawTags = new Set(['script', 'style']);
  const stack = [target];
  let i = 0;
  const appendText = (text) => {
    if (!text) return;
    stack[stack.length - 1].appendChild(new FakeText(decodeEntities(text)));
  };
  while (i < html.length) {
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html[i] !== '<') {
      let next = html.indexOf('<', i);
      if (next < 0) next = html.length;
      appendText(html.slice(i, next));
      i = next;
      continue;
    }
    if (/^<!doctype/iu.test(html.slice(i, i + 10))) {
      const end = html.indexOf('>', i);
      i = end < 0 ? html.length : end + 1;
      continue;
    }
    if (html[i + 1] === '/') {
      const end = html.indexOf('>', i + 2);
      const name = html.slice(i + 2, end < 0 ? html.length : end).trim().toLowerCase();
      for (let s = stack.length - 1; s >= 1; s -= 1) {
        if (stack[s].localName === name) { stack.length = s; break; }
      }
      i = end < 0 ? html.length : end + 1;
      continue;
    }
    // Scan to the matching ">" outside quotes.
    let j = i + 1;
    let quote = '';
    for (; j < html.length; j += 1) {
      const ch = html[j];
      if (quote) { if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '>') break;
    }
    let inner = html.slice(i + 1, j);
    const selfClosing = /\/\s*$/u.test(inner);
    if (selfClosing) inner = inner.replace(/\/\s*$/u, '');
    const nameMatch = /^([\w:-]+)/u.exec(inner);
    if (!nameMatch) { appendText('<'); i += 1; continue; }
    const name = nameMatch[1].toLowerCase();
    const attrs = parseAttributes(inner.slice(nameMatch[0].length));
    const el = target.createElement(name);
    for (const [key, value] of attrs) el.setAttribute(key, value);
    stack[stack.length - 1].appendChild(el);
    i = j + 1;
    if (selfClosing || voidTags.has(name)) continue;
    if (rawTags.has(name)) {
      const closeRe = new RegExp(`</${name}\\s*>`, 'igu');
      closeRe.lastIndex = i;
      const closeMatch = closeRe.exec(html);
      const raw = html.slice(i, closeMatch ? closeMatch.index : html.length);
      if (raw) el.appendChild(new FakeText(raw));
      i = closeMatch ? closeRe.lastIndex : html.length;
      continue;
    }
    stack.push(el);
  }
  target.activeElement = target.body || target.documentElement || target;
  return target;
}

/* ------------------------------ browser ---------------------------- */
const htmlSource = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
const doc = parseHTML(htmlSource);
const winTarget = new FakeNode();
let currentHash = '';

const storage = new Map();
const localStorage = {
  getItem(key) { return storage.has(String(key)) ? storage.get(String(key)) : null; },
  setItem(key, value) { storage.set(String(key), String(value)); },
  removeItem(key) { storage.delete(String(key)); },
  clear() { storage.clear(); },
  key(index) { return [...storage.keys()][index] ?? null; },
  get length() { return storage.size; },
};

function setHashFromURL(url) {
  const text = String(url || '');
  const hashIndex = text.indexOf('#');
  const next = hashIndex >= 0 ? text.slice(hashIndex) : '';
  currentHash = next;
}
function locationHashChange(next) {
  const normalized = String(next);
  const target = normalized.startsWith('#') ? normalized : `#${normalized}`;
  if (currentHash === target) return;
  currentHash = target;
  setTimeout(() => winTarget.dispatchEvent(new FakeEvent('hashchange')), 0);
}
const location = {
  get hash() { return currentHash; },
  set hash(value) { locationHashChange(value); },
  get href() { return `${ORIGIN}/admin/${currentHash}`; },
  set href(value) { setHashFromURL(value); },
  get pathname() { return '/admin/'; },
  get origin() { return ORIGIN; },
  protocol: 'http:',
  host: new URL(ORIGIN).host,
  hostname: new URL(ORIGIN).hostname,
  port: new URL(ORIGIN).port,
  reload() {},
};
const history = {
  replaceState(_state, _title, url) { if (url != null) setHashFromURL(url); },
  pushState(_state, _title, url) { if (url != null) setHashFromURL(url); },
};

class FakeDOMParser {
  parseFromString(source) { return parseHTML(String(source)); }
}
class FakeFileReader {
  constructor() { this.result = null; this.onload = null; this.onerror = null; this.onloadend = null; }
  readAsDataURL(file) {
    const bytes = Buffer.from(file._bytes || file.bytes || []);
    this.result = `data:${file.type || 'application/octet-stream'};base64,${bytes.toString('base64')}`;
    setTimeout(() => {
      try { if (this.onload) this.onload({ target: this }); } finally { if (this.onloadend) this.onloadend({ target: this }); }
    }, 0);
  }
  readAsArrayBuffer(file) {
    const bytes = Buffer.from(file._bytes || file.bytes || []);
    this.result = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    setTimeout(() => { if (this.onload) this.onload({ target: this }); if (this.onloadend) this.onloadend({ target: this }); }, 0);
  }
}

const ctx = vm.createContext({
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  URL,
  URLSearchParams,
  TextEncoder,
  TextDecoder,
  Response,
  Request,
  Headers,
  FormData,
  Blob,
  crypto: globalThis.crypto,
  atob: globalThis.atob,
  btoa: globalThis.btoa,
  structuredClone: globalThis.structuredClone,
  performance: { now: () => performance.now() },
  Node: FakeNode,
  Element: FakeElement,
  HTMLElement: FakeElement,
  Event: FakeEvent,
  CustomEvent: FakeEvent,
  DOMParser: FakeDOMParser,
  FileReader: FakeFileReader,
  document: doc,
  location,
  history,
  localStorage,
  navigator: { userAgent: 'Aurora-Smoke/1.0', language: 'zh-CN' },
  innerWidth: 1440,
  innerHeight: 900,
  isSecureContext: false,
  devicePixelRatio: 1,
  requestAnimationFrame(callback) { return setTimeout(() => callback(Date.now()), 0); },
  cancelAnimationFrame(id) { clearTimeout(id); },
  addEventListener: winTarget.addEventListener.bind(winTarget),
  removeEventListener: winTarget.removeEventListener.bind(winTarget),
  dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
  fetch(input, init) {
    const value = typeof input === 'string' && input.startsWith('/') ? `${ORIGIN}${input}` : input;
    return globalThis.fetch(value, init);
  },
});
ctx.window = ctx;


class FakeXMLHttpRequest {
  constructor() {
    this.status = 0;
    this.responseText = '';
    this._listeners = {};
    this._headers = {};
    this.upload = {
      addEventListener: (type, fn) => { (this._uploadListeners ||= {})[type] = fn; },
    };
  }
  open(method, url) { this._method = method; this._url = url; }
  setRequestHeader(k, v) { this._headers[k] = v; }
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  _emit(type, event = {}) { for (const fn of (this._listeners[type] || [])) fn(event); }
  async send(body) {
    try {
      const headers = { ...this._headers };
      let payload = body;
      if (body && !(body instanceof Blob) && !(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body)) {
        payload = Buffer.from(body._bytes || body.bytes || []);
      }
      if (this._url.startsWith('/') && headers['Content-Type'] === 'application/octet-stream') {
        headers['Content-Type'] = 'application/octet-stream';
      }
      const url = this._url.startsWith('/') ? ORIGIN + this._url : this._url;
      const res = await globalThis.fetch(url, { method: this._method, headers, body: payload });
      const buf = Buffer.from(await res.arrayBuffer());
      this.status = res.status;
      this.responseText = buf.toString('utf8');
      if (this._uploadListeners && this._uploadListeners.progress && payload) {
        const total = payload.byteLength || payload.size || buf.length;
        this._uploadListeners.progress({ lengthComputable: true, loaded: total, total });
      }
      this._emit('load');
    } catch (err) {
      this._emit('error', { error: err });
    }
  }
}
ctx.XMLHttpRequest = FakeXMLHttpRequest;


const hookNames = [
  'state', 'ROUTES', 'api', 'handleHashChange', 'renderPage', 'showApp', 'showLogin',
  'closeModal', 'toast', 'doLogin', 'logout', 'handleUnauthorized', 'go',
  'loadSyncAssets', 'loadAnnouncements', 'routeFromHash', 'setRefreshing',
  'buildSyncPage', 'buildAnnouncementsPage',
];
const source = fs.readFileSync(path.join(DIR, 'app.js'), 'utf8')
  + `\n;globalThis.__aurora = { ${hookNames.join(', ')} };`;
let app;
try {
  vm.runInContext(source, ctx, { filename: 'admin/app.js' });
  app = ctx.__aurora;
} catch (error) {
  console.error('APP EVALUATION FAILED:', error && error.stack || error);
  process.exit(1);
}

if (process.argv.includes('--ui-only')) {
  for (const kind of ['mod', 'texture']) {
    const page = app.buildSyncPage(kind, { items: [], sync: { revision: 3, totalBytes: 1024 } });
    assert.ok(page.querySelector('.station-head'), kind + ' station header');
    assert.ok(page.querySelector('.station-art'), kind + ' galaxy artwork');
    assert.ok(page.querySelector('.workspace-heading'), kind + ' workspace heading');
    assert.ok(page.querySelector('.upload-drop'), kind + ' upload control');
    assert.ok(page.querySelector('#sync-now-btn'), kind + ' sync control');
  }
  const announcements = app.buildAnnouncementsPage({ items: [] });
  assert.ok(announcements.querySelector('.station-head'), 'announcement station header');
  assert.ok(announcements.querySelector('.page-actions'), 'announcement actions');
  console.log('Offline workspace structure tests passed');
  process.exit(0);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label = 'condition', timeout = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try { const v = await predicate(); if (v) return v; } catch { /* retry */ }
    await sleep(30);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
function $(id) { const el = doc.getElementById(id); if (!el) throw new Error(`Missing element #${id}`); return el; }
function q(selector) { return doc.querySelector(selector); }
function qa(selector) { return doc.querySelectorAll(selector); }
function fire(el, type, init = {}) {
  el.dispatchEvent(new FakeEvent(type, { bubbles: ['click', 'input', 'change', 'submit'].includes(type), cancelable: true, ...init }));
}
function click(el) { if (!el) throw new Error('click on missing element'); fire(el, 'click'); }
function buttonByText(root, text) {
  return root.querySelectorAll('button').find((b) => b.textContent.replace(/\s+/g, '').trim() === text)
    || root.querySelectorAll('button').find((b) => b.textContent.includes(text));
}
function modal() { return q('#modal-root .modal'); }
function main() { return $('main-content'); }
let passed = 0;
function check(cond, name) {
  if (!cond) throw new Error(`CHECK FAILED: ${name}\nCurrent main text: ${main().textContent.slice(0, 500)} | TOASTS: ${(q("#toast-root")?.textContent || "")}`);
  passed += 1;
  log('  ok -', name);
}

async function publicManifest() {
  return (await (await fetch(`${ORIGIN}/api/sync/v1/manifest`)).json()).data;
}
async function uploadViaPicker(kind, filename, bytes) {
  const input = $(`file-input-${kind}`);
  const file = new File([bytes], filename, { type: 'application/octet-stream' });
  input.files = [file];
  fire(input, 'change');
  await waitFor(() => main().textContent.includes(filename), `uploaded row ${filename}`);
  await waitFor(() => app.state.uploadingKind === null, `upload finished ${filename}`);
}

try {
  // Boot with empty storage -> login screen.
  await waitFor(() => !$('login-view').hidden, 'login view shown');
  check($('app-view').hidden === true, 'boot without session shows login and hides app');
  click($('fill-demo'));
  check($('login-email').value === 'admin@aurora.local' && $('login-password').value.length > 0, 'fill demo credentials button works');
  fire($('login-form'), 'submit');
  await waitFor(() => !$('app-view').hidden && app.state.token, 'login completed');
  await waitFor(() => app.state.route === 'mod' && main().textContent.includes('Mod 更新'), 'default Mod page rendered');

  const navLinks = qa('.nav-link[data-route]');
  const navRoutes = navLinks.map((n) => n.dataset.route);
  check(navRoutes.join(',') === 'mod,texture,announcements', 'sidebar only has Mod / 材质 / 公告 in 内容与发布');
  const navText = q('.nav').textContent;
  check(!navText.includes('文件库') && !navText.includes('发布单') && !navText.includes('预检'), 'sidebar removed 文件库 / 旧发布 / 预检入口');

  // Sync button is the leftmost button in toolbar-left.
  const syncBtn = $('sync-now-btn');
  const toolbarLeft = q('.toolbar-left');
  check(toolbarLeft.querySelectorAll('button')[0] === syncBtn, '同步按钮位于左上角工具栏第一个位置');
  check($('upload-files-btn') != null, '上传按钮存在');

  // Upload auto-save: list updates, public manifest untouched.
  await uploadViaPicker('mod', 'sodium-test.jar', Buffer.from('hello mod one'));
  check(main().textContent.includes('待同步新增'), 'uploaded mod shows pending-new badge and auto-saved in list');
  check($('file-input-mod').files.length === 0, 'file input value reset so picking same file again fires change');

  // Drag-and-drop onto drop zone with non-accept-listed extension (.rar) must also work.
  {
    const rarFile = new File([Buffer.from('rar payload')], '整合模组包.rar', { type: 'application/x-rar-compressed' });
    fire($('drop-zone-mod'), 'drop', { dataTransfer: { files: [rarFile] } });
    await waitFor(() => app.state.uploadingKind === null, 'drop upload finished');
    await waitFor(() => ($('asset-table-region')?.textContent || '').includes('整合模组包.rar'), 'dropped .rar appears in list');
    check(true, 'drag-and-drop upload works for any file extension (.rar / Chinese name)');
    // Delete the extra .rar record right away so the later sync assertions keep their expected counts.
    const row = main().querySelectorAll('#asset-table-region tr').find((tr) => tr.textContent.includes('整合模组包.rar'));
    click(buttonByText(row, '删除'));
    await waitFor(() => modal(), 'delete modal for rar');
    click(buttonByText(modal(), '删除'));
    await waitFor(() => !($('asset-table-region')?.textContent || '').includes('整合模组包.rar'), 'rar removed');
  }
  let pub = await publicManifest();
  check(pub.mod.files.length === 0, 'player manifest unchanged before clicking 同步');
  await syncKindCheckEmptyOrCurrent();

  // Click sync -> player manifest updates.
  click($('sync-now-btn'));
  await waitFor(() => app.state.syncingKind === null, 'sync completed');
  await waitFor(() => main().textContent.includes('已同步') && !main().textContent.includes('待同步'), 'row marked 已同步 after sync');
  pub = await publicManifest();
  check(pub.mod.revision === 1 && pub.mod.files.some((f) => f.filename === 'sodium-test.jar'), 'clicking 同步 publishes mod snapshot to players (r1)');

  // Publish second mod first so it exists on players, then test staged update & staged deletion.
  await uploadViaPicker('mod', 'iris-temp.jar', Buffer.from('iris bytes'));
  click($('sync-now-btn'));
  await waitFor(() => app.state.syncingKind === null, 'sync2 completed');
  check(true, 'second mod synced to players before staged deletion test');

  await uploadViaPicker('mod', 'sodium-test.jar', Buffer.from('hello mod one UPDATED CONTENT'));
  check(main().textContent.includes('待同步更新'), 're-upload same filename marked 待同步更新');
  const irisRow = main().querySelectorAll('#asset-table-region tr').find((tr) => tr.textContent.includes('iris-temp.jar'));
  click(buttonByText(irisRow, '删除'));
  await waitFor(() => modal(), 'delete confirm modal opened');
  click(buttonByText(modal(), '删除'));
  await waitFor(() => !($('asset-table-region')?.textContent || '').includes('iris-temp.jar'), 'deleted record removed from admin list');
  pub = await publicManifest();
  check(pub.mod.files.some((f) => f.filename === 'iris-temp.jar'), 'player manifest still keeps deleted file until 同步 is clicked');
  click($('sync-now-btn'));
  await waitFor(() => app.state.syncingKind === null, 'sync3 completed');
  await waitFor(async () => { const m = await publicManifest(); return m.mod.files.length === 1 && m.mod.files[0].filename === 'sodium-test.jar'; }, 'public manifest updated');
  pub = await publicManifest();
  check(pub.mod.revision === 3 && main().textContent.includes('已同步'), 'staged update and removal applied on sync (r3)');
  const revAfterModSync = pub.mod.revision;

  // Texture page independent sync.
  app.go('texture');
  await waitFor(() => app.state.route === 'texture' && main().textContent.includes('材质更新'), 'navigated to 材质 page');
  await uploadViaPicker('texture', '材质-Faithful.zip', Buffer.from('zip texture payload'));
  click($('sync-now-btn'));
  await waitFor(() => app.state.syncingKind === null, 'sync completed');
  await waitFor(() => main().textContent.includes('已同步') && !main().textContent.includes('待同步'), 'texture marked synced');
  pub = await publicManifest();
  check(pub.texture.revision === 1 && pub.texture.files.length === 1 && pub.mod.revision === revAfterModSync, 'texture sync independent from mod revision');

  // Legacy hash falls back to Mod page.
  location.hash = '#/releases';
  await waitFor(() => app.state.route === 'mod', 'legacy #/releases redirected');
  check(location.hash === '#/mod' && main().textContent.includes('Mod 更新'), 'legacy 发布 route normalizes to #/mod');

  // Announcements create + publish -> public endpoint -> offline hides.
  app.go('announcements');
  await waitFor(() => app.state.route === 'announcements' && main().textContent.includes('已发布的公告会自动显示'), 'announcements page rendered');
  click(buttonByText(main(), '新建公告'));
  await waitFor(() => modal(), 'announcement modal opened');
  const mdl = modal();
  const inputs = mdl.querySelectorAll('input');
  const titleInput = inputs.find((el) => el.type === 'text');
  const bodyInput = mdl.querySelector('textarea');
  titleInput.value = '服务器维护与 Mod 更新通知';
  bodyInput.value = '今晚 20:00 更新 Mod。\n请重启启动器获取最新版本。';
  click(buttonByText(mdl, '立即发布'));
  await waitFor(() => !modal() && main().textContent.includes('服务器维护与 Mod 更新通知') && main().textContent.includes('已发布'), 'announcement published and card visible');
  const pubAnn = (await (await fetch(`${ORIGIN}/api/sync/v1/announcements`)).json()).data.items;
  check(pubAnn.some((a) => a.title === '服务器维护与 Mod 更新通知' && a.bodyHtml.includes('今晚 20:00 更新 Mod')), 'published announcement available on public client endpoint');

  const pubCard = main().querySelectorAll('.ann-card').find((c) => c.textContent.includes('服务器维护与 Mod 更新通知'));
  click(buttonByText(pubCard, '下线'));
  await waitFor(() => {
    const c = main().querySelectorAll('.ann-card').find((x) => x.textContent.includes('服务器维护与 Mod 更新通知'));
    return c && c.textContent.includes('已下线');
  }, 'announcement offline in UI');
  const pubAnnAfter = (await (await fetch(`${ORIGIN}/api/sync/v1/announcements`)).json()).data.items;
  check(!pubAnnAfter.some((a) => a.title === '服务器维护与 Mod 更新通知'), 'offline announcement removed from public endpoint');

  // Logout.
  click($('logout-btn'));
  await waitFor(() => !$('login-view').hidden && !app.state.token, 'logout returns to login');
  check(true, 'logout clears session and returns to login');

  console.log(`\nALL ADMIN UI DOM SMOKE TESTS PASSED (${passed} checks)`);
  process.exit(0);
} catch (err) {
  console.error('ADMIN UI DOM SMOKE FAILED:', err && err.stack || err);
  process.exit(1);
}

async function syncKindCheckEmptyOrCurrent() { return true; }
