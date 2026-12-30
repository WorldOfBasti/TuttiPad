import { maxFileBytes } from './server-errors.js';

// Only our local Mango UI may sign in from an HTTP page. The WebDAV
// destination itself still needs HTTPS, including for Nextcloud share tokens.
export const onMango = globalThis.location?.origin === 'http://192.168.8.1:4173';
export const canSignIn = () => globalThis.isSecureContext || onMango;

function addressSpace(host) {
  // URL has already normalized literal IP addresses.
  const ipv4 = /^\d+\.\d+\.\d+\.\d+$/.test(host);
  if (host === 'localhost' || host === '[::1]' || (ipv4 && host.startsWith('127.'))) return 'loopback';
  if (host.endsWith('.local') || /^\[(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/i.test(host) ||
      (ipv4 && /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\./.test(host))) return 'local';
}

function validPart(name) {
  return typeof name === 'string' && name && !/^(?:\.|%2e){1,2}$/i.test(name) &&
    !/[/\\\x00-\x1f\x7f]|%(?:2f|5c)/i.test(name);
}

// Check the original segments before URL resolves dot segments or converts backslashes.
function parseURL(value, base) {
  if (!value || /[?#\\\x00-\x1f\x7f]/.test(value)) return;
  const absolute = /^https?:\/\/[^/@\s]+(?=\/|$)/i;
  if ((!base || /^[\w+.-]+:/.test(value)) && !absolute.test(value)) return;
  try {
    const path = value.replace(absolute, '');
    if (path.includes('//') || path.split('/').some(part => part && !validPart(decodeURIComponent(part)))) return;
    return new URL(value, base);
  } catch { /* Invalid URL or UTF-8 escape. */ }
}

export function normalizeRoot(value, { username, password } = {}) {
  const url = parseURL(value.trim());
  if (!url) throw new Error('WebDAV-Ordner als vollständige URL ohne Zugangsdaten, Suchparameter oder Fragment eingeben.');
  const share = /\/(?:s\/[^/]+\/?$|public\.php\/(?:dav|webdav)(?:\/|$))/i.test(decodeURIComponent(url.pathname));
  if (username || password || share) {
    if (!canSignIn()) throw new Error('TuttiPad über HTTPS oder auf dem Mango öffnen.');
    if (url.protocol !== 'https:') throw new Error('Für die Anmeldung eine HTTPS-WebDAV-Adresse verwenden.');
  }
  if (url.protocol !== 'https:' && !addressSpace(url.hostname)) throw new Error('Für externe Server ist HTTPS erforderlich.');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

function resource(source, folder, name) {
  const url = new URL(normalizeRoot(source.url, source));
  const parts = name === undefined ? folder : [...folder, name];
  if (parts.some(part => !validPart(part) || part.startsWith('.'))) throw new Error('Ungültiger Dateipfad.');
  url.pathname += parts.map(encodeURIComponent).join('/');
  if (name === undefined && folder.length) url.pathname += '/';
  return url;
}

function basic(username, password) {
  if (!username || /[:\x00-\x1f\x7f]/.test(username)) throw new Error('WebDAV-Benutzernamen prüfen.');
  const bytes = new TextEncoder().encode(username + ':' + password);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return 'Basic ' + btoa(binary);
}

async function request(source, url, listing, signal) {
  const headers = {};
  if (source.username || source.password) headers.Authorization = basic(source.username, source.password || '');
  if (listing) {
    headers.Depth = '1';
    // Nextcloud requires this header for PROPFIND on public shares.
    if (url.pathname.includes('/public.php/dav/files/')) headers['X-Requested-With'] = 'XMLHttpRequest';
  }
  // Cold FAT32 folders on the Mango can take over a minute to open.
  const timeout = AbortSignal.timeout(180000);
  const response = await fetch(url, {
    method: listing ? 'PROPFIND' : 'GET', headers, credentials: 'omit', redirect: 'error',
    referrerPolicy: 'no-referrer', cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    ...(url.protocol === 'http:' ? { targetAddressSpace: addressSpace(url.hostname) } : {}),
  });
  if (response.status === (listing ? 207 : 200)) return response;
  await response.body?.cancel();
  const message = {
    401: url.pathname.includes('/public.php/dav/files/') ? 'Freigabelink und Freigabepasswort prüfen.'
      : 'Anmeldung fehlgeschlagen. Benutzername und App-Passwort prüfen.',
    403: 'Keine Leseberechtigung für diesen Ordner oder diese Datei.',
    404: 'Ordner oder Datei nicht gefunden.',
    405: 'WebDAV ist hier nicht verfügbar. Ordner-URL prüfen.',
  }[response.status];
  throw Object.assign(new Error(message || 'Die WebDAV-Anfrage ist fehlgeschlagen.'), { status: response.status });
}

// Bound the decoded bytes even for compressed or chunked transfers without a known size.
export async function readBytes(response, limit, tooLarge) {
  const length = response.headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    await response.body?.cancel();
    throw new Error(tooLarge);
  }
  if (!response.body) throw new Error('Leere Antwort vom Server.');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error(tooLarge);
    }
    chunks.push(value);
  }
  // CORS can hide Content-Encoding, so wire size and decoded size may differ.
  if (!size || (length !== null && response.type !== 'cors' && !response.headers.get('Content-Encoding') &&
      size !== Number(length))) throw new Error('Unvollständige Antwort. Bitte neu laden.');
  return new Blob(chunks).arrayBuffer();
}

export function pdfBytes(response) {
  return readBytes(response, maxFileBytes, 'Maximal 10 MiB pro PDF.');
}

export async function readPDF(source, folder, name, signal) {
  if (!/\.pdf$/i.test(name)) throw new Error('Bitte eine PDF auswählen.');
  return readPDFResponse(await request(source, resource(source, folder, name), false, signal));
}

export async function readPDFResponse(response) {
  const bytes = await pdfBytes(response);
  // Avoid staging a login page returned with HTTP 200. PDF.js still checks every page.
  if (!new TextDecoder().decode(bytes.slice(0, 1024)).trimStart().startsWith('%PDF-'))
    throw new Error('Der Server hat keine PDF geliefert. Anmeldung und Adresse prüfen.');
  return bytes;
}

const dav = (parent, tag) => [...parent.children].filter(node => node.namespaceURI === 'DAV:' && node.localName === tag);
const success = node => {
  const status = dav(node, 'status')[0];
  return !status || /^HTTP\/\S+ 2\d\d\b/.test(status.textContent.trim());
};
const parts = url => url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

function children(xml, folder) {
  if (/<!DOCTYPE/i.test(xml)) throw new Error('Ungültige WebDAV-Ordnerliste.');
  const root = new DOMParser().parseFromString(xml, 'application/xml').documentElement;
  if (root.localName !== 'multistatus' || root.namespaceURI !== 'DAV:') throw new Error('Ungültige WebDAV-Ordnerliste.');
  const parent = parts(folder);
  const entries = new Map();
  for (const row of dav(root, 'response')) {
    // Never follow a server-supplied URL. Only use direct child names from Depth 1.
    const url = parseURL(dav(row, 'href')[0]?.textContent.trim(), folder);
    if (!url || url.origin !== folder.origin || !success(row)) continue;
    const path = parts(url);
    const name = path.pop();
    if (!name || name.startsWith('.') || entries.has(name) ||
        path.length !== parent.length || parent.some((part, i) => part !== path[i])) continue;
    const stats = dav(row, 'propstat');
    const ok = stats.filter(success);
    if (stats.length && !ok.length) continue;
    const props = ok.flatMap(stat => dav(stat, 'prop'));
    const directory = url.pathname.endsWith('/') ||
      props.some(prop => dav(prop, 'resourcetype').some(type => dav(type, 'collection').length));
    if (!directory && !/\.pdf$/i.test(name)) continue;
    const date = props.flatMap(prop => dav(prop, 'getlastmodified'))[0]?.textContent;
    entries.set(name, { name, directory, modified: Date.parse(date) || 0 });
  }
  return [...entries.values()].sort(byName);
}

export const byName = (a, b) => b.directory - a.directory || a.name.localeCompare(b.name, 'de', { numeric: true });

export async function listFolder(source, folder, signal) {
  const url = resource(source, folder);
  const response = await request(source, url, true, signal);
  const bytes = await readBytes(response, 4 * 1024 * 1024, 'Zu viele Einträge. Bitte einen Unterordner angeben.');
  return children(new TextDecoder().decode(bytes), url);
}
