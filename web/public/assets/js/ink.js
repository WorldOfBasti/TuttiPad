import { editAnnotations, readAnnotations } from './storage.js';

const svgElement = name => document.createElementNS('http://www.w3.org/2000/svg', name);
// Original annotations have only a page and path. Keep their appearance and
// give them stable IDs on the first edit, including coincident dots.
const withIds = strokes => strokes.map((stroke, i) => stroke.id ? stroke : { ...stroke, id: 'legacy-' + i });
const pathFor = (stroke, size) => {
  const path = svgElement('path');
  path.setAttribute('d', stroke.data || '');
  if (stroke.id) path.dataset.id = stroke.id;
  if (stroke.color) path.setAttribute('stroke', stroke.color);
  if (stroke.width) path.setAttribute('stroke-width', Math.min(size.width, size.height) * stroke.width);
  if (stroke.marker) path.classList.add('marker');
  return path;
};

// A gesture adds one stroke or removes a set. Retain the original stacking
// order when undoing an erasure, without storing a copy of every page.
function apply(strokes, { erased, items }, undo) {
  if (erased !== undo) {
    const ids = new Set(items.map(item => item.stroke.id));
    return strokes.filter(stroke => !ids.has(stroke.id));
  }
  const next = strokes.slice();
  for (const { stroke, index } of items) next.splice(index ?? next.length, 0, stroke);
  return next;
}

export class Ink {
  constructor(container, onChange, onError) {
    this.container = container;
    this.onChange = onChange;
    this.onError = onError;
    this.sizes = new WeakMap();
    this.hitTest = document.createElement('canvas').getContext('2d');
    this.hitTest.lineCap = this.hitTest.lineJoin = 'round';
    this.version = 0;
    this.close();
    container.addEventListener('pointerdown', event => this.start(event));
    container.addEventListener('pointermove', event => this.extend(event));
    container.addEventListener('pointerup', event => this.finish(event, true));
    for (const type of ['pointercancel', 'lostpointercapture']) {
      container.addEventListener(type, event => this.finish(event, false));
    }
  }

  close() {
    this.version++;
    this.fingerprint = '';
    this.strokes = [];
    this.past = [];
    this.future = [];
    this.pending = 0;
    this.setMode(false);
  }

  async open(record) {
    const version = this.version;
    try {
      if (!record.fingerprint && crypto.subtle) {
        const digest = await crypto.subtle.digest('SHA-256', record.bytes);
        record.fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      }
      if (!record.fingerprint || version !== this.version) return;
      const strokes = await readAnnotations(record.fingerprint);
      if (version !== this.version) return;
      this.fingerprint = record.fingerprint;
      this.strokes = withIds(strokes);
    } catch { /* The document remains readable without local annotation storage. */ }
  }

  setMode(enabled) {
    this.cancel();
    this.enabled = enabled && Boolean(this.fingerprint);
    this.container.toggleAttribute('data-marking', this.enabled);
    this.container.toggleAttribute('data-erasing', this.enabled && !this.tool);
  }

  setTool(tool) {
    this.cancel();
    this.tool = tool;
    this.container.toggleAttribute('data-erasing', this.enabled && !tool);
  }

  cancel() {
    if (!this.active) return;
    const { layer } = this.active;
    this.active = null;
    this.paint(layer);
  }

  mount(sheet, page, size, angle) {
    if (!this.fingerprint) return;
    let layer = sheet.querySelector('.ink');
    if (!layer) {
      layer = svgElement('svg');
      layer.classList.add('ink');
      layer.setAttribute('aria-hidden', 'true');
      layer.dataset.page = String(page);
      this.sizes.set(layer, size);
      layer.append(svgElement('g'));
      sheet.append(layer);
      this.paint(layer);
    }
    const { width, height } = size;
    layer.setAttribute('viewBox', `0 0 ${angle % 180 ? height : width} ${angle % 180 ? width : height}`);
    const transforms = {
      0: '', 90: `translate(${height} 0) rotate(90)`,
      180: `translate(${width} ${height}) rotate(180)`, 270: `translate(0 ${width}) rotate(270)`,
    };
    const group = layer.firstElementChild;
    group.setAttribute('stroke-width', Math.min(width, height) * 0.0045);
    group.setAttribute('transform', transforms[angle]);
  }

  paint(layer) {
    const page = Number(layer.dataset.page);
    const group = layer.firstElementChild;
    const size = this.sizes.get(layer);
    const active = this.active?.layer === layer ? this.active : null;
    const visible = this.strokes.filter(stroke => stroke.page === page && !active?.removed?.has(stroke.id));
    group.replaceChildren(...visible.map(stroke => pathFor(stroke, size)));
    if (active?.path) group.append(active.path);
    if (active?.removed) this.prepareEraser(active);
  }

  start(event) {
    if (!this.enabled || !event.isPrimary || event.button !== 0 || this.active?.layer.isConnected) return;
    const layer = event.target.closest('.ink');
    if (!layer) return;
    event.preventDefault();
    layer.setPointerCapture(event.pointerId);
    const page = Number(layer.dataset.page);
    this.active = { layer, page, pointer: event.pointerId };
    if (this.tool) {
      const path = pathFor(this.tool, this.sizes.get(layer));
      layer.firstElementChild.append(path);
      Object.assign(this.active, { path, data: '' });
    } else {
      this.active.removed = new Set();
      this.prepareEraser(this.active);
    }
    this.extend(event);
  }

  prepareEraser(gesture) {
    const group = gesture.layer.firstElementChild;
    gesture.targets = Array.from(group.querySelectorAll('path[data-id]'), element => ({
      id: element.dataset.id, element, path: new Path2D(element.getAttribute('d')),
      width: Number(element.getAttribute('stroke-width') || group.getAttribute('stroke-width')),
    }));
  }

  erase(gesture, point, matrix) {
    // Sample between pointer events so that quick sweeps also hit thin lines.
    const radius = 8 / Math.hypot(matrix.a, matrix.b);
    const last = gesture.last || point;
    const dx = point.x - last.x, dy = point.y - last.y;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / radius));
    for (const target of gesture.targets) {
      if (gesture.removed.has(target.id)) continue;
      this.hitTest.lineWidth = target.width + 2 * radius;
      for (let i = 1; i <= steps; i++) {
        if (this.hitTest.isPointInStroke(target.path, last.x + dx * i / steps, last.y + dy * i / steps)) {
          gesture.removed.add(target.id);
          target.element.style.visibility = 'hidden';
          break;
        }
      }
    }
    gesture.last = point;
  }

  extend(event) {
    const stroke = this.active;
    if (stroke?.pointer !== event.pointerId) return;
    const matrix = stroke.layer.firstElementChild.getScreenCTM();
    if (!matrix) return;
    const { x, y } = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    if (stroke.removed) {
      this.erase(stroke, { x, y }, matrix);
      return;
    }
    const { width, height } = this.sizes.get(stroke.layer);
    const point = [Math.min(width, Math.max(0, x)), Math.min(height, Math.max(0, y))].map(n => n.toFixed(1)).join(' ');
    if (point === stroke.last) return;
    stroke.data += (stroke.data ? ' L' : 'M') + point;
    stroke.last = point;
    stroke.path.setAttribute('d', stroke.data.includes(' L') ? stroke.data : stroke.data + ' l0.02 0');
  }

  finish(event, keep) {
    const stroke = this.active;
    if (stroke?.pointer !== event.pointerId) return;
    if (!keep) return this.cancel();
    this.extend(event);
    this.active = null;
    if (stroke.removed) {
      const items = [];
      this.strokes.forEach((item, index) => {
        if (stroke.removed.has(item.id)) items.push({ stroke: item, index });
      });
      if (items.length) this.save({ erased: true, items });
      return;
    }
    const data = stroke.path.getAttribute('d');
    if (!data) return stroke.path.remove();
    const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
    this.save({ erased: false, items: [{ stroke: { id, page: stroke.page, data, ...this.tool } }] });
  }

  get canUndo() { return !this.pending && Boolean(this.past.length || this.strokes.length); }
  get canRedo() { return !this.pending && Boolean(this.future.length); }

  undo() {
    if (!this.canUndo || this.active) return;
    const last = this.past.at(-1) || { erased: false, items: [{ stroke: this.strokes.at(-1) }] };
    this.save(last, 'undo');
  }

  redo() {
    if (this.canRedo && !this.active) this.save(this.future.at(-1), 'redo');
  }

  async save(change, action = 'new') {
    const version = this.version;
    this.pending++;
    try {
      const strokes = await editAnnotations(this.fingerprint, saved => apply(withIds(saved), change, action === 'undo'));
      if (version !== this.version) return;
      this.strokes = strokes;
      if (action === 'undo') {
        this.past.pop();
        this.future.push(change);
      } else {
        if (action === 'redo') this.future.pop();
        else this.future = [];
        this.past.push(change);
      }
    } catch {
      if (version === this.version) this.onError(new Error('Markierung konnte nicht gespeichert werden.'));
    } finally {
      if (version === this.version) {
        this.pending--;
        this.container.querySelectorAll('.ink').forEach(layer => this.paint(layer));
        this.onChange();
      }
    }
  }
}
