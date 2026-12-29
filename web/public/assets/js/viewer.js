import * as pdfjs from '../vendor/pdf.mjs';
import { Ink } from './ink.js';
pdfjs.GlobalWorkerOptions.workerSrc = '/assets/vendor/pdf.worker.mjs';

const types = ['application/pdf', 'image/png', 'image/jpeg'];
export const maxFileBytes = 10 * 1024 * 1024;
const scales = [0.75, 1, 1.25, 1.5, 2];
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

async function openSource(bytes, mime) {
  if (mime !== 'application/pdf') {
    const image = await createImageBitmap(new Blob([bytes], { type: mime }));
    return {
      sizes: [{ width: image.width, height: image.height }],
      paint(canvas, angle) {
        const ctx = canvas.getContext('2d');
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate(angle * Math.PI / 180);
        const [w, h] = angle % 180 ? [canvas.height, canvas.width] : [canvas.width, canvas.height];
        ctx.drawImage(image, -w / 2, -h / 2, w, h);
      },
      close: () => image.close(),
    };
  }
  const task = pdfjs.getDocument({
    data: bytes.slice(0), isEvalSupported: false,
    standardFontDataUrl: '/assets/vendor/standard_fonts/', cMapUrl: '/assets/vendor/cmaps/',
    cMapPacked: true, wasmUrl: '/assets/vendor/wasm/',
  });
  try {
    const pdf = await task.promise;
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) pages.push(await pdf.getPage(n));
    const sizes = pages.map(page => page.getViewport({ scale: 1 }));
    return {
      sizes,
      async paint(canvas, angle, index) {
        const page = pages[index];
        const rotation = (page.rotate + angle) % 360;
        const width = angle % 180 ? sizes[index].height : sizes[index].width;
        const viewport = page.getViewport({ scale: canvas.width / width, rotation });
        await page.render({ canvas, viewport }).promise;
      },
      close: () => task.destroy(),
    };
  } catch (error) {
    await task.destroy();
    throw error;
  }
}

export async function validateFiles(files) {
  if (!files.length || files.length > 32) throw new Error('1 bis 32 Stimmen wählen.');
  if (files.reduce((sum, file) => sum + file.size, 0) > 50 * 1024 * 1024) throw new Error('Maximal 50 MiB pro Stück.');
  for (const file of files) {
    if (!types.includes(file.type)) throw new Error('PDF, PNG oder JPEG wählen.');
    if (!file.size || file.size > maxFileBytes) throw new Error('Maximal 10 MiB pro Datei.');
    let source;
    try {
      source = await openSource(await file.arrayBuffer(), file.type);
      // Exercise each page before publishing. Only a thumbnail is needed for validation.
      const canvas = document.createElement('canvas');
      for (const [i, size] of source.sizes.entries()) {
        const scale = 96 / Math.max(size.width, size.height);
        canvas.width = Math.max(1, Math.round(size.width * scale));
        canvas.height = Math.max(1, Math.round(size.height * scale));
        await source.paint(canvas, 0, i);
      }
    } catch {
      throw new Error(`„${file.name}“ lässt sich nicht öffnen.`);
    } finally {
      await source?.close();
    }
  }
}

// Keep all page positions scrollable, but rasterize only the sheets around the viewport.
export class Viewer {
  constructor(scroller, container, onChange, onError, onInkChange) {
    this.scroller = scroller;
    this.container = container;
    this.onChange = onChange;
    this.onError = onError;
    this.ink = new Ink(container, onInkChange, onError);
    this.frames = [];
    this.generation = 0;
    this.zoom = 1;
    this.angle = 0;
    this.fitPage = false;
    this.paged = false;
    // Wheel steps can miss a snap point or skip several. Turn once per gesture
    // on a fully visible page, leaving tall pages and pinch zoom to the browser.
    let lastWheel = -Infinity;
    scroller.addEventListener('wheel', event => {
      if (!this.paged || !this.count || event.ctrlKey || event.shiftKey ||
          Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const index = this.indexAt(scroller.scrollTop);
      if (this.maxOffset(this.frames[index]) > 0) return;
      event.preventDefault();
      const next = this.frames[index + Math.sign(event.deltaY)];
      if (next && event.timeStamp - lastWheel > 160) scroller.scrollTop = next.slot.offsetTop;
      lastWheel = event.timeStamp;
    }, { passive: false });
    scroller.addEventListener('scroll', () => {
      if (this.scrollFrame) return;
      this.scrollFrame = requestAnimationFrame(() => {
        this.scrollFrame = 0;
        if (!this.source) return;
        // Some engines dispatch scroll before ResizeObserver when the device turns.
        // Old pixel coordinates then describe a different page in the new layout.
        if (this.restoreAfterReflow()) return;
        const manual = Math.abs(this.scroller.scrollTop - this.expectedTop) > 1;
        this.expectedTop = this.scroller.scrollTop;
        this.anchor = this.position();
        this.refresh().catch(onError);
        this.onChange(manual);
      });
    });
    new ResizeObserver(() => this.restoreAfterReflow()).observe(scroller);
  }

  get count() { return this.frames.length; }
  get canShrink() { return this.zoom > scales[0]; }
  get canGrow() { return this.zoom < scales.at(-1); }

  clear() {
    this.generation++;
    this.ink.close();
    this.frames = [];
    const previous = this.source;
    this.source = null;
    this.container.replaceChildren();
    this.scroller.scrollTo(0, 0);
    this.expectedTop = 0;
    this.anchor = null;
    Promise.resolve(previous?.close()).catch(this.onError);
  }

  async open(record, saved) {
    this.clear();
    const version = this.generation;
    const [source] = await Promise.all([openSource(record.bytes, record.mime), this.ink.open(record)]);
    if (version !== this.generation) {
      await source.close();
      return false;
    }
    this.source = source;
    this.zoom = scales.includes(saved?.zoom) ? saved.zoom : 1;
    this.angle = [0, 90, 180, 270].includes(saved?.angle) ? saved.angle : 0;
    this.fitPage = saved?.fitPage ?? this.fitPage;
    this.paged = saved?.paged ?? this.paged;
    this.frames = source.sizes.map((size, i) => {
      const slot = document.createElement('div');
      slot.className = 'slot';
      const sheet = document.createElement('div');
      sheet.className = 'sheet';
      sheet.setAttribute('role', 'group');
      sheet.setAttribute('aria-label', `Seite ${i + 1}`);
      slot.append(sheet);
      return { slot, sheet, size };
    });
    this.container.replaceChildren(...this.frames.map(frame => frame.slot));
    this.layout();
    this.go(saved?.page || 1, saved?.offset || 0);
    await this.refresh();
    return version === this.generation;
  }

  layout() {
    this.scroller.toggleAttribute('data-fit-page', this.fitPage);
    this.scroller.toggleAttribute('data-paged', this.paged);
    this.container.style.setProperty('--zoom', this.zoom);
    for (const { sheet, size } of this.frames) {
      sheet.style.setProperty('--ratio', this.angle % 180 ? size.height / size.width : size.width / size.height);
    }
  }

  restoreAfterReflow() {
    if (!this.anchor || (this.viewWidth === this.scroller.clientWidth && this.viewHeight === this.scroller.clientHeight)) return false;
    this.go(this.anchor.page, this.anchor.offset);
    this.refresh().catch(this.onError);
    return true;
  }

  indexAt(y) {
    let low = 0, high = this.count - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (this.frames[middle].slot.offsetTop <= y + 2) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  // In paged mode only scroll inside a sheet if it is taller than the viewport.
  maxOffset({ slot, sheet }) {
    return this.paged ? Math.max(0, slot.offsetHeight - this.scroller.clientHeight) : sheet.offsetHeight;
  }

  position() {
    if (!this.count) return { page: 1, offset: 0 };
    // A small pull toward the previous page should not turn the whole ensemble back.
    const index = this.indexAt(this.scroller.scrollTop + (this.paged ? this.scroller.clientHeight / 2 : 0));
    const frame = this.frames[index];
    const top = clamp(this.scroller.scrollTop - frame.slot.offsetTop, 0, this.maxOffset(frame));
    const offset = top / Math.max(1, frame.sheet.offsetHeight);
    return { page: index + 1, offset };
  }

  go(page, offset = 0) {
    if (!this.count) return;
    const frame = this.frames[clamp(page, 1, this.count) - 1];
    this.scroller.scrollTop = frame.slot.offsetTop + clamp(offset * frame.sheet.offsetHeight, 0, this.maxOffset(frame));
    this.expectedTop = this.scroller.scrollTop;
    this.anchor = this.position();
    this.viewWidth = this.scroller.clientWidth;
    this.viewHeight = this.scroller.clientHeight;
    this.onChange(false);
  }

  adjust(action) {
    if (!this.count) return;
    const position = this.position();
    if (action === 'fit') {
      this.fitPage = !this.fitPage;
      this.zoom = 1;
      this.scroller.scrollLeft = 0;
      position.offset = 0;
    } else if (action === 'paged') this.paged = !this.paged;
    else if (action === 'rotate') this.angle = (this.angle + 90) % 360;
    else {
      const step = action === 'larger' ? 1 : -1;
      this.zoom = scales[clamp(scales.indexOf(this.zoom) + step, 0, scales.length - 1)];
    }
    this.layout();
    this.go(position.page, position.offset);
    this.refresh().catch(this.onError);
  }

  async refresh() {
    const source = this.source;
    if (!source) return;
    const first = Math.max(0, this.indexAt(this.scroller.scrollTop) - 1);
    const last = Math.min(this.count - 1, this.indexAt(this.scroller.scrollTop + this.scroller.clientHeight) + 1);
    const pending = [];
    for (const [i, frame] of this.frames.entries()) {
      if (this.count > 3 && (i < first || i > last)) {
        if (frame.key) {
          frame.key = null;
          frame.sheet.replaceChildren();
        }
        continue;
      }
      const { sheet, size } = frame;
      const ratio = this.angle % 180 ? size.width / size.height : size.height / size.width;
      const width = Math.max(1, Math.round(Math.min(2400, 3200 / ratio, sheet.clientWidth * Math.min(2, devicePixelRatio))));
      const key = width + '/' + this.angle;
      if (frame.key !== key) {
        frame.key = key;
        const angle = this.angle;
        this.ink.mount(sheet, i + 1, size, angle);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = Math.max(1, Math.round(width * ratio));
        canvas.dataset.page = String(i + 1);
        canvas.setAttribute('aria-label', `Seite ${i + 1}`);
        frame.paint = Promise.resolve().then(() => source.paint(canvas, angle, i)).then(() => {
          if (frame.key === key && source === this.source) {
            sheet.querySelector('canvas')?.remove();
            sheet.prepend(canvas);
          }
        }).catch(error => {
          if (frame.key === key && source === this.source) {
            frame.key = null;
            throw error;
          }
        });
      }
      pending.push(frame.paint);
    }
    await Promise.all(pending);
  }
}
