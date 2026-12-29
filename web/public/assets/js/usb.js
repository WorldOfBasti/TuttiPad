import { maxFileBytes } from './viewer.js';

const root = new URL('http://192.168.8.1:18473/Noten/');
export const usbSupported = ['http://192.168.8.1:4173', 'https://tuttipad.de'].includes(location.origin);

function path(parts) {
  return root + parts.map(encodeURIComponent).join('/') + (parts.length ? '/' : '');
}

// Never follow a server-supplied URL. Only use direct child names from Depth 1.
function children(xml, folder) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.documentElement.localName !== 'multistatus' || doc.documentElement.namespaceURI !== 'DAV:')
    throw new Error('Ungültige Ordnerliste.');
  const entries = [];
  for (const row of doc.getElementsByTagNameNS('DAV:', 'response')) {
    const href = row.getElementsByTagNameNS('DAV:', 'href')[0]?.textContent;
    if (!href) continue;
    let url, parts;
    try {
      url = new URL(href, root);
      if (url.origin !== root.origin || url.search || url.hash) continue;
      parts = url.pathname.replace(/\/$/, '').split('/').slice(1).map(decodeURIComponent);
    } catch { continue; }
    const directory = url.pathname.endsWith('/');
    const name = parts.pop();
    if (parts[0] !== 'Noten' || parts.length !== folder.length + 1 ||
        folder.some((part, i) => parts[i + 1] !== part) || !name || name.startsWith('.') ||
        /[/\\\x00-\x1f]/.test(name) || (!directory && !/\.pdf$/i.test(name))) continue;
    entries.push({ name, directory });
  }
  return entries.sort((a, b) => b.directory - a.directory || a.name.localeCompare(b.name, 'de', { numeric: true }));
}

async function request(url, listing, signal) {
  const response = await fetch(url, {
    ...(listing ? { method: 'PROPFIND', headers: { Depth: '1' } } : {}),
    targetAddressSpace: 'local', credentials: 'omit', cache: 'no-store', redirect: 'error',
    // A cold FAT32 directory on the Mango took over a minute. Closing cancels immediately.
    referrerPolicy: 'no-referrer', signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
  });
  if (response.status === 404) throw new Error('Stick, Ordner oder Datei fehlt. Bitte neu laden.');
  if (response.status !== (listing ? 207 : 200)) throw new Error('Die Noten sind nicht verfügbar.');
  return response;
}

export async function pdfBytes(response) {
  const size = Number(response.headers.get('Content-Length'));
  if (!Number.isSafeInteger(size) || size <= 0 || size > maxFileBytes) {
    await response.body?.cancel();
    throw new Error('Maximal 10 MiB pro PDF.');
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== size) throw new Error('PDF unvollständig. Bitte neu laden.');
  return bytes;
}

export function showUSB(dialog, { share, direct }, open) {
  const list = dialog.querySelector('ul');
  const status = dialog.querySelector('[role=status]');
  const back = dialog.querySelector('[data-back]');
  const refresh = dialog.querySelector('[data-refresh]');
  const folder = [];
  const controller = new AbortController();
  const { signal } = controller;
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  dialog.querySelector('a').href = root;
  dialog.querySelector('[data-hint]').textContent = share ? 'Ausgewählte PDF mit der Probe teilen' : 'PDF auf diesem Gerät öffnen';
  dialog.addEventListener('close', () => controller.abort(), { once: true });
  dialog.showModal();

  async function load(file) {
    list.replaceChildren();
    refresh.disabled = back.disabled = true;
    dialog.querySelector('strong').textContent = ['Noten', ...folder].join(' / ');
    status.textContent = 'Lädt …';
    const slow = setTimeout(() => {
      if (!signal.aborted) status.textContent = 'Das Lesen dauert länger. WLAN und USB-Stick prüfen.';
    }, 10000);
    try {
      if (file) {
        const bytes = direct ? null : await pdfBytes(await request(path(folder) + encodeURIComponent(file), false, signal));
        if (signal.aborted) return;
        const opened = await open({ name: file, type: 'application/pdf', bytes, signal,
          path: direct ? [...folder, file].join('/') : null });
        if (signal.aborted) return;
        if (opened) dialog.close();
        else status.textContent = 'PDF konnte nicht geöffnet werden.';
        return;
      }
      const response = await request(path(folder), true, signal);
      const entries = children(await response.text(), folder);
      if (signal.aborted) return;
      status.textContent = entries.length ? '' : 'Keine PDFs oder Ordner.';
      for (const { name, directory } of entries) {
        const row = document.createElement('li');
        const button = document.createElement('button');
        button.textContent = directory ? name + ' /' : name;
        button.onclick = () => {
          if (directory) folder.push(name);
          load(directory ? null : name);
        };
        row.append(button);
        list.append(row);
      }
    } catch (error) {
      if (!signal.aborted) status.textContent = error instanceof TypeError || error.name === 'TimeoutError'
        ? 'Mango-WLAN und lokalen Netzwerkzugriff prüfen. Oder den Ordner direkt öffnen.' : error.message;
    } finally {
      clearTimeout(slow);
      if (!signal.aborted) {
        back.disabled = !folder.length;
        refresh.disabled = false;
      }
    }
  }
  refresh.onclick = () => load();
  back.onclick = () => { folder.pop(); load(); };
  load();
}
