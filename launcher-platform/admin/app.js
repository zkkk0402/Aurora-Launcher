/* Aurora · 简化管理后台
 * 仅包含：Mod、材质（上传自动保存 + 列表 + 左上角同步）与公告管理。
 */
'use strict';

const API_BASE = '/api/admin/v1';
const SESSION_KEY = 'aurora.admin.session.v1';
const SVG_NS = 'http://www.w3.org/2000/svg';
const APP_NAME = 'Aurora 同步控制台';

const KIND_META = {
  mod: {
    route: 'mod',
    label: 'Mod',
    kind: 'mod',
    iconName: 'package',
    title: 'Mod 更新',
    eyebrow: 'MOD SYNC',
    desc: '上传 Mod 文件后会自动保存到下方列表。只有点击左上角「同步」，玩家启动器才会收到变更。',
    accept: '.jar,.zip,.disabled',
    targetHint: '玩家目录：游戏目录 / mods',
  },
  texture: {
    route: 'texture',
    label: '材质',
    kind: 'texture',
    iconName: 'palette',
    title: '材质更新',
    eyebrow: 'TEXTURE SYNC',
    desc: '上传材质包后会自动保存到下方列表。只有点击左上角「同步」，玩家启动器才会收到变更。',
    accept: '.zip,.jar',
    targetHint: '玩家目录：游戏目录 / resourcepacks',
  },
};

const ROUTES = {
  mod: { label: 'Mod', load: () => loadSyncAssets('mod'), view: (data) => buildSyncPage('mod', data) },
  texture: { label: '材质', load: () => loadSyncAssets('texture'), view: (data) => buildSyncPage('texture', data) },
  announcements: { label: '公告', load: loadAnnouncements, view: buildAnnouncementsPage },
};

const state = {
  token: null,
  admin: null,
  expiresAt: null,
  route: 'mod',
  pageData: null,
  refreshing: false,
  renderVersion: 0,
  keyword: '',
  announcementFilter: 'all',
  syncingKind: null,
  uploadingKind: null,
  uploadTasks: [],
  uploadTasksKind: null,
};

/* ------------------------------ 基础工具 ------------------------------ */

function $(id) { return document.getElementById(id); }

function nextId(prefix = 'ui') {
  nextId.n = (nextId.n || 0) + 1;
  return `${prefix}-${nextId.n}`;
}

function flatten(children, out = []) {
  for (const child of children) {
    if (child == null || child === false || child === true) continue;
    if (Array.isArray(child)) flatten(child, out);
    else if (child instanceof Node) out.push(child);
    else out.push(document.createTextNode(String(child)));
  }
  return out;
}

const BOOLEAN_PROPS = new Set([
  'value', 'checked', 'disabled', 'required', 'readOnly', 'autofocus',
  'selected', 'multiple', 'hidden',
]);

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  const a = attrs || {};
  for (const [key, value] of Object.entries(a)) {
    if (value == null || value === false || value === true) continue;
    if (key === 'class') el.className = Array.isArray(value) ? value.filter(Boolean).join(' ') : String(value);
    else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
    else if (key === 'dataset' && typeof value === 'object') Object.assign(el.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (!BOOLEAN_PROPS.has(key)) el.setAttribute(key, String(value));
  }
  for (const key of BOOLEAN_PROPS) {
    if (key in a && a[key] !== undefined && a[key] !== null) el[key] = a[key];
  }
  el.append(...flatten(children));
  return el;
}

function icon(name, extraClass = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', `icon${extraClass ? ` ${extraClass}` : ''}`);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

function spinner(extraClass = '') {
  return h('span', { class: `spinner${extraClass ? ` ${extraClass}` : ''}`, 'aria-hidden': 'true' });
}

function errorText(error) {
  if (!error) return '发生未知错误，请稍后重试。';
  if (typeof error === 'string') return error;
  return error.message || '发生未知错误，请稍后重试。';
}

function fmtBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let value = n;
  while (value >= 1024 && idx < units.length - 1) { value /= 1024; idx += 1; }
  return `${value >= 100 || idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}

function fmtDateTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function plainTextToHtml(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  return lines.map((line) => line.trim() ? `<p>${escapeHtml(line)}</p>` : '').filter(Boolean).join('');
}

function htmlToPlainText(html) {
  const raw = String(html || '')
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  const map = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
  return raw.replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (m) => map[m] || m).replace(/\n{3,}/g, '\n\n').trim();
}

/* ------------------------------ API 封装 ------------------------------ */

class ApiError extends Error {
  constructor(message, { status = 0, code = '', silent = false } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.silent = silent;
  }
}

async function api(path, { method = 'GET', body, auth = true } = {}) {
  const tokenAtRequest = state.token;
  const headers = { Accept: 'application/json' };
  if (auth && tokenAtRequest) headers.Authorization = `Bearer ${tokenAtRequest}`;
  const init = { method, headers, cache: 'no-store' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(API_BASE + path, init);
  } catch {
    throw new ApiError('无法连接后台服务，请确认后台已启动后重试。', { code: 'NETWORK_ERROR' });
  }
  const text = await response.text().catch(() => '');
  let payload = null;
  if (text) { try { payload = JSON.parse(text); } catch { payload = null; } }
  if (!response.ok) {
    const info = (payload && payload.error) || {};
    const message = info.message || (response.status === 401 ? '登录状态已失效，请重新登录。' : `请求失败（HTTP ${response.status}）。`);
    const err = new ApiError(message, { status: response.status, code: info.code || '' });
    if (response.status === 401 && auth && state.token && tokenAtRequest === state.token) {
      handleUnauthorized(message);
      err.silent = true;
    }
    throw err;
  }
  return payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload;
}

function uploadRawFile(kind, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const url = `${API_BASE}/sync/assets?kind=${encodeURIComponent(kind)}&filename=${encodeURIComponent(file.name)}`;
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable && typeof onProgress === 'function') onProgress(Math.round((event.loaded / event.total) * 100));
    });
    xhr.addEventListener('load', () => {
      let payload = null;
      try { payload = JSON.parse(xhr.responseText || 'null'); } catch { payload = null; }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(payload && 'data' in payload ? payload.data : payload);
      } else {
        const message = payload?.error?.message || `上传失败（HTTP ${xhr.status}）`;
        if (xhr.status === 401) handleUnauthorized(message);
        reject(new ApiError(message, { status: xhr.status, silent: xhr.status === 401 }));
      }
    });
    xhr.addEventListener('error', () => reject(new ApiError('网络连接中断，文件上传失败。')));
    xhr.addEventListener('abort', () => reject(new ApiError('上传已取消。')));
    xhr.send(file);
  });
}

/* ------------------------------ Toast ------------------------------ */

const TOAST_ICONS = { success: 'check-circle', error: 'x-circle', warning: 'alert', info: 'info' };

function toast(message, type = 'info', { title = '', timeout = 4200 } = {}) {
  const root = $('toast-root');
  if (!root) return () => {};
  const tone = TOAST_ICONS[type] ? type : 'info';
  let gone = false;
  let timer = null;
  const dismiss = () => {
    if (gone) return;
    gone = true;
    window.clearTimeout(timer);
    el.classList.add('is-leaving');
    window.setTimeout(() => el.remove(), 200);
  };
  const el = h('div', { class: `toast toast-${tone}`, role: tone === 'error' ? 'alert' : 'status' },
    h('span', { class: 'toast-icon' }, icon(TOAST_ICONS[tone])),
    h('div', { class: 'toast-message' },
      title ? h('strong', { style: { display: 'block', marginBottom: '2px' } }, title) : null,
      message == null ? '' : String(message)),
    h('button', { class: 'toast-close', type: 'button', 'aria-label': '关闭提示', onclick: dismiss }, icon('x')));
  root.appendChild(el);
  while (root.children.length > 5) root.firstElementChild.remove();
  timer = window.setTimeout(dismiss, timeout);
  return dismiss;
}

/* ------------------------------ 会话与路由 ------------------------------ */

function loadStoredSession() {
  try {
    const raw = window.localStorage.getItem(SESSION_KEY);
    const value = raw ? JSON.parse(raw) : null;
    return value && typeof value.token === 'string' && value.token ? value : null;
  } catch { return null; }
}

function saveStoredSession() {
  try {
    window.localStorage.setItem(SESSION_KEY, JSON.stringify({
      token: state.token, expiresAt: state.expiresAt, admin: state.admin,
    }));
  } catch { /* ignore */ }
}

function clearStoredSession() {
  try { window.localStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
}

function resetSessionState() {
  state.token = null;
  state.admin = null;
  state.expiresAt = null;
  state.pageData = null;
  state.renderVersion += 1;
}

function setSidebarOpen(open) {
  document.body.classList.toggle('sidebar-open', Boolean(open));
  const toggle = $('menu-toggle');
  if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function showLogin(message = '') {
  closeModal(undefined, { force: true });
  setSidebarOpen(false);
  setRefreshing(false);
  if ($('app-view')) $('app-view').hidden = true;
  if ($('login-view')) $('login-view').hidden = false;
  document.body.classList.remove('modal-open');
  document.title = `登录 · ${APP_NAME}`;
  const box = $('login-error');
  const label = $('login-error-text');
  if (box && label) {
    label.textContent = message;
    box.hidden = !message;
  }
}

function showApp() {
  if ($('login-view')) $('login-view').hidden = true;
  if ($('app-view')) $('app-view').hidden = false;
  const admin = state.admin || {};
  const name = admin.displayName || '管理员';
  if ($('profile-avatar')) $('profile-avatar').textContent = name.trim()[0] || '管';
  if ($('profile-name')) $('profile-name').textContent = name;
  if ($('profile-email')) $('profile-email').textContent = admin.email || '—';
}

function handleUnauthorized(message = '登录状态已失效，请重新登录。') {
  const hadToken = Boolean(state.token);
  resetSessionState();
  clearStoredSession();
  showLogin(hadToken ? message : '');
}

async function doLogin(email, password) {
  const data = await api('/auth/login', { method: 'POST', body: { email, password }, auth: false });
  if (!data || typeof data.token !== 'string') throw new ApiError('登录响应缺少访问令牌。');
  state.token = data.token;
  state.admin = data.admin || { email };
  state.expiresAt = data.expiresAt || null;
  saveStoredSession();
  showApp();
  const route = routeFromHash();
  if (!ROUTES[rawRouteFromHash()]) history.replaceState(null, '', `#/${route}`);
  await renderPage(route);
  toast(`欢迎回来，${state.admin.displayName || state.admin.email || '管理员'}`, 'success', { timeout: 2600 });
}

function rawRouteFromHash() {
  return String(location.hash || '').replace(/^#\/?/, '').split(/[?&#]/)[0];
}

function routeFromHash() {
  const raw = rawRouteFromHash();
  return Object.prototype.hasOwnProperty.call(ROUTES, raw) ? raw : 'mod';
}

function go(route) {
  if (!ROUTES[route]) route = 'mod';
  const next = `#/${route}`;
  if (location.hash === next) {
    if (state.token) renderPage(route);
  } else {
    location.hash = next;
  }
}

function handleHashChange() {
  if (!state.token) return;
  const raw = rawRouteFromHash();
  const route = routeFromHash();
  if (!ROUTES[raw]) history.replaceState(null, '', `#/${route}`);
  if (route !== state.route) {
    closeModal(undefined, { force: true });
    state.keyword = '';
    renderPage(route);
  }
}

async function logout() {
  try { await api('/auth/logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
  resetSessionState();
  clearStoredSession();
  showLogin('已退出登录。');
}

/* ------------------------------ 模态框与表单 ------------------------------ */

let modalCtx = null;

function closeModal(result = undefined, { force = false } = {}) {
  const current = modalCtx;
  if (!current) return false;
  if (current.locked && !force) return false;
  modalCtx = null;
  document.removeEventListener('keydown', current.onKeyDown, true);
  current.backdrop.remove();
  document.body.classList.remove('modal-open');
  if (typeof current.onClose === 'function') current.onClose(result);
  return true;
}

function openModal({ title, subtitle = '', content, footer = [], onClose = null }) {
  if (modalCtx) closeModal(undefined, { force: true });
  const closeBtn = h('button', { class: 'icon-btn modal-close', type: 'button', 'aria-label': '关闭对话框', onclick: () => closeModal('close') }, icon('x'));
  const body = h('div', { class: 'modal-body' }, content);
  const dialog = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
    h('div', { class: 'modal-head' },
      h('div', { class: 'modal-head-main' }, h('h2', { class: 'modal-title' }, title), subtitle ? h('p', { class: 'modal-sub' }, subtitle) : null),
      closeBtn),
    body,
    footer.length ? h('div', { class: 'modal-foot' }, footer) : null);
  const backdrop = h('div', { class: 'modal-backdrop' }, dialog);
  backdrop.addEventListener('mousedown', (event) => { if (event.target === backdrop && !modalCtx.locked) closeModal('backdrop'); });
  const onKeyDown = (event) => {
    if (modalCtx && event.key === 'Escape' && !modalCtx.locked) {
      event.preventDefault();
      closeModal('escape');
    }
  };
  const ctx = {
    backdrop, body, locked: false, onClose, onKeyDown,
    close: (result) => closeModal(result),
    setLocked(v) { if (modalCtx) modalCtx.locked = Boolean(v); closeBtn.disabled = Boolean(v); },
  };
  modalCtx = ctx;
  $('modal-root').appendChild(backdrop);
  document.body.classList.add('modal-open');
  document.addEventListener('keydown', onKeyDown, true);
  return ctx;
}

function confirmDialog({ title, message, confirmLabel = '确认', tone = 'danger', onConfirm }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const errBox = h('div', { class: 'modal-error', role: 'alert', hidden: true });
    const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => { closeModal('cancel'); } }, '取消');
    const okBtn = h('button', {
      class: `btn ${tone === 'danger' ? 'btn-danger' : 'btn-primary'}`,
      type: 'button',
      onclick: async () => {
        okBtn.disabled = true;
        cancelBtn.disabled = true;
        errBox.hidden = true;
        try {
          if (onConfirm) await onConfirm();
          modal.setLocked(false);
          closeModal(true);
        } catch (err) {
          modal.setLocked(false);
          okBtn.disabled = false;
          cancelBtn.disabled = false;
          if (!err || !err.silent) { errBox.textContent = errorText(err); errBox.hidden = false; }
        }
      },
    }, h('span', { class: 'btn-label' }, confirmLabel));
    const modal = openModal({
      title,
      content: h('div', {}, h('p', { style: { lineHeight: '1.7', color: 'var(--text-2)' } }, message), h('div', { style: { marginTop: '12px' } }, errBox)),
      footer: [cancelBtn, okBtn],
      onClose: (result) => finish(result === true),
    });
  });
}

function setButtonBusy(button, busy, busyLabel = '') {
  if (!button) return;
  const label = button.querySelector('.btn-label');
  if (busy) {
    if (!button.dataset.idleLabel) button.dataset.idleLabel = label ? label.textContent : button.textContent;
    button.classList.add('is-loading');
    button.disabled = true;
    if (label && busyLabel) label.textContent = busyLabel;
  } else {
    button.classList.remove('is-loading');
    button.disabled = false;
    if (label && button.dataset.idleLabel) label.textContent = button.dataset.idleLabel;
  }
}

function formField(label, control, hint = '', required = false) {
  return h('div', { class: 'field' },
    h('label', { class: 'field-label', for: control.id || (control.id = nextId('field')) },
      label, required ? h('span', { class: 'req' }, '*') : null),
    control,
    hint ? h('div', { class: 'field-hint' }, hint) : null);
}

function badge(text, tone = 'neutral') {
  return h('span', { class: `badge badge-${tone}` }, text);
}

/* ------------------------------ 页面框架 ------------------------------ */

function loadingState(text) {
  return h('div', { class: 'card' }, h('div', { class: 'state-block' }, spinner('spinner--lg'), h('div', { class: 'state-title' }, text)));
}

function errorState(error, retry) {
  return h('div', { class: 'card' }, h('div', { class: 'state-block' },
    h('div', { class: 'state-icon state-icon--error' }, icon('alert')),
    h('div', { class: 'state-title' }, '加载失败'),
    h('div', { class: 'state-desc' }, errorText(error)),
    h('div', { class: 'state-actions' }, h('button', { class: 'btn btn-primary', type: 'button', onclick: retry }, icon('refresh'), h('span', { class: 'btn-label' }, '重试')))));
}

function emptyState({ iconName = 'folder', title, desc, action = null }) {
  return h('div', { class: 'state-block' },
    h('div', { class: 'state-icon state-icon--empty' }, icon(iconName)),
    h('div', { class: 'state-title' }, title),
    h('div', { class: 'state-desc' }, desc),
    action ? h('div', { class: 'state-actions' }, action) : null);
}

function updateChrome(route) {
  const meta = ROUTES[route] || ROUTES.mod;
  document.title = `${meta.label} · ${APP_NAME}`;
  document.querySelectorAll('.nav-link[data-route]').forEach((link) => {
    const active = link.dataset.route === route;
    link.classList.toggle('is-active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if ($('topbar-crumb')) $('topbar-crumb').textContent = meta.label;
  setSidebarOpen(false);
  window.dispatchEvent(new Event('aurora:navigate'));
}

async function renderPage(route, { showLoading = true, quiet = false } = {}) {
  const safeRoute = ROUTES[route] ? route : 'mod';
  const version = ++state.renderVersion;
  state.route = safeRoute;
  const content = $('main-content');
  if (!content) return false;
  for (const animation of content.getAnimations?.() || []) animation.cancel();
  updateChrome(safeRoute);
  const hasPage = Boolean(content.querySelector('.page'));
  const animate = () => content.animate && !document.documentElement.classList.contains('motion-off') &&
    !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (showLoading && !hasPage) content.replaceChildren(loadingState(`正在加载${ROUTES[safeRoute].label}…`));
  content.classList.add('is-navigating');
  try {
    const data = await ROUTES[safeRoute].load();
    if (version !== state.renderVersion || !state.token) return false;
    if (hasPage && content.dataset.currentRoute !== safeRoute && animate()) {
      try {
        await content.animate([
          { opacity: 1, transform: 'translateY(0)', filter: 'blur(0)' },
          { opacity: 0, transform: 'translateY(-10px) scale(.99)', filter: 'blur(5px)' },
        ], { duration: 180, easing: 'cubic-bezier(.4,0,1,1)', fill: 'forwards' }).finished;
      } catch { return false; }
      if (version !== state.renderVersion) return false;
    }
    state.pageData = data;
    content.replaceChildren(...flatten([ROUTES[safeRoute].view(data)]));
    for (const animation of content.getAnimations?.() || []) animation.cancel();
    content.dataset.currentRoute = safeRoute;
    if (animate() && (showLoading || !hasPage)) {
      content.animate([
        { opacity: 0, filter: 'blur(7px)' },
        { opacity: 1, filter: 'blur(0)' },
      ], { duration: 420, easing: 'cubic-bezier(.16,1,.3,1)' });
      content.querySelectorAll('.page > *').forEach((section, index) => {
        if (!section.animate || index > 6) return;
        section.animate([
          { opacity: 0, transform: 'translateY(18px) scale(.99)' },
          { opacity: 1, transform: 'translateY(0) scale(1)' },
        ], { duration: 480, delay: index * 45, fill: 'backwards', easing: 'cubic-bezier(.16,1,.3,1)' });
      });
    }
    return true;
  } catch (error) {
    if (version !== state.renderVersion || error?.silent) return false;
    for (const animation of content.getAnimations?.() || []) animation.cancel();
    content.replaceChildren(errorState(error, () => renderPage(safeRoute)));
    if (!quiet) toast(errorText(error), 'error', { title: '加载失败' });
    return false;
  } finally {
    if (version === state.renderVersion) content.classList.remove('is-navigating');
  }
}

function setRefreshing(busy) {
  state.refreshing = Boolean(busy);
  const btn = $('global-refresh');
  if (btn) { btn.disabled = busy; btn.classList.toggle('is-spinning', busy); }
}

/* ------------------------------ Mod / 材质页 ------------------------------ */

async function loadSyncAssets(kind) {
  if (kind === 'texture') {
    const [assetData, bundleData] = await Promise.all([
      api(`/sync/assets?kind=${encodeURIComponent(kind)}`),
      api('/sync/bundles'),
    ]);
    return Object.assign({}, assetData, { bundlePanel: bundleData });
  }
  return api(`/sync/assets?kind=${encodeURIComponent(kind)}`);
}

function syncSummaryText(sync) {
  if (!sync || !sync.pendingChanges) return '当前列表已与玩家同步';
  const parts = [];
  if (sync.added) parts.push(`新增 ${sync.added}`);
  if (sync.updated) parts.push(`更新 ${sync.updated}`);
  if (sync.removed) parts.push(`移除 ${sync.removed}`);
  return `待同步：${parts.join(' · ')}`;
}

function itemStatusBadge(item) {
  if (item.synced) return badge('已同步', 'success');
  return badge(item.published ? '待同步更新' : '待同步新增', 'warning');
}

async function syncKind(kind) {
  if (state.syncingKind) return;
  state.syncingKind = kind;
  renderCurrentPreserveInputs();
  try {
    const result = await api('/sync/publish', { method: 'POST', body: { kind } });
    const label = kind === 'mod' ? 'Mod' : '材质';
    if (result && result.changed) {
      toast(`${label} 已同步给玩家，当前同步版本 r${result.revision}。`, 'success', { title: '同步成功', timeout: 5200 });
    } else {
      toast(`当前${label}已与玩家端一致，无需更新。`, 'info', { title: '已是最新' });
    }
    await renderPage(state.route, { showLoading: false, quiet: true });
  } catch (err) {
    if (!err?.silent) toast(errorText(err), 'error', { title: '同步失败' });
  } finally {
    state.syncingKind = null;
    renderCurrentPreserveInputs();
  }
}

function renderCurrentPreserveInputs() {
  if (!state.pageData || !state.token) return;
  const content = $('main-content');
  if (!content) return;
  content.replaceChildren(...flatten([ROUTES[state.route].view(state.pageData)]));
}

async function handleFilesChosen(kind, fileList) {
  try {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    if (state.uploadingKind || state.syncingKind) {
      toast('当前有正在上传或同步的任务，请等它完成后再添加文件。', 'warning');
      return;
    }
    await runUploadBatch(kind, files);
  } catch (err) {
    state.uploadingKind = null;
    if (!err || !err.silent) toast('上传过程中出现异常：' + errorText(err), 'error', { title: '上传异常', timeout: 8000 });
    if (state.token && state.route === kind) renderPage(kind, { showLoading: false, quiet: true });
  }
}

async function runUploadBatch(kind, files) {
  state.uploadingKind = kind;
  state.uploadTasksKind = kind;
  state.uploadTasks = files.map((file) => ({ id: nextId('up'), name: file.name, size: file.size, progress: 0, status: 'queued', message: '等待上传' }));
  if (state.route === kind) renderCurrentPreserveInputs();

  let savedCount = 0;
  let failCount = 0;
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const task = state.uploadTasks[i];
    task.status = 'uploading';
    task.message = '上传中';
    if (state.route === kind) renderCurrentPreserveInputs();
    try {
      await uploadRawFile(kind, file, (pct) => { task.progress = pct; updateUploadTaskDom(task); });
      task.progress = 100;
      task.status = 'done';
      task.message = '已自动保存';
      savedCount += 1;
    } catch (err) {
      if (err?.silent) break;
      task.status = 'error';
      task.message = errorText(err);
      failCount += 1;
    }
    if (state.route === kind) renderCurrentPreserveInputs();
  }

  state.uploadingKind = null;
  try {
    state.pageData = await loadSyncAssets(kind);
  } catch (err) {
    if (!err?.silent) toast(errorText(err), 'error', { title: '刷新列表失败' });
  }
  if (state.route === kind) renderCurrentPreserveInputs();
  const firstError = state.uploadTasks.find((t) => t.status === 'error')?.message || '';
  if (savedCount > 0) {
    toast(`${savedCount} 个文件已自动保存到后台列表。点击左上角「同步」后玩家才会收到更新。${failCount ? ` 失败 ${failCount} 个：${firstError}` : ''}`, failCount ? 'warning' : 'success', {
      title: failCount ? `部分完成（${failCount} 个失败）` : '上传完成',
      timeout: 6200,
    });
  } else if (failCount > 0) {
    toast(`${failCount} 个文件上传失败：${firstError}`, 'error', { title: '上传失败', timeout: 8000 });
  }
  if (failCount === 0) {
    const batchId = state.uploadTasks[0]?.id;
    window.setTimeout(() => {
      if (state.uploadingKind || state.uploadTasks[0]?.id !== batchId) return;
      state.uploadTasks = [];
      if (state.route === kind) renderCurrentPreserveInputs();
    }, 5000);
  }
}

function updateUploadTaskDom(task) {
  const row = document.querySelector(`[data-upload-id="${task.id}"]`);
  if (!row) return;
  const bar = row.querySelector('.aurora-progress-bar');
  if (bar) bar.style.width = `${task.progress}%`;
  const statusEl = row.querySelector('.aurora-upload-status');
  if (statusEl) statusEl.textContent = task.message;
}

function buildUploadTaskList(kind) {
  if (!state.uploadTasks.length || state.uploadTasksKind !== kind) return null;
  return h('div', { class: 'card', style: { marginBottom: '14px' } },
    h('div', { class: 'card-body', style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
      h('div', { class: 'toolbar-note', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
        h('span', {}, state.uploadingKind === kind ? '上传进度（自动保存到后台库）' : '最近上传记录'),
        state.uploadingKind !== kind ? h('button', {
          class: 'btn btn-xs btn-plain', type: 'button',
          onclick: () => { state.uploadTasks = []; renderCurrentPreserveInputs(); },
        }, '清除记录') : null),
      state.uploadTasks.map((task) => h('div', {
        class: 'aurora-upload-row', dataset: { uploadId: task.id },
        style: { display: 'grid', gridTemplateColumns: 'minmax(140px, 1.2fr) minmax(120px, 1fr) auto', gap: '12px', alignItems: 'center' },
      },
      h('div', { class: 'truncate', style: { fontSize: '12.5px', color: 'var(--text)' }, title: task.name }, task.name),
      h('div', { class: 'aurora-progress' }, h('div', { class: 'aurora-progress-bar', style: { width: `${task.progress}%` } })),
      h('span', { class: 'aurora-upload-status', style: { fontSize: '12px', color: task.status === 'error' ? '#ff9eae' : task.status === 'done' ? '#87ebc5' : 'var(--text-3)' } }, task.message)))));
}

function stationHeader(index, code, title, description, actions) {
  return h('section', { class: 'page-head station-head' },
    h('div', { class: 'page-heading' },
      h('div', { class: 'station-kicker' },
        h('span', { class: 'station-index' }, index),
        h('span', { class: 'eyebrow' }, code)),
      h('h1', { class: 'page-title' }, title),
      h('p', { class: 'page-desc' }, description),
      actions),
    h('div', { class: 'station-art', 'aria-hidden': 'true', 'data-world': index },
      h('canvas', { class: 'world-canvas' }),
      h('span', { class: 'station-art-label' }, 'ORBITAL FIELD / ' + index)));
}

function buildSyncPage(kind, data) {
  const meta = KIND_META[kind];
  const items = Array.isArray(data?.items) ? data.items : [];
  const sync = data?.sync || {};
  const keyword = state.keyword.trim().toLowerCase();
  const visibleItems = keyword ? items.filter((item) => String(item.filename).toLowerCase().includes(keyword)) : items;
  const isSyncing = state.syncingKind === kind;
  const isUploading = state.uploadingKind === kind;

  const fileInput = h('input', {
    id: `file-input-${kind}`,
    type: 'file',
    multiple: true,
    class: 'sr-only',
    style: { position: 'absolute', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none' },
    onchange: (e) => {
      // 浏览器中的 input.files 是实时 FileList：先复制成普通数组再清空 value，否则清空 value 会把 files 一起清空！
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      handleFilesChosen(kind, files);
    },
  });

  const syncButton = h('button', {
    class: 'btn btn-primary',
    id: 'sync-now-btn',
    type: 'button',
    title: '点击同步，玩家就会同步当前列表',
    disabled: isSyncing || isUploading,
    onclick: () => syncKind(kind),
  }, icon('refresh'), h('span', { class: 'btn-label' }, isSyncing ? '正在同步…' : '同步'));

  const uploadButton = h('button', {
    class: 'btn btn-cyan',
    id: 'upload-files-btn',
    type: 'button',
    disabled: isUploading || isSyncing,
    onclick: () => fileInput.click(),
  }, icon('upload'), h('span', { class: 'btn-label' }, isUploading ? '正在上传…' : `上传${meta.label}`));

  const dropZone = h('div', {
    class: 'upload-drop',
    id: `drop-zone-${kind}`,
    role: 'button',
    tabindex: '0',
    style: { marginBottom: '14px', padding: '16px 18px' },
    onclick: () => { if (!isUploading && !isSyncing) fileInput.click(); },
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } },
  },
  icon('upload'),
  h('div', { class: 'upload-drop-info' },
    h('strong', {}, isUploading ? '正在自动保存文件…' : `点击选择或拖拽文件到此处，上传后自动保存（可多选）`),
    h('span', {}, `${meta.targetHint} · 同名文件自动覆盖更新 · 删除记录后需点「同步」才会从玩家端移除`)),
  icon('folder'));

  dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('is-dragging'); });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('is-dragging'));
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.remove('is-dragging');
    handleFilesChosen(kind, e.dataTransfer?.files || []);
  });

  const searchInput = h('input', {
    class: 'input input-sm',
    type: 'search',
    placeholder: `搜索${meta.label}文件名…`,
    value: state.keyword,
    'aria-label': `搜索${meta.label}文件名`,
    oninput: (e) => {
      state.keyword = e.target.value;
      const tableWrap = $('asset-table-region');
      if (tableWrap) tableWrap.replaceChildren(...flatten([buildAssetTableRegion(kind, visibleItemsFor(kind, items))]));
    },
  });

  const pageHead = stationHeader(kind === 'mod' ? '01' : '02', meta.eyebrow, meta.title, meta.desc,
    h('div', { class: 'page-actions' },
      badge(`后台 ${fmtBytes(sync.totalBytes)}`, 'cyan'),
      badge(`玩家版本 r${sync.revision || 0}`, 'violet')));

  const toolbar = h('div', { class: 'toolbar', style: { marginBottom: '12px' } },
    h('div', { class: 'toolbar-left' },
      syncButton,
      uploadButton,
      sync.pendingChanges ? badge(syncSummaryText(sync), 'warning') : badge(syncSummaryText(sync), 'success')),
    h('div', { class: 'toolbar-right' },
      h('span', { class: 'toolbar-note' }, sync.lastSyncedAt ? `上次同步：${fmtDateTime(sync.lastSyncedAt)}` : '尚未同步给玩家'),
      h('div', { class: 'search-box' }, icon('search'), searchInput)));

  return h('div', {
    class: 'page',
    ondragover: (e) => { e.preventDefault(); },
    ondrop: (e) => {
      e.preventDefault();
      if (typeof e.target.closest === 'function' && e.target.closest('.upload-drop')) return;
      handleFilesChosen(kind, e.dataTransfer?.files || []);
    },
  },
    pageHead,
  h('div', { class: 'workspace-heading' },
    h('div', {}, h('span', { class: 'workspace-marker', 'aria-hidden': 'true' }),
      h('h2', {}, '文件工作区')),
    h('span', { class: 'workspace-shortcut' }, '快捷搜索 ', h('kbd', {}, '/'))),
    toolbar,
    dropZone,
    fileInput,
    buildUploadTaskList(kind),
    h('div', { id: 'asset-table-region' }, buildAssetTableRegion(kind, visibleItems)),
    kind === 'texture' && data.bundlePanel ? buildBundleAndServerPanel(data.bundlePanel) : null);
}

function visibleItemsFor(kind, items) {
  const keyword = state.keyword.trim().toLowerCase();
  return keyword ? items.filter((item) => String(item.filename).toLowerCase().includes(keyword)) : items;
}

function buildAssetTableRegion(kind, items) {
  const meta = KIND_META[kind];
  const totalLabel = items.length;
  const header = h('div', { class: 'card-head' },
    h('div', { class: 'card-head-main' },
      h('div', { class: `card-head-icon${kind === 'texture' ? ' card-head-icon--cyan' : ''}` }, icon(meta.iconName)),
      h('div', {}, h('h2', { class: 'card-title' }, `${meta.label} 列表`), h('p', { class: 'card-sub' }, `共 ${totalLabel} 个文件 · 列表变更在点击同步后生效`))));
  if (!items.length) {
    return h('section', { class: 'card' },
      header,
      emptyState({
        iconName: meta.iconName,
        title: state.keyword ? '没有匹配的文件' : `还没有${meta.label}文件`,
        desc: state.keyword ? '换个关键词试试。' : `点击上方「上传${meta.label}」或把文件拖进来，上传后会自动保存在这里。`,
      }));
  }

  return h('section', { class: 'card' },
    header,
    h('div', { class: 'table-wrap' },
      h('table', { class: 'table' },
        h('thead', {}, h('tr', {},
          h('th', {}, '文件名'),
          h('th', {}, '大小'),
          h('th', {}, '状态'),
          h('th', {}, 'SHA-256'),
          h('th', {}, '更新时间'),
          h('th', { style: { textAlign: 'right' } }, '操作'))),
        h('tbody', {}, items.map((item) => h('tr', { dataset: { assetId: item.id } },
          h('td', {}, h('div', { class: 'file-name-cell', style: { fontWeight: '600', color: 'var(--text)', wordBreak: 'break-all' } }, item.filename)),
          h('td', { class: 'nowrap' }, fmtBytes(item.size)),
          h('td', {}, itemStatusBadge(item)),
          h('td', {}, h('div', { class: 'badge-row' },
            h('code', { class: 'mono dim', style: { fontSize: '11.5px' }, title: item.sha256 }, `${String(item.sha256).slice(0, 10)}…`),
            h('button', {
              class: 'btn btn-xs btn-plain', type: 'button', title: '复制完整 SHA-256',
              onclick: async () => {
                try { await navigator.clipboard.writeText(item.sha256); toast('已复制 SHA-256', 'success', { timeout: 1800 }); }
                catch { toast(`完整 SHA-256：${item.sha256}`, 'info', { timeout: 6000 }); }
              },
            }, icon('copy')))),
          h('td', {}, h('span', { class: 'time-text' }, fmtDateTime(item.updatedAt))),
          h('td', { class: 'td-actions', style: { textAlign: 'right' } },
            h('button', {
              class: 'btn btn-xs btn-danger',
              type: 'button',
              disabled: Boolean(state.syncingKind || state.uploadingKind),
              onclick: () => confirmDialog({
                title: `删除${meta.label}文件`,
                message: `确定从后台列表删除「${item.filename}」吗？删除后还需要点击左上角「同步」，玩家端才会移除该文件。`,
                confirmLabel: '删除',
                onConfirm: async () => {
                  await api(`/sync/assets/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
                  toast('已从后台列表移除，点击「同步」后应用到玩家端。', 'success');
                  await renderPage(state.route, { showLoading: false, quiet: true });
                },
              }),
            }, '删除'))))))));
}

/* ------------------------------ 材质页扩展分卷与服务器列表卡片 ------------------------------ */

function xhrPostRaw(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (onProgress && xhr.upload) {
      xhr.upload.addEventListener('progress', (event) => {
        if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
      });
    }
    xhr.addEventListener('load', () => {
      let payload = null;
      try { payload = JSON.parse(xhr.responseText || 'null'); } catch { payload = null; }
      if (xhr.status >= 200 && xhr.status < 300) resolve(payload && 'data' in payload ? payload.data : payload);
      else {
        const msg = payload?.error?.message || `上传失败（HTTP ${xhr.status}）`;
        if (xhr.status === 401) handleUnauthorized(msg);
        reject(new ApiError(msg, { status: xhr.status, silent: xhr.status === 401 }));
      }
    });
    xhr.addEventListener('error', () => reject(new ApiError('网络连接中断，上传失败。')));
    xhr.send(file);
  });
}

function buildBundleAndServerPanel(panel) {
  const items = Array.isArray(panel.items) ? panel.items : [];
  const bSync = panel.sync || {};
  const sl = panel.serverList || { items: [], publishedItems: [], sync: {} };
  const slSync = sl.sync || {};
  const sItems = Array.isArray(sl.items) ? sl.items : [];

  const serverDatInput = h('input', {
    id: 'server-dat-file-input', type: 'file', class: 'sr-only',
    style: { position: 'absolute', width: '1px', height: '1px', opacity: '0' },
    onchange: (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) importServersDat(f);
    },
  });

  const syncAllBtn = h('button', {
    class: 'btn btn-primary', type: 'button', id: 'sync-bundles-servers-btn',
    onclick: async (e) => {
      setButtonBusy(e.currentTarget, true, '正在同步…');
      try {
        await api('/sync/publish', { method: 'POST', body: { kind: 'all' } });
        toast('Mod、材质分卷与服务器列表已全部同步给玩家！', 'success', { title: '同步完成' });
        await renderPage('texture', { showLoading: false, quiet: true });
      } catch (err) {
        if (!err?.silent) toast(errorText(err), 'error', { title: '同步失败' });
      } finally {
        if (e.currentTarget && e.currentTarget.isConnected) setButtonBusy(e.currentTarget, false);
      }
    },
  }, icon('refresh'), h('span', { class: 'btn-label' }, '同步扩展与服务器列表'));

  return h('section', { class: 'card', style: { marginTop: '14px' }, id: 'bundle-server-card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'card-head-main' },
        h('div', { class: 'card-head-icon card-head-icon--green' }, icon('database')),
        h('div', {},
          h('h2', { class: 'card-title' }, '整合包扩展分卷与服务器列表'),
          h('p', { class: 'card-sub' }, 'DragonCore 材质目录、光影、版本与运行配置按 zip 分卷原路径解压同步；服务器列表合并写入玩家列表，不删玩家自己的服务器。'))),
      h('div', { class: 'card-head-action' },
        h('button', { class: 'btn btn-soft', type: 'button', onclick: () => openBundleUploadModal() }, icon('plus'), h('span', { class: 'btn-label' }, '上传/替换 zip 分卷')),
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => serverDatInput.click() }, icon('upload'), h('span', { class: 'btn-label' }, '导入 servers.dat')),
        syncAllBtn,
        serverDatInput)),
    h('div', { class: 'card-body' },
      h('div', { class: 'toolbar-note', style: { marginBottom: '8px', display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
        h('strong', { style: { color: 'var(--text-2)' } }, '扩展分卷'),
        bSync.pendingChanges ? badge(`待同步：新增 ${bSync.added || 0} · 更新 ${bSync.updated || 0} · 移除 ${bSync.removed || 0}`, 'warning') : badge(`已与玩家同步（r${bSync.revision || 0}）`, 'success')),
      items.length
        ? h('div', { class: 'table-wrap', style: { marginBottom: '16px' } },
          h('table', { class: 'table table--compact' },
            h('thead', {}, h('tr', {}, h('th', {}, '名称 / 标识'), h('th', {}, '解压目标目录'), h('th', {}, '大小'), h('th', {}, '文件数'), h('th', {}, '状态'), h('th', { style: { textAlign: 'right' } }, '操作'))),
            h('tbody', {}, items.map((b) => h('tr', {},
              h('td', {}, h('div', { style: { fontWeight: '600', color: 'var(--text)' } }, b.title), h('div', { class: 'mono dim', style: { fontSize: '11px' } }, b.key)),
              h('td', { class: 'mono' }, b.targetDir === '.' ? '游戏根目录' : b.targetDir),
              h('td', { class: 'nowrap' }, fmtBytes(b.size)),
              h('td', {}, b.entryCount ? String(b.entryCount) : '—'),
              h('td', {}, b.synced ? badge('已同步', 'success') : badge('待同步', 'warning')),
              h('td', { style: { textAlign: 'right' } },
                h('button', {
                  class: 'btn btn-xs btn-danger', type: 'button',
                  onclick: () => confirmDialog({
                    title: '删除扩展分卷',
                    message: `从后台库删除分卷「${b.title}」？点击同步后，玩家端由该分卷安装且不再属于其它分卷的文件也会被清理。`,
                    confirmLabel: '删除',
                    onConfirm: async () => {
                      await api(`/sync/bundles/${encodeURIComponent(b.key)}`, { method: 'DELETE' });
                      toast('分卷记录已删除，点击同步后应用到玩家。', 'success');
                      await renderPage('texture', { showLoading: false, quiet: true });
                    },
                  }),
                }, '删除')))))))
        : h('p', { class: 'muted', style: { fontSize: '12.5px', marginBottom: '14px' } }, '暂无扩展分卷。'),

      h('div', { style: { borderTop: '1px solid var(--border-soft)', paddingTop: '12px' } },
        h('div', { class: 'toolbar-note', style: { marginBottom: '8px', display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          h('strong', { style: { color: 'var(--text-2)' } }, '服务器列表'),
          slSync.pendingChanges ? badge('服务器列表待同步', 'warning') : badge(`服务器列表已同步 r${slSync.revision || 0}`, 'success'),
          h('span', { class: 'muted', style: { fontSize: '12px' } }, `工作副本 ${sItems.length} 个 · 已发布 ${sl.publishedItems?.length || 0} 个`)),
        sItems.length
          ? h('div', { class: 'badge-row' }, sItems.map((s) => badge(`${s.name}（${s.ip}）`, 'cyan')))
          : h('p', { class: 'muted', style: { fontSize: '12px' } }, '尚未导入服务器列表。可点击右上角「导入 servers.dat」，默认自动过滤 0.0.0.0/127.0.0.1 等本机占位地址。'))));
}

async function importServersDat(file) {
  try {
    toast(`正在解析 ${file.name}…`, 'info', { timeout: 2000 });
    const res = await xhrPostRaw(`${API_BASE}/sync/server-list/import?filterLocal=1`, file);
    toast(`已导入 ${res.importedCount} 个服务器（自动过滤本机占位 ${res.skippedLocalCount} 个）。点击「同步扩展与服务器列表」后玩家就会合并收到。`, 'success', { timeout: 6500 });
    await renderPage('texture', { showLoading: false, quiet: true });
  } catch (err) {
    if (!err?.silent) toast('导入 servers.dat 失败：' + errorText(err), 'error', { title: '导入失败', timeout: 8000 });
  }
}

function openBundleUploadModal() {
  const keyInput = h('input', { class: 'input', type: 'text', value: 'custom-pack', maxlength: '64', placeholder: '例如 custom-resource-pack' });
  const titleInput = h('input', { class: 'input', type: 'text', value: '', maxlength: '120', placeholder: '例如 自定义材质包分卷' });
  const dirSelect = h('select', { class: 'select' },
    h('option', { value: 'resourcepacks' }, 'resourcepacks（材质/资源目录）'),
    h('option', { value: 'shaderpacks' }, 'shaderpacks（光影目录）'),
    h('option', { value: '.' }, '.（游戏根目录，zip 内带相对路径）'));
  const fileInput = h('input', { class: 'input', type: 'file', accept: '.zip' });
  const errBox = h('div', { class: 'modal-error', role: 'alert', hidden: true });
  const progressText = h('div', { class: 'field-hint', hidden: true });

  const okBtn = h('button', {
    class: 'btn btn-primary', type: 'button',
    onclick: async (e) => {
      errBox.hidden = true;
      const key = keyInput.value.trim();
      const title = titleInput.value.trim() || key;
      const file = fileInput.files && fileInput.files[0];
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(key)) { errBox.textContent = '分卷标识只能为字母、数字、点、下划线或连字符。'; errBox.hidden = false; return; }
      if (!file) { errBox.textContent = '请选择要上传的 zip 文件。'; errBox.hidden = false; return; }
      const btn = e.currentTarget;
      setButtonBusy(btn, true, '上传中…');
      progressText.hidden = false;
      progressText.textContent = '正在上传并自动保存… 0%';
      try {
        const url = `${API_BASE}/sync/bundles?key=${encodeURIComponent(key)}&title=${encodeURIComponent(title)}&targetDir=${encodeURIComponent(dirSelect.value)}`;
        await xhrPostRaw(url, file, (pct) => { progressText.textContent = `正在上传并自动保存… ${pct}%`; });
        closeModal(true);
        toast('分卷已自动保存到后台库，点击「同步扩展与服务器列表」后玩家才会收到。', 'success');
        await renderPage('texture', { showLoading: false, quiet: true });
      } catch (err) {
        setButtonBusy(btn, false);
        progressText.hidden = true;
        if (!err?.silent) { errBox.textContent = errorText(err); errBox.hidden = false; }
      }
    },
  }, h('span', { class: 'btn-label' }, '上传并自动保存'));

  openModal({
    title: '上传 / 替换 zip 扩展分卷',
    subtitle: '相同的分卷标识（key）会覆盖更新原分卷。zip 内的相对目录结构会在玩家端按目标目录原样解压。',
    content: h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
      errBox,
      formField('分卷标识 key', keyInput, '英文标识，用于区分不同分卷（如 dragoncore-1）。', true),
      formField('显示名称', titleInput),
      formField('解压目标目录', dirSelect, 'zip 内如果直接是 DragonCore/... 就选 resourcepacks。'),
      formField('zip 文件', fileInput, '', true),
      progressText),
    footer: [h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => closeModal('cancel') }, '取消'), okBtn],
  });
}

/* ------------------------------ 公告页 ------------------------------ */

function loadAnnouncements() {
  return api('/announcements');
}

const ANN_STATUS = {
  published: { label: '已发布', tone: 'success' },
  draft: { label: '草稿', tone: 'neutral' },
  offline: { label: '已下线', tone: 'warning' },
  scheduled: { label: '待生效', tone: 'blue' },
  expired: { label: '已过期', tone: 'neutral' },
};
const SEVERITY_META = {
  info: { label: '普通', tone: 'cyan' },
  warning: { label: '注意', tone: 'warning' },
  critical: { label: '重要', tone: 'danger' },
};

function buildAnnouncementsPage(payload) {
  const all = Array.isArray(payload?.items) ? payload.items : [];
  const filter = state.announcementFilter;
  const list = filter === 'all' ? all : all.filter((item) => item.status === filter);

  const filterChips = [
    ['all', '全部'], ['published', '已发布'], ['draft', '草稿'], ['offline', '已下线'],
  ].map(([key, label]) => h('button', {
    class: 'chip',
    type: 'button',
    style: filter === key ? { borderColor: 'rgba(139,124,255,.65)', color: '#fff', background: 'rgba(139,124,255,.2)' } : {},
    onclick: () => { state.announcementFilter = key; renderCurrentPreserveInputs(); },
  }, label));

  return h('div', { class: 'page' },
    stationHeader('03', 'ANNOUNCEMENTS', '公告', '已发布的公告会自动显示在玩家启动器「启动」页面的右侧。',
      h('div', { class: 'page-actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openAnnouncementModal(null) }, icon('plus'), h('span', { class: 'btn-label' }, '新建公告')))),
    h('div', { class: 'toolbar' }, 
      h('div', { class: 'toolbar-left' }, filterChips),
      h('div', { class: 'toolbar-right' }, h('span', { class: 'toolbar-note' }, `共 ${all.length} 条公告`))),
    list.length
      ? h('div', { class: 'ann-grid' }, list.map((item) => buildAnnouncementCard(item)))
      : h('div', { class: 'card' }, emptyState({
        iconName: 'megaphone', title: '暂无公告', desc: '点击右上角「新建公告」发布第一条消息。',
        action: h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openAnnouncementModal(null) }, '新建公告'),
      })));
}

function buildAnnouncementCard(item) {
  const st = ANN_STATUS[item.status] || { label: item.status || '未知', tone: 'neutral' };
  const sev = SEVERITY_META[item.severity] || SEVERITY_META.info;
  const text = htmlToPlainText(item.bodyHtml);
  const actions = [];
  if (item.status === 'published') {
    actions.push(h('button', {
      class: 'btn btn-sm btn-soft', type: 'button',
      onclick: async (e) => {
        setButtonBusy(e.currentTarget, true);
        try {
          await api(`/announcements/${encodeURIComponent(item.id)}/offline`, { method: 'POST', body: {} });
          toast('公告已下线，启动器端将不再显示。', 'success');
          await renderPage('announcements', { showLoading: false, quiet: true });
        } catch (err) { if (!err?.silent) toast(errorText(err), 'error'); }
      },
    }, '下线'));
  } else {
    actions.push(h('button', {
      class: 'btn btn-sm btn-ghost', type: 'button', onclick: () => openAnnouncementModal(item),
    }, '编辑'));
    actions.push(h('button', {
      class: 'btn btn-sm btn-success', type: 'button',
      onclick: async (e) => {
        setButtonBusy(e.currentTarget, true);
        try {
          await api(`/announcements/${encodeURIComponent(item.id)}/publish`, { method: 'POST', body: {} });
          toast(`公告《${item.title}》已发布，启动器右侧会显示。`, 'success');
          await renderPage('announcements', { showLoading: false, quiet: true });
        } catch (err) { if (!err?.silent) toast(errorText(err), 'error'); }
      },
    }, '立即发布'));
  }
  if (item.status !== 'published') {
    actions.push(h('span', { class: 'spacer' }));
    actions.push(h('button', {
      class: 'btn btn-xs btn-danger', type: 'button',
      onclick: () => confirmDialog({
        title: '删除公告',
        message: `确定删除公告《${item.title}》吗？此操作不可恢复。`,
        confirmLabel: '删除',
        onConfirm: async () => {
          await api(`/announcements/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
          toast('公告已删除', 'success');
          await renderPage('announcements', { showLoading: false, quiet: true });
        },
      }),
    }, '删除'));
  }

  return h('article', { class: 'ann-card', dataset: { severity: item.severity || 'info' } },
    h('div', { class: 'ann-top' },
      badge(st.label, st.tone),
      item.pinned ? badge('置顶', 'violet') : null,
      item.severity !== 'info' ? badge(sev.label, sev.tone) : null),
    h('h3', { class: 'card-title', style: { fontSize: '15px' } }, item.title),
    h('div', { class: 'ann-preview ann-preview-plain', style: { whiteSpace: 'pre-wrap' } }, text || '（无正文）'),
    h('div', { class: 'ann-meta' },
      h('span', { class: 'meta-item' }, icon('clock'), item.publishedAt ? `发布于 ${fmtDateTime(item.publishedAt)}` : `更新于 ${fmtDateTime(item.updatedAt)}`),
      h('span', { class: 'meta-item' }, `rev ${item.revision || 0}`)),
    h('div', { class: 'ann-actions' }, actions));
}

function openAnnouncementModal(item) {
  const isEdit = Boolean(item);
  const titleInput = h('input', { class: 'input', type: 'text', maxlength: '120', required: true, value: item?.title || '', placeholder: '例如：服务器周末活动开启' });
  const contentInput = h('textarea', {
    class: 'textarea', rows: 7,
    placeholder: '输入公告正文，支持多行文本…',
    style: { fontFamily: 'var(--font)' },
  }, item ? htmlToPlainText(item.bodyHtml) : '');
  const severitySelect = h('select', { class: 'select' },
    h('option', { value: 'info' }, '普通通知'),
    h('option', { value: 'warning' }, '注意提醒'),
    h('option', { value: 'critical' }, '重要紧急'));
  severitySelect.value = item?.severity || 'info';
  const pinnedInput = h('input', { type: 'checkbox', checked: Boolean(item?.pinned) });

  const errBox = h('div', { class: 'modal-error', role: 'alert', hidden: true });
  const showErr = (msg) => { errBox.textContent = msg; errBox.hidden = false; };

  async function save(publishNow, triggerBtn) {
    const title = titleInput.value.trim();
    const bodyText = contentInput.value.trim();
    if (!title) { showErr('请填写公告标题。'); titleInput.focus(); return; }
    if (!bodyText) { showErr('请填写公告正文。'); contentInput.focus(); return; }
    setButtonBusy(triggerBtn, true, publishNow ? '正在发布…' : '正在保存…');
    errBox.hidden = true;
    const payload = {
      title,
      bodyHtml: plainTextToHtml(bodyText),
      severity: severitySelect.value,
      pinned: Boolean(pinnedInput.checked),
    };
    try {
      const saved = await api(isEdit ? `/announcements/${encodeURIComponent(item.id)}` : '/announcements', {
        method: isEdit ? 'PATCH' : 'POST',
        body: payload,
      });
      if (publishNow) {
        await api(`/announcements/${encodeURIComponent(saved.id)}/publish`, { method: 'POST', body: {} });
        toast('公告已发布，玩家启动器右侧会显示。', 'success');
      } else {
        toast(isEdit ? '公告修改已保存' : '公告已保存为草稿，点击列表中的「立即发布」即可展示给玩家。', 'success');
      }
      modal.setLocked(false);
      modal.close(true);
      await renderPage('announcements', { showLoading: false, quiet: true });
    } catch (err) {
      modal.setLocked(false);
      setButtonBusy(triggerBtn, false);
      if (!err?.silent) showErr(errorText(err));
    }
  }

  const draftBtn = h('button', {
    class: 'btn btn-ghost', type: 'button',
    onclick: (e) => save(false, e.currentTarget),
  }, h('span', { class: 'btn-label' }, isEdit && item.status !== 'published' ? '保存修改' : '保存草稿'));
  const publishBtn = h('button', {
    class: 'btn btn-primary', type: 'button',
    onclick: (e) => save(true, e.currentTarget),
  }, icon('send'), h('span', { class: 'btn-label' }, isEdit && item.status !== 'published' ? '保存并发布' : '立即发布'));

  const pinnedLabel = h('label', { class: 'checkbox' }, pinnedInput, h('span', { class: 'box' }), h('span', {}, '在公告列表中置顶显示'));
  const modal = openModal({
    title: isEdit ? '编辑公告' : '新建公告',
    subtitle: '填写标题和正文即可，已发布的公告会显示在启动器启动页右侧。',
    content: h('div', { class: 'modal-form', style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
      errBox,
      formField('标题', titleInput, '', true),
      formField('公告正文', contentInput, '纯文本即可，不需要懂 HTML。', true),
      formField('级别', severitySelect),
      pinnedLabel),
    footer: [draftBtn, publishBtn],
  });
}
/* 公告内按钮直接绑定，确保 modal 实例闭包正确。 */

/* ------------------------------ 启动与全局事件 ------------------------------ */

function paintClock() {
  const el = $('topbar-clock');
  if (el) el.textContent = fmtDateTime(new Date());
}

function syncPasswordToggle() {
  const input = $('login-password');
  const use = $('password-toggle-icon');
  const btn = $('login-password-toggle');
  if (!input || !use || !btn) return;
  const show = input.type === 'text';
  use.setAttribute('href', show ? '#i-eye-off' : '#i-eye');
  btn.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
}

function bindShellEvents() {
  const form = $('login-form');
  const email = $('login-email');
  const password = $('login-password');
  const submit = $('login-submit');
  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const errBox = $('login-error');
      if (errBox) errBox.hidden = true;
      setButtonBusy(submit, true, '正在登录…');
      try {
        await doLogin(email.value.trim(), password.value);
        password.value = '';
      } catch (err) {
        if (errBox && $('login-error-text')) { $('login-error-text').textContent = errorText(err); errBox.hidden = false; }
      } finally {
        setButtonBusy(submit, false);
      }
    });
  }
  const toggle = $('login-password-toggle');
  if (toggle) toggle.addEventListener('click', () => {
    password.type = password.type === 'password' ? 'text' : 'password';
    syncPasswordToggle();
    password.focus();
  });
  const fillDemo = $('fill-demo');
  if (fillDemo) fillDemo.addEventListener('click', () => {
    email.value = 'admin@aurora.local';
    password.value = 'AuroraAdmin!2026';
    if ($('login-error')) $('login-error').hidden = true;
    toast('已填入演示账号，点击「进入控制台」即可。', 'info', { timeout: 2200 });
  });

  const menuToggle = $('menu-toggle');
  if (menuToggle) menuToggle.addEventListener('click', () => setSidebarOpen(!document.body.classList.contains('sidebar-open')));
  const scrim = $('sidebar-scrim');
  if (scrim) scrim.addEventListener('click', () => setSidebarOpen(false));
  document.querySelectorAll('.nav-link[data-route]').forEach((link) => {
    link.addEventListener('click', () => setSidebarOpen(false));
  });
  const refreshBtn = $('global-refresh');
  if (refreshBtn) refreshBtn.addEventListener('click', async () => {
    if (state.refreshing) return;
    setRefreshing(true);
    await renderPage(state.route, { showLoading: false, quiet: true });
    setRefreshing(false);
    toast('已刷新', 'success', { timeout: 1600 });
  });
  const logoutBtn = $('logout-btn');
  if (logoutBtn) logoutBtn.addEventListener('click', logout);
  window.addEventListener('hashchange', handleHashChange);
  // 防止用户把文件拖到页面其它位置时浏览器直接打开文件而离开后台。
  window.addEventListener('dragover', (e) => { e.preventDefault(); });
  window.addEventListener('drop', (e) => { e.preventDefault(); });
}

function hideBootScreen() {
  if ($('boot-screen')) $('boot-screen').hidden = true;
}

async function bootApplication() {
  const saved = loadStoredSession();
  if (!saved) {
    hideBootScreen();
    showLogin();
    return;
  }
  state.token = saved.token;
  state.admin = saved.admin || null;
  state.expiresAt = saved.expiresAt || null;
  try {
    state.admin = await api('/auth/me');
    saveStoredSession();
    hideBootScreen();
    showApp();
    const route = routeFromHash();
    if (!ROUTES[rawRouteFromHash()]) history.replaceState(null, '', `#/${route}`);
    await renderPage(route);
  } catch (err) {
    hideBootScreen();
    if (!err?.silent) showLogin(errorText(err));
  }
}

function initializeAdmin() {
  bindShellEvents();
  setInterval(paintClock, 1000);
  paintClock();
  const retry = $('boot-retry');
  if (retry) retry.addEventListener('click', () => { if ($('boot-screen')) $('boot-screen').hidden = false; bootApplication(); });
  const relogin = $('boot-relogin');
  if (relogin) relogin.addEventListener('click', () => { hideBootScreen(); resetSessionState(); clearStoredSession(); showLogin(); });
  bootApplication();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initializeAdmin, { once: true });
} else {
  initializeAdmin();
}
