import * as pdfjs from '../vendor/pdf.mjs';
import { Ink } from './ink.js';
import { responseError } from './server-errors.js';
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
      async paint(canvas, angle) {
        const ctx = canvas.getContext('2d');
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate(angle * Math.PI / 180);
        const [w, h] = angle % 180 ? [canvas.height, canvas.width] : [canvas.width, canvas.height];
        ctx.drawImage(image, -w / 2, -h / 2, w, h);
      },
      close: () => image.close(),
    };
  }
  return pdfSource(startPDF({ data: bytes.slice(0) }));
}

// Reuse the worker across scores, including on the Mango's plain HTTP origin.
let worker;
function startPDF(input) {
  worker ??= new pdfjs.PDFWorker();
  return pdfjs.getDocument({
    ...input, worker,
    standardFontDataUrl: '/assets/vendor/standard_fonts/',
    cMapUrl: '/assets/vendor/cmaps/', wasmUrl: '/assets/vendor/wasm/',
  });
}

async function pdfSource(task) {
  try {
    const pdf = await task.promise;
    const pages = await Promise.all(Array.from({ length: pdf.numPages }, (_, i) => pdf.getPage(i + 1)));
    const sizes = pages.map(page => page.getViewport({ scale: 1 }));
    const renders = [];
    return {
      sizes,
      cleanup(index) {
        renders[index]?.cancel();
        pages[index].cleanup();
      },
      async paint(canvas, angle, index) {
        const page = pages[index];
        const rotation = (page.rotate + angle) % 360;
        const width = angle % 180 ? sizes[index].height : sizes[index].width;
        const viewport = page.getViewport({ scale: canvas.width / width, rotation });
        renders[index]?.cancel();
        const render = page.render({ canvas, viewport });
        renders[index] = render;
        try { await render.promise; }
        finally { if (renders[index] === render) renders[index] = null; }
      },
      close: () => task.destroy(),
    };
  } catch (error) {
    await task.destroy();
    throw error;
  }
}

function pageCanvas(size, longestSide) {
  const scale = longestSide / Math.max(size.width, size.height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(size.width * scale));
  canvas.height = Math.max(1, Math.round(size.height * scale));
  return canvas;
}

const chunkSize = 128 * 1024;
const previewThreshold = 4 * chunkSize;

// Keep the checked first page small enough to send while the PDF is in flight.
export async function previewImage(sheet) {
  for (const [longest, quality] of [[1440, 0.8], [1080, 0.63], [720, 0.5]]) {
    const canvas = pageCanvas(sheet, longest);
    canvas.getContext('2d').drawImage(sheet, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
    canvas.width = 0;
    if (blob?.size && blob.size <= 192 * 1024) return blob;
  }
}

// A stalled request can outlive the Wi-Fi connection. Only time out idle
// reads, so a slow but progressing download is allowed to finish.
async function downloadBytes(url, size, signal, begin = 0, end = size) {
  const partial = begin !== 0 || end !== size;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const idle = new AbortController();
    const abort = () => idle.abort();
    signal.addEventListener('abort', abort);
    let timer = setTimeout(abort, 2000);
    try {
      const headers = partial ? { Range: `bytes=${begin}-${end - 1}` } : {};
      const response = await fetch(url, { cache: 'no-store', signal: idle.signal, headers });
      if (!response.ok) throw await responseError(response);
      if (!size) return new Uint8Array(await response.arrayBuffer());
      const full = response.status === 200;
      if (!full && (response.status !== 206 ||
          response.headers.get('Content-Range') !== `bytes ${begin}-${end - 1}/${size}`)) {
        throw new Error('Unvollständige Datei.');
      }
      const bytes = new Uint8Array(full ? size : end - begin);
      const reader = response.body.getReader();
      let offset = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes.set(value, offset);
        offset += value.length;
        clearTimeout(timer);
        timer = setTimeout(abort, 2000);
      }
      if (offset !== bytes.length) throw new Error('Unvollständige Datei.');
      return bytes;
    } catch (error) {
      if (signal.aborted || attempt || (!idle.signal.aborted && !(error instanceof TypeError))) {
        if (idle.signal.aborted) throw new Error('Übertragung unterbrochen. Bitte erneut laden.');
        throw error;
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }
}

// The worker asks for just the intervals it needs to draw the first sheet.
// getData then requests the missing intervals and supplies the full offline copy.
export async function downloadPart({ id, size, mime }, signal, pageNumber, preview) {
  const url = '/api/document?id=' + encodeURIComponent(id);
  if (!preview || mime !== 'application/pdf' || !Number.isInteger(size) || size < previewThreshold || size > maxFileBytes) {
    return { bytes: (await downloadBytes(url, size, signal)).buffer };
  }
  const range = new pdfjs.PDFDataRangeTransport(size, null, true);
  const controller = new AbortController();
  const requestSignal = AbortSignal.any([signal, controller.signal]);
  const interrupted = Promise.withResolvers();
  const stop = () => interrupted.reject(requestSignal.reason);
  requestSignal.addEventListener('abort', stop, { once: true });
  const starts = new Set();
  range.requestDataRange = async (begin, end) => {
    try {
      // Some PDFs make the parser rescan a long object for each missing
      // chunk. After several consecutive reads, fill the gap in one pass.
      if (starts.size >= 4 && starts.has(begin - chunkSize) && end - begin === chunkSize) {
        end = size;
        for (const start of starts) if (start > begin) end = Math.min(end, start);
      }
      starts.add(begin);
      const data = await downloadBytes(url, size, requestSignal, begin, end);
      // An intermediary may ignore Range and send the complete document.
      if (data.length === size && end - begin !== size) {
        interrupted.resolve({ bytes: data.buffer });
        return;
      }
      if (!requestSignal.aborted) range.onDataRange(begin, data);
    } catch (error) { interrupted.reject(error); }
  };
  const task = startPDF({ range, rangeChunkSize: chunkSize, disableStream: true, disableAutoFetch: true });
  async function read() {
    const pdf = await task.promise;
    const page = await pdf.getPage(clamp(pageNumber, 1, pdf.numPages));
    const dimensions = page.getViewport({ scale: 1 });
    const canvas = pageCanvas(dimensions, 1800);
    const viewport = page.getViewport({ scale: canvas.width / dimensions.width });
    await page.render({ canvas, viewport }).promise;
    if (!requestSignal.aborted) preview(canvas);
    const data = await pdf.getData();
    return { bytes: data.buffer, source: await pdfSource(task) };
  }
  let result;
  try {
    result = await Promise.race([read(), interrupted.promise]);
    return result;
  } finally {
    requestSignal.removeEventListener('abort', stop);
    controller.abort();
    if (!result?.source) await task.destroy();
  }
}

export function checkSelection(files) {
  if (!files.length || files.length > 32) throw new Error('1 bis 32 Stimmen wählen.');
  if (files.reduce((sum, file) => sum + file.size, 0) > 50 * 1024 * 1024) throw new Error('Maximal 50 MiB pro Stück.');
  for (const file of files) {
    if (!types.includes(file.type)) throw new Error('PDF, PNG oder JPEG wählen.');
    if (!file.size || file.size > maxFileBytes) throw new Error('Maximal 10 MiB pro Datei.');
  }
}

export async function checkPages(file, bytes, preview, signal) {
  let source;
  try {
    source = await openSource(bytes, file.type);
    async function check(i) {
      signal?.throwIfAborted();
      const show = i === 0 && preview && bytes.byteLength >= previewThreshold;
      const canvas = pageCanvas(source.sizes[i], show ? 1800 : 96);
      await source.paint(canvas, 0, i);
      if (show) preview(canvas);
      if (i > 0) source.cleanup?.(i);
    }
    // Keep the first sheet, then check two off-screen scans at a time.
    await check(0);
    for (let i = 1; i < source.sizes.length; i += 2) {
      await Promise.all([check(i), i + 1 < source.sizes.length && check(i + 1)]);
    }
    return source;
  } catch {
    await source?.close();
    throw new Error(`„${file.name}“ lässt sich nicht öffnen.`);
  }
}

export async function validateFiles(files, copies) {
  checkSelection(files);
  for (const file of files) {
    const bytes = await file.arrayBuffer();
    const source = await checkPages(file, bytes);
    await source.close();
    copies?.push({ name: file.name, type: file.type, bytes });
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
    this.active = new Map();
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
        if (Math.abs(scroller.scrollTop - this.expectedTop) <= 1) return;
        this.expectedTop = this.scroller.scrollTop;
        this.anchor = this.position();
        this.refresh().catch(onError);
        this.onChange(this.anchor, true);
      });
    });
    new ResizeObserver(() => this.restoreAfterReflow()).observe(scroller);
  }

  get count() { return this.frames.length; }
  get canShrink() { return this.zoom > scales[0]; }
  get canGrow() { return this.zoom < scales.at(-1); }

  clear() {
    clearTimeout(this.prefetch);
    this.active.clear();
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

  async open(record, saved, signal, prepared) {
    const [source] = await Promise.all([prepared ?? openSource(record.bytes, record.mime), this.ink.open(record)]);
    if (signal.aborted) return source.close();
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
    this.go(this.anchor.page, this.anchor.offset).catch(this.onError);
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

  async go(page, offset = 0) {
    if (!this.count) return;
    const frame = this.frames[clamp(page, 1, this.count) - 1];
    this.scroller.scrollTop = frame.slot.offsetTop + clamp(offset * frame.sheet.offsetHeight, 0, this.maxOffset(frame));
    this.expectedTop = this.scroller.scrollTop;
    this.anchor = this.position();
    this.viewWidth = this.scroller.clientWidth;
    this.viewHeight = this.scroller.clientHeight;
    this.onChange(this.anchor, false);
    return this.refresh();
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
    this.go(position.page, position.offset).catch(this.onError);
  }

  // Paint the target first. Neither a neighbour nor a discarded render can
  // delay the visible sheet. Work per turn is bounded by the viewport.
  refresh() {
    const top = this.scroller.scrollTop;
    const visible = this.indexAt(top);
    const bottom = this.indexAt(top + this.scroller.clientHeight - 3);
    const first = this.count <= 3 ? 0 : Math.max(0, visible - 1);
    const last = this.count <= 3 ? this.count - 1 : Math.min(this.count - 1, bottom + 1);
    for (const i of this.active.keys()) {
      if (i >= first && i <= last) continue;
      this.active.delete(i);
      this.source.cleanup?.(i);
      this.frames[i].sheet.replaceChildren();
    }
    const target = this.render(visible);
    for (let i = visible + 1; i <= bottom; i++) this.render(i).catch(this.onError);
    // Let rapid jumps settle before decoding off-screen scans.
    clearTimeout(this.prefetch);
    this.prefetch = setTimeout(() => {
      for (let i = bottom + 1; i <= last; i++) this.render(i).catch(this.onError);
      for (let i = first; i < visible; i++) this.render(i).catch(this.onError);
    }, 60);
    return target;
  }

  render(i) {
    const { sheet, size } = this.frames[i];
    const ratio = this.angle % 180 ? size.width / size.height : size.height / size.width;
    const width = Math.max(1, Math.round(Math.min(2400, 3200 / ratio, sheet.clientWidth * Math.min(2, devicePixelRatio))));
    const key = width + '/' + this.angle;
    const active = this.active.get(i);
    if (active?.key === key) return active.paint;
    this.ink.mount(sheet, i + 1, size, this.angle);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = Math.max(1, Math.round(width * ratio));
    canvas.dataset.page = String(i + 1);
    canvas.setAttribute('aria-label', `Seite ${i + 1}`);
    const job = { key };
    this.active.set(i, job);
    job.paint = this.source.paint(canvas, this.angle, i).then(() => {
      if (this.active.get(i) !== job) return;
      sheet.querySelector('canvas')?.remove();
      sheet.prepend(canvas);
    }).catch(error => {
      if (this.active.get(i) !== job) return;
      this.active.delete(i);
      throw error;
    });
    return job.paint;
  }
}
