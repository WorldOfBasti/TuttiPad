import { listFolder, normalizeRoot, readPDF } from './webdav.js';
import { canRemember, forgetConnection, listConnections, loadConnection, onMango, saveConnection } from './connections.js';

const mango = { label: 'USB-Noten', url: 'http://192.168.8.1:18473/Noten/', folder: [] };
export const usbSupported = onMango || location.origin === 'https://tuttipad.de';

const paths = {
  library: 'M6 17a4 4 0 0 1-1-8 7 7 0 0 1 13 1 4 4 0 0 1 0 8H6Z',
  folder: 'M2 5h8l2 3h10v12H2ZM2 9h20',
  pdf: 'M5 3h9l5 5v13H5ZM14 3v6h5M9 13h6M9 17h4',
  remove: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7',
};
function button(icon, label, action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('aria-label', label);
  // Only static icon paths go into markup. Server-provided names are always text.
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + paths[icon] + '"/></svg>';
  button.onclick = action;
  return button;
}

function row(list, icon, name, action) {
  const item = document.createElement('li');
  const control = button(icon, name, action);
  const title = document.createElement('span');
  title.textContent = name;
  control.append(title);
  item.append(control);
  list.append(item);
  return { item, control, title };
}

// A Nextcloud share is another WebDAV folder. Only translate a pasted link
// if the user explicitly selects that option. Preserve any installation prefix.
const sharePath = /\/(?:index\.php\/)?s\/([a-zA-Z0-9_-]+)\/?$/;
function connection(form) {
  let url = normalizeRoot(form.querySelector('#dav-url').value);
  let username = form.querySelector('#dav-user').value.trim();
  const password = form.querySelector('#dav-password').value;
  if (form.querySelector('#dav-share').checked) {
    const endpoint = new URL(url);
    if (!isSecureContext || endpoint.protocol !== 'https:' || !sharePath.test(endpoint.pathname))
      throw new Error('Bitte einen gültigen HTTPS-Freigabelink verwenden.');
    endpoint.pathname = endpoint.pathname.replace(sharePath, '/public.php/dav/files/$1/');
    url = endpoint.href;
    username = password ? 'anonymous' : '';
  }
  return { url, username, password, label: form.querySelector('#dav-name').value.trim(), folder: [] };
}

export function showLibrary(dialog, { share, usb, direct }, open) {
  const get = selector => dialog.querySelector(selector);
  const home = get('#library-home'), form = get('#dav-connect'), browser = get('#dav-browser');
  const forget = get('#dav-forget'), title = get('h2'), back = get('[data-back]');
  const status = get('[role=status]'), list = browser.querySelector('ul'), sort = get('select');
  const choose = get('#dav-select'), remember = get('#dav-remember');
  const link = get('a'), url = get('#dav-url'), shareLink = get('#dav-share');
  const controller = new AbortController();
  const { signal } = controller;
  let source, picking = false, folder = [], entries = [], slow;

  function screen(next, heading) {
    for (const section of [home, form, browser, forget]) section.hidden = section !== next;
    title.textContent = heading;
    back.hidden = next === home;
    status.textContent = '';
    if (dialog.open) title.focus();
  }

  function setBusy(busy) {
    dialog.setAttribute('aria-busy', String(busy));
    for (const section of [home, form, browser, forget]) section.inert = busy;
    back.disabled = busy;
  }

  async function run(action) {
    if (back.disabled || signal.aborted) return;
    setBusy(true);
    status.textContent = 'Lädt …';
    slow = setTimeout(() => {
      status.textContent = 'Das Lesen dauert länger. Verbindung prüfen.';
    }, 10000);
    try {
      await action();
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof TypeError || error.name === 'TimeoutError') {
        status.textContent = source === mango ? 'Mango-WLAN und lokalen Netzwerkzugriff prüfen. Oder den Ordner direkt öffnen.'
          : 'WebDAV nicht erreichbar. Adresse, Verbindung und Browserfreigabe (CORS) prüfen.';
      } else status.textContent = error.message || 'Mediathek nicht verfügbar.';
    } finally {
      clearTimeout(slow);
      if (!signal.aborted) setBusy(false);
    }
  }

  function library(entry) {
    const { item, title } = row(home.querySelector('ul'), 'library', entry.label, () => run(async () => {
      const saved = entry === mango ? mango : await loadConnection(entry.id);
      signal.throwIfAborted();
      if (!saved) throw new Error('Mediathek wurde entfernt. Bitte neu öffnen.');
      await browse(saved);
    }));
    const hint = document.createElement('small');
    hint.textContent = entry === mango ? 'Mango' : entry.host + (entry.temporary ? ' · Nur in diesem Tab' : '');
    title.append(hint);
    if (entry === mango) return;
    const remove = button('remove', entry.label + ' entfernen', () => {
      screen(forget, 'Mediathek entfernen?');
      forget.querySelector('p').textContent = '„' + entry.label + '“ wird von diesem Gerät entfernt. Die Dateien bleiben auf dem Server.';
      forget.querySelector('button').onclick = () => run(async () => {
        await forgetConnection(entry.id);
        signal.throwIfAborted();
        await menu();
      });
    });
    remove.className = 'icon';
    item.append(remove);
  }

  async function menu() {
    source = null;
    form.reset();
    screen(home, 'Noten öffnen');
    home.querySelector('ul').replaceChildren();
    if (usbSupported) library(mango);
    const saved = await listConnections();
    signal.throwIfAborted();
    status.textContent = '';
    saved.forEach(library);
  }

  function render() {
    list.replaceChildren();
    const rows = entries.filter(entry => !picking || entry.directory);
    if (sort.value === 'date') rows.sort((a, b) => b.directory - a.directory || b.modified - a.modified);
    for (const { name, directory, modified } of rows) {
      const { control } = row(list, directory ? 'folder' : 'pdf', name, () => run(() =>
        directory ? load([...folder, name]) : selectPDF(name)));
      if (sort.value === 'date' && modified) {
        const date = document.createElement('time');
        date.textContent = new Date(modified).toLocaleDateString('de-DE');
        control.append(date);
      }
    }
    list.scrollTop = 0;
    status.textContent = rows.length || picking ? '' : 'Keine PDFs oder Ordner.';
  }

  function showFolder() {
    screen(browser, picking ? 'Startordner wählen' : source.label);
    browser.querySelector('[data-hint]').textContent = picking ? 'Alle Unterordner gehören zur Mediathek.'
      : share ? 'Ausgewählte PDF mit der Probe teilen' : 'PDF auf diesem Gerät öffnen';
    browser.querySelector('strong').textContent = folder.join(' / ') || (source === mango ? 'Noten' : 'Hauptordner');
    choose.hidden = !picking;
    link.hidden = source !== mango;
    link.href = mango.url;
    render();
  }

  async function load(path) {
    const next = await listFolder(source, [...source.folder, ...path], signal);
    signal.throwIfAborted();
    entries = next;
    folder = path;
    showFolder();
  }

  async function browse(saved) {
    source = saved;
    picking = false;
    folder = [];
    entries = [];
    showFolder();
    status.textContent = 'Lädt …';
    await load([]);
  }

  async function selectPDF(name) {
    const path = [...source.folder, ...folder];
    // Only the built-in Mango source may stage directly from the router's USB drive.
    const usbPath = source === mango && direct ? [...path, name].join('/') : null;
    const bytes = usbPath ? null : await readPDF(source, path, name, signal);
    signal.throwIfAborted();
    const opened = await open({ name, type: 'application/pdf', bytes, signal, usbPath });
    if (opened && !signal.aborted) dialog.close();
    else if (!signal.aborted) status.textContent = 'PDF konnte nicht geöffnet werden.';
  }

  function hints() {
    const canShare = sharePath.test(url.value.trim()) && isSecureContext;
    shareLink.parentElement.hidden = !canShare;
    if (!canShare) shareLink.checked = false;
    get('#dav-user').parentElement.hidden = !isSecureContext || shareLink.checked;
    get('#dav-password').parentElement.hidden = !isSecureContext;
    get('#dav-secret-label').textContent = shareLink.checked ? 'Freigabepasswort (optional)' : 'App-Passwort (optional)';
    remember.parentElement.hidden = !canRemember;
    const hint = form.querySelector('[data-hint]');
    if (!canRemember) hint.textContent = 'Speichern ist hier nicht verfügbar.';
    else if (!isSecureContext) hint.textContent = remember.checked
      ? 'Unverschlüsselt in diesem Browser. Nur Adressen ohne Zugangsdaten speichern.'
      : 'Ohne Anmeldung. Die Verbindung gilt bis zum Neuladen.';
    else hint.textContent = remember.checked
      ? 'Verschlüsselt in diesem Browser. Nur auf eigenen Geräten speichern.'
      : 'Die Verbindung gilt bis zum Neuladen.';
  }
  get('#open-device').hidden = !share;
  get('#open-device').onclick = () => {
    dialog.close();
    document.getElementById('file').click();
  };
  get('#add-dav').onclick = () => {
    hints();
    screen(form, 'WebDAV hinzufügen');
    url.focus();
  };
  url.oninput = shareLink.onchange = () => {
    get('#dav-password').value = '';
    hints();
  };
  remember.onchange = hints;
  form.onsubmit = event => {
    event.preventDefault();
    run(async () => {
      source = connection(form);
      picking = true;
      await load([]);
    });
  };
  choose.onclick = () => run(async () => {
    const label = source.label || folder.at(-1) || new URL(source.url).hostname;
    const saved = { ...source, label, folder };
    await saveConnection(saved, remember.checked);
    signal.throwIfAborted();
    form.reset();
    source = saved;
    picking = false;
    folder = [];
    showFolder();
  });
  sort.onchange = render;
  get('[data-refresh]').onclick = () => run(() => load(folder));
  back.onclick = () => {
    if (!browser.hidden && folder.length) run(() => load(folder.slice(0, -1)));
    else if (!browser.hidden && picking) screen(form, 'WebDAV hinzufügen');
    else run(menu);
  };
  get('[data-close]').onclick = () => dialog.close();
  dialog.onclose = () => {
    controller.abort();
    clearTimeout(slow);
    form.reset();
    source = null;
    entries = [];
    folder = [];
    list.replaceChildren();
    home.querySelector('ul').replaceChildren();
  };
  setBusy(false);
  dialog.showModal();
  run(usb ? () => browse(mango) : menu);
}
