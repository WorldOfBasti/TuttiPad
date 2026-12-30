import { canSignIn, listFolder, normalizeRoot, onMango, readPDF } from './webdav.js';
import { canRemember, forgetConnection, listConnections, loadConnection, saveConnection } from './connections.js';
import { available, chooseDropbox, cloudClients, prepareCloud, providers, signIn } from './cloud-auth.js';
import { listCloudFolder, LoginExpired, readCloudPDF } from './cloud.js';
import { maxFileBytes } from './server-errors.js';

// Only saved folders reuse an access token, and only in the leader's current tab.
const sessions = new Map();
export function clearCloudSessions() { sessions.clear(); }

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
    if (!sharePath.test(endpoint.pathname))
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
  const choose = get('#dav-select'), switchAccount = get('#cloud-switch');
  const auth = get('#cloud-connect'), login = get('#cloud-login'), options = get('#cloud-options');
  const cancel = get('#cloud-cancel');
  const sections = [home, form, browser, forget, auth];
  const link = get('a'), url = get('#dav-url'), shareLink = get('#dav-share');
  const controller = new AbortController();
  const { signal } = controller;
  let source, picking = false, folder = [], entries = [], slow;
  let clients, session;

  function screen(next, heading) {
    for (const section of sections) section.hidden = section !== next;
    title.textContent = heading;
    back.hidden = next === home;
    status.textContent = '';
    if (dialog.open) title.focus();
  }

  function setBusy(busy) {
    dialog.setAttribute('aria-busy', String(busy));
    for (const section of sections) section.inert = busy;
    back.disabled = busy;
  }

  async function run(action) {
    if (back.disabled || signal.aborted) return;
    setBusy(true);
    status.textContent = 'Lädt …';
    slow = setTimeout(() => {
      status.textContent = !cancel.hidden ? 'Bitte das neue Fenster prüfen.' : 'Das Lesen dauert länger. Verbindung prüfen.';
    }, 10000);
    try {
      await action();
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof LoginExpired) {
        sessions.delete(source.id);
        session = null;
        screen(auth, providers[source.provider]);
        status.textContent = error.message;
      } else if (error instanceof TypeError || error.name === 'TimeoutError') {
        status.textContent = source?.provider ? 'Cloud nicht erreichbar. Internet prüfen oder vom Gerät auswählen.'
          : source === mango ? 'Mango-WLAN und lokalen Netzwerkzugriff prüfen. Oder den Ordner direkt öffnen.'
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
      if (saved.provider) await connectCloud(saved);
      else await browse(saved);
    }));
    const hint = document.createElement('small');
    hint.textContent = entry === mango ? 'Mango' : (providers[entry.provider] || entry.host) + (entry.temporary ? ' · Nur in diesem Tab' : '');
    title.append(hint);
    if (entry === mango) return;
    const remove = button('remove', entry.label + ' entfernen', () => {
      screen(forget, 'Mediathek entfernen?');
      forget.querySelector('p').textContent = '„' + entry.label + '“ wird von diesem Gerät entfernt. Die Dateien bleiben auf dem Server.';
      forget.querySelector('button').onclick = () => run(async () => {
        await forgetConnection(entry.id);
        sessions.delete(entry.id);
        signal.throwIfAborted();
        await menu();
      });
    });
    remove.className = 'icon';
    item.append(remove);
  }

  async function menu() {
    source = null;
    session = null;
    entries = [];
    folder = [];
    list.replaceChildren();
    form.reset();
    screen(home, 'Noten öffnen');
    home.querySelector('ul').replaceChildren();
    if (usbSupported) library(mango);
    const [saved, config] = await Promise.all([listConnections(), clients ?? (share ? cloudClients(signal) : {})]);
    signal.throwIfAborted();
    clients = config;
    for (const button of options.querySelectorAll('button')) {
      const { provider } = button.dataset;
      button.hidden = !clients[provider];
      button.onclick = () => run(() => connectCloud({ provider, label: providers[provider] }));
    }
    options.hidden = !options.querySelector('button:not([hidden])');
    get('#device-hint').textContent = !share || !navigator.onLine ? 'Offline eine gespeicherte PDF öffnen.'
      : !isSecureContext ? 'Cloud-Anmeldung nur mit HTTPS. PDF vorher herunterladen.'
      : options.hidden ? 'Auch für Google Drive, Dropbox, OneDrive, iCloud Drive und Box.' : 'Auch für iCloud Drive und Box.';
    status.textContent = '';
    saved.forEach(library);
  }

  async function connectCloud(saved) {
    source = saved;
    const { provider, id } = saved;
    const dropbox = provider === 'dropbox';
    if (!share || !available() || !clients[provider]) throw new Error('Cloud nicht verfügbar. Bitte vom Gerät auswählen.');
    auth.querySelector('p').textContent = dropbox ? 'Nur die gewählte PDF wird mit der Probe geteilt.'
      : 'Lesezugriff auf alle Dateien. Nur die gewählte PDF wird mit der Probe geteilt.';
    login.textContent = dropbox ? 'PDF auswählen' : 'Anmelden';
    login.hidden = false;
    session = sessions.get(id);
    if (session?.expires > Date.now()) return browse(saved);
    sessions.delete(id);
    screen(auth, providers[provider]);
    status.textContent = 'Lädt …';
    login.hidden = true;
    await prepareCloud(provider, clients[provider], signal);
    signal.throwIfAborted();
    login.hidden = false;
    status.textContent = '';
  }

  switchAccount.onclick = () => run(() => {
    sessions.delete(source.id);
    return connectCloud(source);
  });

  login.onclick = () => run(async () => {
    const { provider, id } = source;
    if (!available()) throw new Error('Offline. Bitte vom Gerät auswählen.');
    const attempt = new AbortController();
    const pending = AbortSignal.any([signal, attempt.signal]);
    cancel.hidden = false;
    cancel.onclick = () => attempt.abort();
    status.textContent = 'Bitte im neuen Fenster fortfahren.';
    let file;
    try {
      if (provider === 'dropbox') file = await chooseDropbox(pending);
      else session = await signIn(provider, clients[provider], pending);
    } catch (error) {
      if (attempt.signal.aborted) throw new Error('Abgebrochen.');
      throw error;
    } finally {
      cancel.hidden = true;
      cancel.onclick = null;
    }
    status.textContent = 'Lädt …';
    if (provider === 'dropbox') return selectPDF(file);
    await browse(source);
    if (id) sessions.set(id, session);
  });

  function render() {
    list.replaceChildren();
    const rows = entries.filter(entry => !picking || entry.directory);
    if (sort.value === 'date') rows.sort((a, b) => b.directory - a.directory || b.modified - a.modified);
    for (const entry of rows) {
      const { name, directory, modified } = entry;
      const { control } = row(list, directory ? 'folder' : 'pdf', name, () => run(() =>
        directory ? load([...folder, source.provider ? entry : name]) : selectPDF(entry)));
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
    browser.querySelector('strong').textContent = folder.map(part => part.name ?? part).join(' / ') ||
      (source === mango ? 'Noten' : source.root ? 'Startordner' : 'Hauptordner');
    choose.hidden = !picking && !(source.provider && !source.root && folder.length);
    choose.classList.toggle('primary', picking);
    choose.textContent = picking ? 'Mediathek hinzufügen' : 'Ordner als Mediathek speichern';
    switchAccount.hidden = !source.root || folder.length > 0 || entries.length > 0;
    link.hidden = source !== mango;
    link.href = mango.url;
    render();
  }

  async function load(path) {
    const next = source.provider
      ? await listCloudFolder(source.provider, session, path.at(-1)?.id ?? source.root, signal)
      : await listFolder(source, [...source.folder, ...path], signal);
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

  async function selectPDF(file) {
    if (source.provider) return openPDF(file.name, await readCloudPDF(source.provider, session, file, signal));
    const { name } = file;
    const path = [...source.folder, ...folder];
    // Only the built-in Mango source may stage directly from the router's USB drive.
    const usbPath = source === mango && direct ? [...path, name].join('/') : null;
    const bytes = usbPath ? null : await readPDF(source, path, name, signal);
    return openPDF(name, bytes, usbPath);
  }

  async function openPDF(name, bytes, usbPath = null) {
    signal.throwIfAborted();
    const opened = await open({ name, type: 'application/pdf', bytes, signal, usbPath });
    if (opened && !signal.aborted) dialog.close();
    else if (!signal.aborted) status.textContent = 'PDF konnte nicht geöffnet werden.';
  }

  function hints() {
    const signIn = canSignIn();
    const address = url.value.trim();
    const canShare = signIn && /^https:/i.test(address) && sharePath.test(address);
    shareLink.parentElement.hidden = !canShare;
    if (!canShare) shareLink.checked = false;
    get('#dav-user').parentElement.hidden = !signIn || shareLink.checked;
    get('#dav-password').parentElement.hidden = !signIn;
    get('#dav-secret-label').textContent = shareLink.checked ? 'Freigabepasswort (optional)' : 'App-Passwort (optional)';
    form.querySelector('[data-hint]').textContent = !canRemember ? 'Die Verbindung gilt bis zum Neuladen.'
      : isSecureContext ? 'Beim Hinzufügen speichert dieser Browser die Verbindung verschlüsselt.'
      : 'Nur im vertrauten WLAN nutzen. Beim Hinzufügen speichert dieser Browser die Zugangsdaten unverschlüsselt.';
  }
  get('#open-device').onclick = get('#cloud-device').onclick = () => {
    if (!share) {
      const picker = document.createElement('input');
      picker.type = 'file';
      picker.accept = 'application/pdf';
      picker.onchange = () => run(async () => {
        const file = picker.files[0];
        if (!file || !/\.pdf$/i.test(file.name)) throw new Error('Bitte eine PDF auswählen.');
        if (!file.size || file.size > maxFileBytes) throw new Error('Maximal 10 MiB pro PDF.');
        await openPDF(file.name, await file.arrayBuffer());
      });
      picker.click();
      return;
    }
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
  form.onsubmit = event => {
    event.preventDefault();
    run(async () => {
      source = connection(form);
      picking = true;
      await load([]);
    });
  };
  choose.onclick = () => run(async () => {
    const saved = source.provider
      ? { provider: source.provider, label: folder.at(-1).name, root: folder.at(-1).id }
      : { ...source, label: source.label || folder.at(-1) || new URL(source.url).hostname, folder };
    const id = await saveConnection(saved);
    signal.throwIfAborted();
    if (id && source.provider) {
      saved.id = id;
      sessions.set(id, session);
    }
    form.reset();
    source = saved;
    picking = false;
    folder = [];
    showFolder();
    if (!id) status.textContent = 'Speichern nicht möglich. Die Verbindung gilt bis zum Neuladen.';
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
    session = null;
    entries = [];
    folder = [];
    list.replaceChildren();
    home.querySelector('ul').replaceChildren();
  };
  setBusy(false);
  dialog.showModal();
  run(usb ? () => browse(mango) : menu);
}
