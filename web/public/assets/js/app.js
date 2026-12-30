import { responseError } from './server-errors.js';
import { readDocument, saveDocument } from './storage.js';
import { incomingFiles, forgetFiles, shareKey } from './shared-files.js';
import { checkPages, checkSelection, downloadPart, previewImage, validateFiles, Viewer } from './viewer.js';
import { pdfBytes } from './webdav.js';
import { clearCloudSessions, showLibrary, usbSupported } from './library.js';
import { Setlist } from './setlist.js';
import { setupInkTools } from './ink-tools.js';

const $ = id => document.getElementById(id);
const viewer = new Viewer($('scroller'), $('document'), updateReading, showError, updateChrome);
setupInkTools(viewer.ink);
const setlist = new Setlist($('setlist-dialog'), (files, title) =>
  publishFiles(files, { takeLead: state.role !== 'leader', title, prepared: true }));
const storageKey = 'tuttipad-reading-position';
const panel = $('rehearsal-panel');
function closePanel() {
  if (panel.matches(':popover-open')) panel.hidePopover();
}
const compact = matchMedia('(max-width: 639px)');
function placeViewTools() {
  if (compact.matches) $('view-slot').append($('view-tools'));
  else $('fit').before($('view-tools'));
}
compact.addEventListener('change', placeViewTools);
placeViewTools();
function randomID() {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
let tab = sessionStorage.getItem('tuttipad-tab') ?? sessionStorage.getItem('probe-tab') ?? randomID();
sessionStorage.setItem('tuttipad-tab', tab);

let state = { role: 'player', work: null, positions: {}, mode: 'self', canLead: false };
let connected = false, uploading = false, changingRole = false;
let selected = '', current = null, loading = null, lastCue = null;
let reading = new AbortController();
let cueTimer, sendingCue, turn = 0;
let sharedFiles = [];
let failedPart = '';
let localPDF, incoming, stageReady;
const preview = $('preview');
const library = $('library-dialog');
const recent = new Map();

// Keep a small tab-local cache. Only the current file is persisted for offline use.
function remember(record) {
  if (!record.fingerprint) return;
  recent.delete(record.fingerprint);
  recent.set(record.fingerprint, record.bytes);
  let total = 0, count = 0;
  for (const [key, bytes] of [...recent].reverse()) {
    total += bytes.byteLength;
    if (++count > 8 || total > 24 * 1024 * 1024) recent.delete(key);
  }
}

function showPreview(sheet, text) {
  preview.querySelector('span').textContent = text;
  preview.querySelector('canvas, img')?.remove();
  preview.append(sheet);
  preview.showModal();
}

function hidePreview() {
  preview.close();
  preview.querySelector('canvas, img')?.remove();
}

// Keep the current score intact until the new PDF is published. A delayed
// image from a cancelled or superseded upload must never cover the next one.
function updateTransfer() {
  if (connected && state.role === 'leader' && state.pending) stageReady?.();
  const transfer = connected && state.role !== 'leader' && state.pending;
  if (incoming && incoming.id !== (transfer?.id || state.work?.id)) {
    if (incoming.image.isConnected) hidePreview();
    incoming = null;
  }
  $('pending').hidden = !transfer || incoming?.image.isConnected;
  if (!transfer?.ready || transfer.id === incoming?.id) return;
  const image = new Image();
  const request = incoming = { id: transfer.id, image };
  image.alt = 'Vorschau der ersten Seite';
  image.src = '/api/preview?id=' + encodeURIComponent(transfer.id);
  image.decode().then(() => {
    if (request !== incoming || state.pending?.id !== request.id || !connected) return;
    $('pending').hidden = true;
    showPreview(image, 'Vorschau · Seite 1 · PDF lädt …');
  }).catch(() => { /* The full PDF may already be available. */ });
}

function discardLocalPDF() {
  if (!localPDF) return;
  clearTimeout(localPDF.timer);
  localPDF.source?.close().catch(showError);
  localPDF = null;
  hidePreview();
}
try { $('follow').checked = (localStorage.getItem('tuttipad-follow') ?? localStorage.getItem('probe-follow')) !== 'off'; } catch { /* Default to following when invited. */ }

function showError(error) {
  $('retry').hidden = true;
  $('message').textContent = error.message || String(error);
  $('error').hidden = false;
}
$('dismiss').onclick = () => { $('error').hidden = true; };

function voiceName(part) {
  const stem = part.name.replace(/\.[^.]+$/, '');
  return stem.match(/\(([^()]+)\)$/)?.[1] || stem.split(/\s+[-–—]\s+|_/).at(-1).trim() || stem;
}

function updateChrome() {
  const leader = connected && state.role === 'leader';
  const busy = uploading || changingRole;
  const canLead = leader || state.canLead;
  const parts = state.work?.parts || [];
  $('invite').hidden = !connected;
  $('role').hidden = !connected || !canLead;
  $('role').disabled = busy;
  $('role').textContent = leader ? 'Leitung abgeben' : 'Probe leiten';
  $('open').hidden = connected && !leader;
  $('open').disabled = busy;
  $('open-label').textContent = uploading ? 'Öffnet …' : 'Noten öffnen';
  $('file').disabled = !leader || busy;
  $('show-usb').hidden = !usbSupported || (connected && !leader);
  $('show-usb').disabled = busy;
  $('show-setlist').hidden = connected && !canLead;
  setlist.update(connected && canLead && !busy);
  $('incoming').hidden = !sharedFiles.length;
  $('send-incoming').disabled = uploading || !connected || !canLead;
  $('send-incoming').textContent = !connected ? 'Offline' : leader ? 'Teilen' : state.canLead ? 'Leiten und teilen' : 'Nur für die Leitung';
  $('drop-incoming').disabled = uploading;
  $('voice-option').hidden = parts.length < 2 || !connected;
  $('mode-option').hidden = !leader || !current;
  $('follow-option').hidden = !connected || leader || !current || state.mode !== 'part' || !state.positions[current.id];
  if (!cueTimer && !sendingCue) $('mode').value = state.mode;
  $('choices').hidden = $('voice-option').hidden && $('mode-option').hidden && $('follow-option').hidden;
  $('app-name').hidden = !!current;
  $('document-name').textContent = current?.workTitle || current?.name || '';
  $('document-name').title = current?.name || '';
  $('piece-name').textContent = current?.name || '';
  // Keep the first voice selection and rehearsal setup directly accessible.
  if (panel.hasAttribute('popover') !== Boolean(current)) {
    panel.toggleAttribute('popover', Boolean(current));
    if (current) $('rehearsal').before($('open'));
    else $('session-actions').prepend($('open'));
  }
  $('participants').textContent = connected ? state.clients : 'Offline';
  $('rehearsal').setAttribute('aria-description', $('connection').textContent);
  $('rehearsal').hidden = !current;
  $('tools').hidden = !current;
  $('fit').title = viewer.fitPage ? 'Volle Breite' : 'Ganze Seite';
  $('fit').setAttribute('aria-label', $('fit').title);
  $('paged').setAttribute('aria-pressed', String(viewer.paged));
  $('paged').title = viewer.paged ? 'Fortlaufend scrollen' : 'Seitenweise blättern';
  $('pen').hidden = !viewer.ink.fingerprint;
  $('pen').setAttribute('aria-pressed', String(viewer.ink.enabled));
  $('ink-actions').hidden = !viewer.ink.enabled;
  if (!viewer.ink.enabled) $('ink-options').hidePopover?.();
  $('undo-ink').disabled = !viewer.ink.canUndo;
  $('redo-ink').disabled = !viewer.ink.canRedo;
  $('empty').hidden = !!current || (leader && !loading && !state.work) || (parts.length > 1 && !selected && connected);
  $('empty').textContent = loading ? 'Öffnet …' : !connected && $('connection').textContent === 'Offline'
    ? 'Keine Noten auf diesem Gerät.' : leader ? 'Noten für die Probe öffnen.' : 'Warte auf Noten.';
}

function updateReading(position, manual) {
  if (!current) return;
  if (document.activeElement !== $('page')) $('page').value = position.page;
  $('total').textContent = viewer.count;
  $('previous').disabled = position.page === 1;
  $('next').disabled = position.page === viewer.count;
  $('smaller').disabled = !viewer.canShrink;
  $('larger').disabled = !viewer.canGrow;
  try {
    const { angle, zoom, fitPage, paged } = viewer;
    localStorage.setItem(storageKey, JSON.stringify({ id: current.id, ...position, angle, zoom, fitPage, paged }));
  } catch { /* Reading remains available if device storage is full. */ }
  if (manual && $('mode').value !== 'self') queueCue(true);
}

function savedView(id) {
  try {
    const view = JSON.parse(localStorage.getItem(storageKey) ?? localStorage.getItem('probe-lesestand'));
    return view?.id === id && Number.isInteger(view.page) && Number.isFinite(view.offset) ? view : null;
  } catch { return null; }
}

async function post(path, body, headers = {}, signal) {
  const response = await fetch('/api/' + path, {
    method: 'POST', headers: { 'X-TuttiPad-Tab': tab, ...headers }, body, signal,
  });
  if (!response.ok) throw await responseError(response);
  return response;
}

function cancelCue() {
  clearTimeout(cueTimer);
  cueTimer = null;
  sendingCue?.abort();
  sendingCue = null;
}

// Continuous scrolling is sampled. A deliberate turn always takes priority,
// even if the previous HTTP acknowledgement hasn't arrived.
function queueCue(scrolling = false) {
  if (!connected || state.role !== 'leader' || !current || current.id !== selected) return;
  if (scrolling) {
    cueTimer ??= setTimeout(queueCue, 40);
    return;
  }
  cancelCue();
  sendCue(JSON.stringify({ work: state.work.id, part: selected, mode: $('mode').value,
    ...viewer.anchor, view, turn: ++turn }));
}

async function sendCue(body, retry = true) {
  const request = sendingCue = new AbortController();
  const timer = setTimeout(() => request.abort(), 800);
  try {
    await post('position', body, {}, request.signal);
  } catch (error) {
    if (sendingCue !== request || error.status === 409) return;
    if (retry && (request.signal.aborted || error instanceof TypeError)) return sendCue(body, false);
    showError(error);
  } finally {
    clearTimeout(timer);
    if (sendingCue === request) sendingCue = null;
  }
}

function followTarget(restore = false) {
  if (!connected || (!restore && state.role === 'leader') || state.mode === 'self' || !current) return;
  if (state.role !== 'leader' && (!$('follow').checked || viewer.ink.enabled)) return;
  const cue = state.positions[current.id];
  if (!cue || cue.seq === lastCue) return;
  lastCue = cue.seq;
  return cue;
}

function follow() {
  const cue = followTarget();
  if (cue) viewer.go(cue.page, cue.offset).catch(showError);
}

// One cancellation signal covers download, opening and the first paint.
function clearView(part = null) {
  reading.abort();
  reading = new AbortController();
  loading = part;
  current = null;
  lastCue = null;
  viewer.clear();
  $('document').dataset.id = '';
  updateChrome();
  return reading.signal;
}

async function display(record, source, offline = false) {
  const { signal } = reading;
  const saved = savedView(record.id);
  try {
    await viewer.open(record, saved, signal, source);
    if (signal.aborted) return;
    // The toolbar changes the viewport. Set it before positioning and painting.
    current = record;
    updateChrome();
    const target = followTarget(true) || saved;
    await viewer.go(target?.page || 1, target?.offset);
  } catch (error) {
    if (signal.aborted) return;
    current = null;
    viewer.clear();
    updateChrome();
    console.warn('Score viewer', error);
    throw new Error('Diese Noten lassen sich nicht öffnen.');
  }
  if (signal.aborted) return;
  remember(record);
  try {
    if (!offline) await saveDocument(record);
  } catch {
    if (!signal.aborted) showError(new Error('Auf diesem Gerät fehlt Speicher für die Offline-Kopie.'));
  }
  if (!signal.aborted) $('document').dataset.id = record.id;
}

async function readPart(part, signal) {
  if (localPDF?.id === part.id) {
    const local = localPDF;
    localPDF = null;
    clearTimeout(local.timer);
    return local;
  }
  const cached = recent.get(part.fingerprint);
  if (cached && (!part.size || cached.byteLength === part.size)) return { bytes: cached };
  const page = ($('follow').checked && state.positions[part.id]?.page) || 1;
  return downloadPart(part, signal, page, incoming?.image.isConnected ? null : canvas => {
    if (!uploading && !state.pending) showPreview(canvas, `Vorschau · Seite ${page} · PDF lädt …`);
  });
}

async function loadPart(part) {
  if (!part || part.id === current?.id || part.id === loading?.id) return;
  if (part.id !== localPDF?.id && !incoming?.image.isConnected) hidePreview();
  if (failedPart) $('error').hidden = true;
  failedPart = '';
  const signal = clearView(part);
  try {
    const { bytes, source } = await readPart(part, signal);
    if (signal.aborted) return source?.close();
    await display({ ...part, workTitle: state.work.title, bytes }, source);
  } catch (error) {
    if (!signal.aborted) {
      failedPart = part.id;
      showError(error instanceof TypeError ? new Error('Datei konnte nicht geladen werden.') : error);
      $('retry').hidden = !connected;
    }
  } finally {
    if (!signal.aborted) {
      if (incoming?.id === state.work?.id) incoming = null;
      if (!incoming?.image.isConnected) hidePreview();
      loading = null;
      updateChrome();
      if (!connected) restoreOffline().catch(showError);
    }
  }
}

async function restoreOffline() {
  if (current || loading) return;
  const { signal } = reading;
  const saved = await readDocument();
  if (!saved || connected || signal.aborted || current || loading) return;
  clearView();
  await display(saved, null, true);
}

$('retry').onclick = () => loadPart(state.work?.parts.find(part => part.id === failedPart)).catch(showError);

function choosePart(work) {
  if (work.parts.length === 1) return work.parts[0].id;
  if (work.parts.some(part => part.id === current?.id)) return current.id;
  const preference = localStorage.getItem('tuttipad-part') ?? localStorage.getItem('probe-stimme');
  const matching = work.parts.filter(part => voiceName(part).toLocaleLowerCase('de') === preference);
  return matching.length === 1 ? matching[0].id : state.role === 'leader' ? work.parts[0].id : '';
}

function receive(next) {
  const previous = state;
  if (previous.role === 'leader' && next.role !== 'leader') clearCloudSessions();
  if (library.open && (!connected || next.role !== 'leader')) library.close();
  state = next;
  const changedPiece = state.work?.id !== previous.work?.id;
  // Turning a page does not change the toolbar, the score or the selected voice.
  if (connected && !failedPart && !changedPiece && state.clients === previous.clients &&
      state.role === previous.role && state.canLead === previous.canLead && state.mode === previous.mode &&
      !state.pending && !previous.pending && state.positions[selected] && previous.positions[selected]) {
    follow();
    return;
  }
  connected = true;
  updateTransfer();
  $('connection').textContent = `${state.clients} verbunden`;
  if (changedPiece || (!state.work && (current || loading))) {
    selected = state.work ? choosePart(state.work) : '';
    const parts = state.work?.parts || [];
    const names = parts.map(voiceName);
    $('voice').replaceChildren(new Option('Stimme wählen', ''), ...parts.map((part, i) =>
      new Option(names.indexOf(names[i]) === names.lastIndexOf(names[i]) ? names[i] : part.name, part.id)));
    $('voice').options[0].disabled = true;
    $('voice').value = selected;
    if (!selected) {
      hidePreview();
      if (failedPart) $('error').hidden = true;
      failedPart = '';
      clearView();
      saveDocument(null).catch(showError);
    }
  }
  if (state.role !== 'leader' || (changedPiece && localPDF?.id !== selected)) discardLocalPDF();
  if (state.role !== previous.role || changedPiece) {
    cancelCue();
    lastCue = null;
  }
  updateChrome();
  const part = state.work?.parts.find(item => item.id === selected);
  // A new player joining mid-upload need not fetch the outgoing piece too.
  if (part && (!state.pending || current || loading)) loadPart(part).catch(showError);
  follow();
}

// A half-open mobile connection may stop receiving events without onerror.
// The server sends a pulse every 400 ms. Rejoining returns one current snapshot.
const view = randomID();
let events, reconnect, lastMessage = 0;
function connect() {
  clearTimeout(reconnect);
  events?.close();
  const stream = events = new EventSource('/api/events?' + new URLSearchParams({ tab, view }));
  const alive = () => {
    lastMessage = Date.now();
    clearTimeout(reconnect);
    reconnect = setTimeout(() => { if (!document.hidden) connect(); }, 1000);
  };
  stream.addEventListener('pulse', alive);
  stream.addEventListener('newtab', event => {
    tab = event.data;
    sessionStorage.setItem('tuttipad-tab', tab);
    connect();
  });
  stream.onmessage = event => {
    alive();
    receive(JSON.parse(event.data));
  };
  stream.onerror = () => {
    if (events !== stream) return;
    stream.close();
    clearTimeout(reconnect);
    reconnect = setTimeout(connect, 800);
    if (connected && library.open) library.close();
    if (connected) clearCloudSessions();
    connected = false;
    updateTransfer();
    cancelCue();
    $('connection').textContent = 'Offline';
    if (failedPart) $('error').hidden = true;
    updateChrome();
    restoreOffline().catch(showError);
  };
  reconnect = setTimeout(stream.onerror, 3500);
}
function resume() {
  if (events && !document.hidden && Date.now() - lastMessage > 400) connect();
}
document.addEventListener('visibilitychange', resume);
window.addEventListener('pageshow', resume);
window.addEventListener('online', resume);

$('voice').onchange = () => {
  const part = state.work?.parts.find(item => item.id === $('voice').value);
  if (!part) return;
  closePanel();
  selected = part.id;
  localStorage.setItem('tuttipad-part', voiceName(part).toLocaleLowerCase('de'));
  loadPart(part).catch(showError);
};
$('mode').onchange = () => {
  queueCue();
  closePanel();
};
$('follow').onchange = () => {
  try { localStorage.setItem('tuttipad-follow', $('follow').checked ? 'on' : 'off'); } catch { /* The tab still keeps the preference. */ }
  lastCue = null;
  follow();
  closePanel();
};
$('pen').onclick = () => {
  viewer.ink.setMode(!viewer.ink.enabled);
  updateChrome();
  if (!viewer.ink.enabled) follow();
};
$('undo-ink').onclick = () => viewer.ink.undo();
$('redo-ink').onclick = () => viewer.ink.redo();
$('role').onclick = async () => {
  closePanel();
  changingRole = true;
  updateChrome();
  try {
    await post('role', JSON.stringify({ role: state.role === 'leader' ? 'player' : 'leader' }));
  } catch (error) { showError(error); }
  finally {
    changingRole = false;
    updateChrome();
  }
};

function openLibrary(usb = false) {
  closePanel();
  const share = connected;
  const direct = share && state.staging && state.usbStage;
  showLibrary(library, { share, usb, direct }, async selection => {
    const { name, type, bytes, signal } = selection;
    if (share) {
      if (!connected || state.role !== 'leader') return false;
      const file = state.staging ? selection : new File([bytes], name, { type });
      return publishFiles([file], { selection });
    }
    const source = await checkPages(selection, bytes, null, signal);
    if (signal.aborted || connected) {
      await source.close();
      return false;
    }
    clearView();
    await display({ bytes, id: 'library-' + randomID(), name, mime: type }, source);
    return true;
  });
}
$('open').onclick = () => openLibrary();
$('show-usb').onclick = () => openLibrary(true);
$('show-setlist').onclick = () => {
  closePanel();
  setlist.show();
};

// The Mango stages USB snapshots itself. Local and remote files are uploaded
// by the leader. Only the PDF and its name are needed for the rehearsal.
async function sharePDF(file, headers, prepared, selection) {
  if (!selection) checkSelection([file]);
  const controller = new AbortController();
  const signal = selection ? AbortSignal.any([controller.signal, selection.signal]) : controller.signal;
  const minPreviewBytes = 2 * 1024 * 1024;
  const size = selection?.bytes?.byteLength ?? file.size;
  const transfer = state.livePreview && (selection?.usbPath || size >= minPreviewBytes)
    ? { 'X-TuttiPad-Preview': randomID() } : null;
  // A small JPEG can overtake a multi-megabyte POST on another connection.
  // Only the optional preview waits for the server to announce the transfer.
  const announced = transfer && !prepared && new Promise(resolve => { stageReady = resolve; });
  let checking, pending;
  try {
    const metadata = { ...headers, ...transfer };
    const snapshot = selection?.usbPath && await post('stage', null, { ...metadata, 'X-TuttiPad-USB': encodeURIComponent(selection.usbPath) }, signal);
    const bytes = snapshot ? await pdfBytes(snapshot) : (selection?.bytes ?? await file.arrayBuffer());
    let image, sending = true;
    function previewPage(canvas) {
      if (signal.aborted || !connected || state.role !== 'leader') return;
      showPreview(canvas, 'Vorschau · Wird geteilt …');
      // The size of a USB snapshot is only known once it arrives.
      if (transfer && sending && bytes.byteLength >= minPreviewBytes) image = previewImage(canvas).catch(() => null);
    }
    // Start encoding early, but only send after all pages pass validation.
    if (!prepared) checking = checkPages(file, bytes, previewPage, signal);
    const staged = snapshot || post('stage', bytes, metadata, signal).finally(() => { sending = false; });
    if (announced) Promise.all([checking, announced]).then(async () => {
      const blob = await image;
      if (blob && sending && connected && state.role === 'leader' && state.pending)
        await post('preview', blob, transfer, signal);
    }).catch(() => { /* Optional, fall back to the PDF range preview. */ });
    const [response, source] = await Promise.all([staged, checking]);
    const id = response.headers.get('X-TuttiPad-Stage');
    if (!id || !connected || signal.aborted) throw new Error('PDF konnte nicht geteilt werden.');
    // The session event can arrive before or after the HTTP acknowledgment.
    pending = localPDF = { id, bytes, source, timer: setTimeout(discardLocalPDF, 30000) };
    await post('document', null, { 'X-TuttiPad-Stage': id }, signal);
    // On a fast USB read the shared document can arrive before JPEG encoding finishes.
    sending = false;
  } catch (error) {
    controller.abort();
    if (transfer) post('preview', null, transfer).catch(() => {});
    if (!pending) checking?.then(source => source?.close()).catch(() => {});
    else if (pending === localPDF) discardLocalPDF();
    hidePreview();
    throw error;
  } finally {
    stageReady = null;
  }
}

async function publishFiles(files, { takeLead = false, title = '', prepared = false, selection } = {}) {
  if (!files.length || uploading || !connected) return false;
  discardLocalPDF();
  uploading = true;
  $('error').hidden = true;
  updateChrome();
  try {
    const stage = state.staging && files.length === 1 && files[0].type === 'application/pdf';
    if (!prepared && (!stage || takeLead)) await validateFiles(files);
    if (takeLead) await post('role', JSON.stringify({ role: 'leader' }));
    const headers = title ? { 'X-Work-Title': encodeURIComponent(title) } : {};
    if (files.length === 1) {
      const file = files[0];
      const metadata = { ...headers, 'Content-Type': file.type, 'X-File-Name': encodeURIComponent(file.name) };
      if (stage) await sharePDF(file, metadata, prepared || takeLead, selection);
      else await post('document', file, metadata, selection?.signal);
    } else {
      const form = new FormData();
      for (const file of files) form.append('file', file);
      await post('document', form, headers);
    }
    return true;
  } catch (error) {
    if (selection) throw error;
    showError(error);
    return false;
  } finally {
    uploading = false;
    updateChrome();
  }
}

$('file').onchange = async () => {
  if (state.role === 'leader') await publishFiles(Array.from($('file').files));
  $('file').value = '';
};

async function clearIncoming() {
  await forgetFiles(shareKey);
  sharedFiles = [];
  const url = new URL(location.href);
  url.searchParams.delete('share');
  url.searchParams.delete('teilen');
  history.replaceState(null, '', url);
  updateChrome();
}
$('drop-incoming').onclick = () => clearIncoming().catch(showError);
$('send-incoming').onclick = async () => {
  if (await publishFiles(sharedFiles, { takeLead: state.role !== 'leader' })) await clearIncoming().catch(showError);
};

const inviteDialog = $('invite-dialog');
let inviteRequest;
inviteDialog.querySelector('[data-close]').onclick = () => inviteDialog.close();
inviteDialog.addEventListener('close', () => inviteRequest?.abort());
$('invite').onclick = async () => {
  closePanel();
  const request = new AbortController();
  inviteRequest?.abort();
  inviteRequest = request;
  $('invite-qr').hidden = true;
  $('invite-link').value = '';
  $('copy-link').disabled = true;
  $('invite-message').textContent = 'Einladung wird geladen …';
  inviteDialog.showModal();
  try {
    const response = await fetch('/api/invite' + (location.protocol === 'https:' ? '?https' : ''), { signal: request.signal });
    if (!response.ok) throw new Error();
    const { link, localOnly, qr } = await response.json();
    if (request.signal.aborted) return;
    $('invite-qr').src = qr;
    $('invite-qr').hidden = localOnly;
    $('invite-link').value = link;
    $('copy-link').disabled = false;
    $('invite-message').textContent = localOnly ? 'Diese Adresse ist nur auf diesem Gerät erreichbar.' : '';
  } catch {
    if (!request.signal.aborted) $('invite-message').textContent = 'Die Einladung konnte nicht geladen werden.';
  }
};
$('copy-link').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('invite-link').value);
    $('invite-message').textContent = 'Link kopiert.';
  } catch {
    $('invite-link').focus();
    $('invite-link').select();
    $('invite-message').textContent = 'Der Probenlink ist zum Kopieren markiert.';
  }
};

function jump(number) {
  if (!viewer.count) return;
  viewer.go(number).catch(showError);
  if ($('mode').value !== 'self') queueCue();
}
$('jump').onsubmit = event => {
  event.preventDefault();
  const raw = $('page').value.trim();
  if (/^\d+$/.test(raw)) jump(Number(raw));
  $('page').value = viewer.anchor?.page ?? 1;
  $('page').blur();
};
$('page').onfocus = () => $('page').select();
$('page').onchange = () => $('jump').requestSubmit();
const previousPage = () => jump(viewer.position().page - 1);
const nextPage = () => jump(viewer.position().page + 1);
$('previous').onclick = previousPage;
$('next').onclick = nextPage;
const pageKeys = new Map([
  ['ArrowRight', nextPage], ['PageDown', nextPage], ['ArrowLeft', previousPage],
  ['PageUp', previousPage], ['Home', () => jump(1)], ['End', () => jump(viewer.count)],
]);
for (const action of ['rotate', 'larger', 'smaller', 'fit', 'paged']) {
  $(action).onclick = () => {
    viewer.adjust(action);
    updateChrome();
  };
}
document.addEventListener('keydown', event => {
  if (!current || event.altKey || preview.open ||
      event.target.closest?.('input, select, textarea, [contenteditable]') || panel.matches(':popover-open') ||
      inviteDialog.open || library.open || $('setlist-dialog').open) return;
  if (viewer.ink.enabled && (event.ctrlKey || event.metaKey) && /^[zy]$/i.test(event.key)) {
    event.preventDefault();
    if (event.shiftKey || event.key.toLowerCase() === 'y') viewer.ink.redo();
    else viewer.ink.undo();
    return;
  }
  if (event.ctrlKey || event.metaKey || event.shiftKey) return;
  const action = pageKeys.get(event.key);
  if (!action) return;
  event.preventDefault();
  if (!event.repeat) action();
});
async function prepareOffline() {
  if (!isSecureContext || !('serviceWorker' in navigator)) {
    $('offline').textContent = 'Offline-Start braucht HTTPS';
    $('offline').dataset.state = 'unavailable';
    return;
  }
  try {
    let registration;
    try {
      registration = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
    } catch (error) {
      registration = await navigator.serviceWorker.getRegistration();
      if (!registration?.active) throw error;
    }
    const worker = registration.installing || registration.waiting;
    while (worker && worker.state !== 'activated') {
      if (worker.state === 'redundant') throw new Error('Offline-Vorbereitung fehlgeschlagen.');
      await new Promise(resolve => worker.addEventListener('statechange', resolve, { once: true }));
    }
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) =>
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }),
      );
    }
    $('offline').textContent = 'Offline bereit';
    $('offline').dataset.state = 'ready';
  } catch {
    $('offline').textContent = 'Offline-Vorbereitung fehlgeschlagen';
    $('offline').dataset.state = 'failed';
  }
}

async function boot() {
  prepareOffline().catch(showError);
  await restoreOffline().catch(showError);
  connect();
  if (shareKey) {
    sharedFiles = await incomingFiles(shareKey);
    if (!sharedFiles.length) showError(new Error('Geteilte Datei nicht verfügbar. PDF, PNG oder JPEG erneut teilen.'));
    else $('incoming-name').textContent = sharedFiles.length === 1 ? sharedFiles[0].name : `${sharedFiles.length} Stimmen`;
    updateChrome();
  }
}
boot().catch(showError);
