import { responseError } from './server-errors.js';
import { readDocument, saveDocument } from './storage.js';
import { incomingFiles, forgetFiles, shareKey } from './shared-files.js';
import { validateFiles, Viewer } from './viewer.js';
import { showUSB, usbSupported } from './usb.js';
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
let tab = sessionStorage.getItem('tuttipad-tab') ?? sessionStorage.getItem('probe-tab');
if (!tab) {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  tab = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
sessionStorage.setItem('tuttipad-tab', tab);

let state = { role: 'player', work: null, positions: {}, mode: 'self', canLead: false };
let connected = false, uploading = false, changingRole = false;
let selected = '', current = null, loading = null, generation = 0, lastCue = null;
let pendingCue = null, cueTimer, sendingCue = false;
let sharedFiles = [];
let failedPart = '';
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
  const parts = state.work?.parts || [];
  $('invite').hidden = !connected;
  $('role').hidden = !connected || (!leader && !state.canLead);
  $('role').disabled = changingRole || uploading;
  $('role').textContent = leader ? 'Leitung abgeben' : 'Probe leiten';
  $('open').hidden = !leader;
  $('open').disabled = uploading || changingRole;
  $('open-label').textContent = uploading ? 'Öffnet …' : 'Noten öffnen';
  $('file').disabled = !leader || uploading || changingRole;
  $('show-usb').hidden = !usbSupported || (connected && !leader);
  $('show-usb').disabled = uploading || changingRole;
  $('show-setlist').hidden = connected && !leader && !state.canLead;
  setlist.update(connected && (leader || state.canLead) && !uploading && !changingRole);
  $('incoming').hidden = !sharedFiles.length;
  $('send-incoming').disabled = uploading || !connected || (!leader && !state.canLead);
  $('send-incoming').textContent = !connected ? 'Offline' : leader ? 'Teilen' : state.canLead ? 'Leiten und teilen' : 'Nur für die Leitung';
  $('drop-incoming').disabled = uploading;
  $('voice-option').hidden = parts.length < 2 || !connected;
  $('mode-option').hidden = !leader || !current;
  $('follow-option').hidden = !connected || leader || !current || state.mode !== 'part' || !state.positions[current.id];
  if (!pendingCue && !sendingCue) $('mode').value = state.mode;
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

function updateReading(manual) {
  if (!viewer.count || !current) return;
  const position = viewer.position();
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
  if (manual && $('mode').value !== 'self') queueCue();
}

function savedView(id) {
  try {
    const view = JSON.parse(localStorage.getItem(storageKey) ?? localStorage.getItem('probe-lesestand'));
    return view?.id === id && Number.isInteger(view.page) && Number.isFinite(view.offset) ? view : null;
  } catch { return null; }
}

async function post(path, body, headers = {}) {
  const response = await fetch('/api/' + path, {
    method: 'POST', headers: { 'X-TuttiPad-Tab': tab, ...headers }, body,
  });
  if (!response.ok) throw await responseError(response);
}

function queueCue() {
  if (!connected || state.role !== 'leader' || !current || !state.work || current.id !== selected) return;
  pendingCue = { work: state.work.id, part: selected, mode: $('mode').value, ...viewer.position() };
  if (!sendingCue && !cueTimer) cueTimer = setTimeout(sendCue, 60);
}

async function sendCue() {
  cueTimer = null;
  const cue = pendingCue;
  pendingCue = null;
  if (!cue) return;
  sendingCue = true;
  try {
    await post('position', JSON.stringify(cue));
  } catch (error) {
    if (connected && state.role === 'leader' && state.work?.id === cue.work && error.status !== 409) showError(error);
  } finally {
    sendingCue = false;
    if (pendingCue) cueTimer = setTimeout(sendCue, 0);
  }
}

function follow(restore = false) {
  if (!connected || (!restore && state.role === 'leader') || state.mode === 'self' || !current) return;
  if (state.role !== 'leader' && (!$('follow').checked || viewer.ink.enabled)) return;
  const cue = state.positions[current.id];
  if (!cue || cue.seq === lastCue) return;
  lastCue = cue.seq;
  viewer.go(cue.page, cue.offset);
}

function clearView() {
  generation++;
  loading?.controller.abort();
  loading = null;
  current = null;
  lastCue = null;
  viewer.clear();
  $('document').dataset.id = '';
  updateChrome();
}

async function display(record, version) {
  const saved = savedView(record.id);
  try {
    if (!(await viewer.open(record, saved)) || version !== generation) return;
  } catch (error) {
    if (version !== generation) return;
    console.warn('Score viewer', error);
    throw new Error('Diese Noten lassen sich nicht öffnen.');
  }
  // The toolbar changes the viewport height, so bring the intended position back into view.
  current = record;
  updateChrome();
  viewer.go(saved?.page || 1, saved?.offset || 0);
  follow(true);
  await viewer.refresh();
  if (version !== generation) return;
  try {
    await saveDocument(record);
  } catch {
    if (version === generation) showError(new Error('Auf diesem Gerät fehlt Speicher für die Offline-Kopie.'));
  }
  if (version === generation) $('document').dataset.id = record.id;
}

async function loadPart(part) {
  if (!part || part.id === current?.id || part.id === loading?.id) return;
  if (failedPart) $('error').hidden = true;
  failedPart = '';
  clearView();
  const version = generation;
  const controller = new AbortController();
  loading = { id: part.id, controller };
  updateChrome();
  try {
    const response = await fetch('/api/document?id=' + encodeURIComponent(part.id), { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw await responseError(response);
    const bytes = await response.arrayBuffer();
    if (version === generation) await display({ ...part, workTitle: state.work.title, bytes }, version);
  } catch (error) {
    if (version === generation) {
      failedPart = part.id;
      showError(error instanceof TypeError ? new Error('Datei konnte nicht geladen werden.') : error);
      $('retry').hidden = !connected;
    }
  } finally {
    if (version === generation) {
      loading = null;
      updateChrome();
      if (!connected) restoreOffline().catch(showError);
    }
  }
}

async function restoreOffline() {
  if (current || loading) return;
  const version = generation;
  const saved = await readDocument();
  if (version === generation && !connected && !current && !loading && saved) await display(saved, version);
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
  state = next;
  connected = true;
  $('connection').textContent = `${state.clients} verbunden`;
  if (previous.work?.id !== state.work?.id || (!state.work && (current || loading))) {
    selected = state.work ? choosePart(state.work) : '';
    const parts = state.work?.parts || [];
    const names = parts.map(voiceName);
    $('voice').replaceChildren(new Option('Stimme wählen', ''), ...parts.map((part, i) =>
      new Option(names.indexOf(names[i]) === names.lastIndexOf(names[i]) ? names[i] : part.name, part.id)));
    $('voice').options[0].disabled = true;
    $('voice').value = selected;
    pendingCue = null;
    lastCue = null;
    if (!selected) {
      if (failedPart) $('error').hidden = true;
      failedPart = '';
      clearView();
      saveDocument(null).catch(showError);
    }
  }
  if (state.role !== previous.role) lastCue = null;
  updateChrome();
  const part = state.work?.parts.find(item => item.id === selected);
  if (part) loadPart(part).catch(showError);
  follow();
}

function connect() {
  const events = new EventSource('/api/events?tab=' + encodeURIComponent(tab));
  events.addEventListener('newtab', event => {
    events.close();
    tab = event.data;
    sessionStorage.setItem('tuttipad-tab', tab);
    connect();
  });
  events.onmessage = event => receive(JSON.parse(event.data));
  events.onerror = () => {
    connected = false;
    pendingCue = null;
    $('connection').textContent = 'Offline';
    if (failedPart) $('error').hidden = true;
    updateChrome();
    restoreOffline().catch(showError);
  };
}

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

$('open').onclick = () => $('file').click();
$('show-usb').onclick = () => {
  closePanel();
  const share = connected;
  showUSB($('usb-dialog'), share, async (name, bytes, signal) => {
    const file = new File([bytes], name, { type: 'application/pdf' });
    await validateFiles([file]);
    if (signal.aborted) return false;
    if (share) return connected && state.role === 'leader' && publishFiles([file], { prepared: true });
    if (connected) return false;
    const id = 'usb-' + crypto.getRandomValues(new Uint32Array(4)).join('-');
    clearView();
    await display({ bytes, id, name, mime: file.type }, generation);
    return true;
  });
};
$('show-setlist').onclick = () => {
  closePanel();
  setlist.show();
};
async function publishFiles(files, { takeLead = false, title = '', prepared = false } = {}) {
  if (!files.length || uploading || !connected) return false;
  uploading = true;
  $('error').hidden = true;
  updateChrome();
  try {
    if (!prepared) await validateFiles(files);
    if (takeLead) await post('role', JSON.stringify({ role: 'leader' }));
    const headers = title ? { 'X-Work-Title': encodeURIComponent(title) } : {};
    if (files.length === 1) {
      const file = files[0];
      await post('document', file, { ...headers, 'Content-Type': file.type, 'X-File-Name': encodeURIComponent(file.name) });
    } else {
      const form = new FormData();
      for (const file of files) form.append('file', file);
      await post('document', form, headers);
    }
    return true;
  } catch (error) {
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
  viewer.go(number);
  $('page').value = viewer.position().page;
  if ($('mode').value !== 'self') queueCue();
}
$('jump').onsubmit = event => {
  event.preventDefault();
  const raw = $('page').value.trim();
  if (/^\d+$/.test(raw)) jump(Math.max(1, Math.min(viewer.count, Number(raw))));
  $('page').value = viewer.position().page;
  $('page').blur();
};
$('page').onfocus = () => $('page').select();
$('page').onchange = () => $('jump').requestSubmit();
$('previous').onclick = () => jump(viewer.position().page - 1);
$('next').onclick = () => jump(viewer.position().page + 1);
for (const action of ['rotate', 'larger', 'smaller', 'fit', 'paged']) {
  $(action).onclick = () => {
    viewer.adjust(action);
    updateChrome();
  };
}
document.addEventListener('keydown', event => {
  if (!current || event.altKey ||
      event.target.closest?.('input, select, textarea, [contenteditable]') || panel.matches(':popover-open') ||
      inviteDialog.open || $('usb-dialog').open || $('setlist-dialog').open) return;
  if (viewer.ink.enabled && (event.ctrlKey || event.metaKey) && /^[zy]$/i.test(event.key)) {
    event.preventDefault();
    if (event.shiftKey || event.key.toLowerCase() === 'y') viewer.ink.redo();
    else viewer.ink.undo();
    return;
  }
  if (event.ctrlKey || event.metaKey || event.shiftKey) return;
  const page = viewer.position().page;
  const target = new Map([
    ['ArrowRight', page + 1], ['PageDown', page + 1], ['ArrowLeft', page - 1],
    ['PageUp', page - 1], ['Home', 1], ['End', viewer.count],
  ]).get(event.key);
  if (target === undefined) return;
  event.preventDefault();
  if (!event.repeat) jump(target);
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
    if (worker && worker.state !== 'activated') {
      await new Promise((resolve, reject) => {
        const changed = () => {
          if (worker.state === 'activated' || worker.state === 'redundant') {
            worker.removeEventListener('statechange', changed);
            if (worker.state === 'activated') resolve();
            else reject(new Error('Offline-Vorbereitung fehlgeschlagen.'));
          }
        };
        worker.addEventListener('statechange', changed);
        changed();
      });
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
  try {
    const saved = await readDocument();
    if (saved) await display(saved, generation);
  } catch (error) { showError(error); }
  connect();
  if (shareKey) {
    sharedFiles = await incomingFiles(shareKey);
    if (!sharedFiles.length) showError(new Error('Geteilte Datei nicht verfügbar. PDF, PNG oder JPEG erneut teilen.'));
    else $('incoming-name').textContent = sharedFiles.length === 1 ? sharedFiles[0].name : `${sharedFiles.length} Stimmen`;
    updateChrome();
  }
}
boot().catch(showError);
