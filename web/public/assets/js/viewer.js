import * as pdfjs from '../vendor/pdf.mjs';
import { EventBus, PDFViewer, RenderingStates } from '../vendor/pdf_viewer.mjs';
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
      paintImage(canvas, angle = 0) {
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
    return { pdf, pages, sizes, close: () => task.destroy() };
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
      const page = source.pages?.[i];
      if (page) {
        const viewport = page.getViewport({ scale: canvas.width / source.sizes[i].width });
        await page.render({ canvas, viewport }).promise;
        if (i > 0) page.cleanup();
      } else source.paintImage(canvas);
      if (show) preview(canvas);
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

export class Viewer {
  paged = false;
  fitPage = false;

  constructor(scroller, container, onChange, onError, onInkChange) {
    Object.assign(this, { scroller, container, onChange, onError });
    this.ink = new Ink(container, onInkChange, onError);
    const eventBus = new EventBus();
    this.pdf = new PDFViewer({
      container: scroller, viewer: container, eventBus, removePageBorders: true,
      textLayerMode: 0, annotationMode: pdfjs.AnnotationMode.ENABLE,
      annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
      imageResourcesPath: '/assets/vendor/images/',
      enableDetailCanvas: false, maxCanvasPixels: 2400 * 3200, maxCanvasDim: 3200,
    });
    eventBus.on('pagerendered', ({ source: view, pageNumber, error }) => {
      if (this.pdf.getPageView(pageNumber - 1) !== view) return;
      const pending = this.anchor?.page === pageNumber ? this.firstPaint : null;
      if (pending) this.firstPaint = null;
      if (error) return pending ? pending.reject(error) : onError(error);
      // PDF.js replaces page contents when re-rendering or evicting a page.
      view.canvas.dataset.page = pageNumber;
      this.ink.mount(view.div, pageNumber, this.source.sizes[pageNumber - 1], this.angle);
      pending?.resolve();
    });
    eventBus.on('updateviewarea', ({ location }) => {
      this.scrolled(this.paged ? this.pdf.currentPageNumber : location.pageNumber);
    });
    // Trackpads can keep sending momentum events between two deliberate swipes.
    let lastWheel = -Infinity, lastTurn = -Infinity, velocity = 0, distance = 0;
    scroller.addEventListener('wheel', event => {
      if (!this.paged || !this.anchor || event.ctrlKey || event.shiftKey ||
          Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      if (container.children[this.anchor.page - 1].offsetHeight > scroller.clientHeight) return;
      event.preventDefault();
      const { timeStamp, deltaY, deltaMode } = event;
      const fresh = timeStamp - lastWheel > 100 || deltaY * velocity < 0;
      // Allow 1% tolerance so a steady input can catch up with the moving average.
      const slowing = Math.abs(deltaY) < Math.abs(velocity) * 0.99;
      lastWheel = timeStamp;
      velocity = fresh ? deltaY : (velocity + deltaY) / 2;
      // Ignore the decaying tail. A new push or sustained scrolling can turn again
      // without waiting for silence, even if individual deltas fluctuate.
      if (!fresh) {
        if (timeStamp - lastTurn < 180 || slowing) return;
        distance += Math.abs(deltaY);
        if (deltaMode === WheelEvent.DOM_DELTA_PIXEL && distance < 32) return;
      }
      lastTurn = timeStamp;
      distance = 0;
      const next = container.children[this.anchor.page - 1 + Math.sign(deltaY)];
      if (next) scroller.scrollTop = next.offsetTop;
    }, { passive: false });
    new ResizeObserver(() => {
      if (this.anchor && this.resized()) this.reflow();
    }).observe(scroller);
  }

  get count() { return this.source?.sizes.length || 0; }
  get canShrink() { return this.zoom > scales[0]; }
  get canGrow() { return this.zoom < scales.at(-1); }
  position() { return this.anchor || { page: 1, offset: 0 }; }
  resized() { return this.width !== this.scroller.clientWidth || this.height !== this.scroller.clientHeight; }

  clear() {
    this.firstPaint?.resolve();
    this.firstPaint = null;
    this.ink.close();
    const previous = this.source;
    this.source = this.anchor = null;
    this.pdf.setDocument(null);
    this.container.replaceChildren();
    this.scroller.scrollTo(0, 0);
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
    if (source.pdf) {
      this.pdf.setDocument(source.pdf);
      await this.pdf.firstPagePromise;
      if (signal.aborted) return;
    } else {
      this.scroller.addEventListener('scroll', () => this.scrolled(1), { signal });
    }
    // A slot keeps short pages centred in paged mode and the last page reachable.
    for (let i = 0; i < this.count; i++) {
      const view = this.pdf.getPageView(i);
      if (view && !view.pdfPage) view.setPdfPage(source.pages[i]);
      const slot = document.createElement('div');
      slot.className = 'slot';
      const sheet = view?.div || document.createElement('div');
      sheet.classList.add('sheet');
      sheet.setAttribute('role', 'group');
      sheet.setAttribute('aria-label', `Seite ${i + 1}`);
      slot.append(sheet);
      this.container.append(slot);
    }
    this.mixed = source.pdf && !this.pdf.hasEqualPageSizes;
  }

  fitScale({ width, height }) {
    return Math.min(this.width / width, this.fitPage ? this.height / height : Infinity) * this.zoom;
  }

  layout() {
    this.width = this.scroller.clientWidth;
    this.height = this.scroller.clientHeight;
    this.scroller.toggleAttribute('data-paged', this.paged);
    this.scroller.toggleAttribute('data-fit-page', this.fitPage);
    if (!this.source.pdf) return this.picture();
    this.pdf.pagesRotation = this.angle;
    this.pdf.currentScaleValue = this.fitPage ? 'page-fit' : 'page-width';
    if (this.zoom !== 1) this.pdf.currentScale *= this.zoom;
    // PDFViewer uses one scale for the entire document, even for mixed paper sizes.
    if (!this.mixed) return;
    for (let i = 0; i < this.count; i++) {
      const view = this.pdf.getPageView(i);
      const factor = this.fitScale(view);
      if (Math.abs(factor - 1) > 0.00001) view.update({ scale: view.scale * factor });
      view.div.style.setProperty('--scale-factor', view.viewport.scale);
    }
  }

  picture() {
    const size = this.source.sizes[0];
    const [width, height] = this.angle % 180 ? [size.height, size.width] : [size.width, size.height];
    const scale = this.fitScale({ width, height });
    const sheet = this.container.querySelector('.sheet');
    sheet.style.width = width * scale + 'px';
    sheet.style.height = height * scale + 'px';
    const canvas = pageCanvas({ width, height }, Math.min(3200, Math.max(width, height) * scale * devicePixelRatio));
    canvas.dataset.page = 1;
    this.source.paintImage(canvas, this.angle);
    sheet.querySelector('canvas')?.remove();
    sheet.prepend(canvas);
    this.ink.mount(sheet, 1, size, this.angle);
  }

  scrolled(page) {
    if (!this.anchor || this.resized() || Math.abs(this.scroller.scrollTop - this.expectedTop) <= 1) return;
    this.recordPosition(page, true);
  }

  recordPosition(page, manual) {
    const slot = this.container.children[page - 1];
    this.expectedTop = this.scroller.scrollTop;
    const offset = (this.expectedTop - slot.offsetTop) / slot.firstElementChild.offsetHeight;
    this.anchor = { page, offset: clamp(offset, 0, 1) };
    this.onChange(this.anchor, manual);
    // A turn to an already rendered page won't fire another pagerendered event.
    if (this.firstPaint && this.pdf.getPageView(page - 1).renderingState === RenderingStates.FINISHED) {
      this.firstPaint.resolve();
      this.firstPaint = null;
    }
  }

  async go(page, offset = 0, relayout = false) {
    if (!this.count) return;
    const opening = !this.anchor;
    this.anchor = null;
    if (opening || relayout || this.resized()) this.layout();
    page = clamp(page, 1, this.count);
    const view = this.pdf.getPageView(page - 1);
    if (view && this.pdf.currentPageNumber !== page) this.pdf.currentPageNumber = page;
    const slot = this.container.children[page - 1];
    const height = slot.firstElementChild.offsetHeight;
    const limit = this.paged ? Math.max(0, slot.offsetHeight - this.height) : height;
    this.scroller.scrollTop = slot.offsetTop + clamp(offset * height, 0, limit);
    // Keep the preview until the requested sheet is painted, even on a late join.
    if (opening && view) this.firstPaint = Promise.withResolvers();
    this.recordPosition(page, false);
    if (view) this.pdf.update();
    if (opening) return this.firstPaint?.promise;
  }

  reflow() {
    this.go(this.anchor.page, this.anchor.offset, true).catch(this.onError);
  }

  adjust(action) {
    if (!this.anchor) return;
    if (action === 'fit') {
      this.fitPage = !this.fitPage;
      this.zoom = 1;
      this.scroller.scrollLeft = this.anchor.offset = 0;
    } else if (action === 'paged') this.paged = !this.paged;
    else if (action === 'rotate') this.angle = (this.angle + 90) % 360;
    else this.zoom = scales[clamp(scales.indexOf(this.zoom) + (action === 'larger' ? 1 : -1), 0, scales.length - 1)];
    this.reflow();
  }
}
