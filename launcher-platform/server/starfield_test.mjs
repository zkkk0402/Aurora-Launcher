import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(fileURLToPath(new URL('../admin/starfield.js', import.meta.url)), 'utf8');

function harness(initialReduced = false) {
  const events = new Map(), frames = new Map();
  let id = 0, draws = 0, arcs = [], observer;
  const classes = new Set();
  const gradient = { addColorStop() {} };
  const context = {
    setTransform() {}, save() {}, restore() {}, translate() {}, rotate() {}, scale() {},
    createImageData(w, h) { return { data: new Uint8ClampedArray(w*h*4) }; },
    putImageData() {},
    createRadialGradient: () => gradient, createLinearGradient: () => gradient,
    fillRect() {}, beginPath() {}, fill() {}, moveTo() {}, lineTo() {}, stroke() {},
    drawImage() { draws++; arcs = []; },
    arc(x, y, radius) { arcs.push([x, y, radius]); },
  };
  const canvas = () => ({ getContext: () => context, width: 0, height: 0 });
  const main = canvas();
  const on = (name, fn) => events.set(name, fn);
  const media = { matches: initialReduced, addEventListener: (name, fn) => on('media:' + name, fn) };
  const document = {
    hidden: false, documentElement: { classList: { contains: (name) => classes.has(name) } },
    getElementById: () => main, createElement: canvas, addEventListener: on,
  };
  const window = {
    innerWidth: 1200, innerHeight: 800, devicePixelRatio: 2,
    matchMedia: () => media, addEventListener: (name, fn) => on('window:' + name, fn),
  };
  vm.runInNewContext(source, {
    document, window, Math, Uint8ClampedArray,
    requestAnimationFrame(fn) { frames.set(++id, fn); return id; },
    cancelAnimationFrame(n) { frames.delete(n); },
    MutationObserver: class { constructor(fn) { observer = fn; } observe() {} },
  });
  function step(time) {
    const pending = [...frames.values()];
    frames.clear();
    for (const fn of pending) fn(time);
  }
  return { events, frames, classes, media, document, window, main, step,
    observe: () => observer(), draws: () => draws, arcs: () => arcs };
}

const h = harness();
assert.equal(h.main.width, 1800, 'pixel ratio capped at 1.5');
assert.ok(h.arcs().length > 100, 'initial starfield drawn');
assert.equal(h.frames.size, 1, 'animation scheduled');
const first = h.arcs().map((a) => [...a]);
h.events.get('window:pointermove')({ pointerType: 'mouse', clientX: 1200, clientY: 800 });
h.step(40); h.step(90); h.step(140);
assert.notEqual(h.arcs()[0][0], first[0][0], 'pointer changes star positions');
assert.ok(h.draws() >= 4, 'frames are rendered');
h.classes.add('motion-off'); h.observe();
assert.equal(h.frames.size, 0, 'motion toggle stops frames');
const stopped = h.draws(); h.step(200);
assert.equal(h.draws(), stopped);
h.classes.delete('motion-off'); h.observe();
assert.equal(h.frames.size, 1, 'motion resumes');
h.document.hidden = true; h.events.get('visibilitychange')();
assert.equal(h.frames.size, 0, 'hidden page stops frames');
h.document.hidden = false; h.events.get('visibilitychange')();
assert.equal(h.frames.size, 1);
h.window.innerWidth = 640; h.events.get('window:resize')();
assert.equal(h.main.width, 960, 'resize updates canvas');
h.media.matches = true; h.events.get('media:change')();
assert.equal(h.frames.size, 0, 'reduced motion stops animation');
const reduced = harness(true);
assert.equal(reduced.frames.size, 0, 'reduced motion starts static');
assert.ok(reduced.arcs().length > 0, 'static background remains visible');
console.log('Starfield lifecycle tests passed');
