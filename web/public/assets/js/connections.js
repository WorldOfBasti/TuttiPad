import { editLibraries, readLibraries } from './storage.js';
import { normalizeRoot } from './webdav.js';

export const onMango = location.origin === 'http://192.168.8.1:4173';
const plain = onMango && !isSecureContext;
export const canRemember = plain || (isSecureContext && Boolean(crypto.subtle));
const temporary = new Map();
const encode = value => new TextEncoder().encode(JSON.stringify(value));

// Only the Mango's HTTP page may store an anonymous address without encryption.
function anonymous({ label, url, folder, username, password }) {
  const root = normalizeRoot(url);
  if (username || password || /\/(?:s\/[^/]+\/$|public\.php\/(?:dav|webdav)\/)/i.test(decodeURIComponent(root)))
    throw new Error('Zugangsdaten und Freigabelinks nur über HTTPS speichern.');
  return { label, url: root, folder };
}

async function encrypt(id, source) {
  // Same-origin app code can still use this key. Only opt in on a trusted device.
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encode(id) }, key, encode(source));
  return { id, iv, key, data };
}

async function unpack(entry) {
  if (plain) return anonymous(entry);
  const { id, label, host, iv, key, data } = entry;
  // Older records bound the visible label and host to the encrypted fields.
  const legacy = label !== undefined;
  const additionalData = encode(legacy ? [id, label, host] : id);
  const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, data);
  const source = JSON.parse(new TextDecoder().decode(bytes));
  if (legacy) {
    source.label = label;
    try {
      const updated = await encrypt(id, source);
      await editLibraries(rows => rows.map(row => row.id === id ? updated : row));
    } catch { /* Keep the old entry usable if the browser blocks writes. */ }
  }
  return source;
}

function summary(id, { label, url }) {
  return { id, label, host: new URL(url).host };
}

export async function listConnections() {
  // One unreadable record must not block other libraries or prevent removal.
  const saved = canRemember ? await readLibraries().catch(() => []) : [];
  const items = await Promise.all(saved.map(async entry => {
    try { return summary(entry.id, await unpack(entry)); }
    catch { return { id: entry.id, label: 'Mediathek nicht lesbar', host: 'Bitte neu verbinden' }; }
  }));
  for (const [id, source] of temporary) items.push({ ...summary(id, source), temporary: true });
  return items;
}

export async function saveConnection({ label, url, username = '', password = '', folder = [] }, remember) {
  const root = normalizeRoot(url);
  if ((username || password) && (!isSecureContext || new URL(root).protocol !== 'https:'))
    throw new Error('Zugangsdaten erfordern HTTPS.');
  const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
  const source = { label, url: root, username, password, folder: [...folder] };
  if (!remember) {
    temporary.set(id, source);
    return id;
  }
  if (!canRemember) throw new Error('Zum Merken der Mediathek ist HTTPS erforderlich.');
  const local = plain && anonymous(source);
  try {
    const entry = local ? { id, ...local } : await encrypt(id, source);
    await editLibraries(entries => [...entries, entry]);
  } catch {
    throw new Error('Speichern fehlgeschlagen. „Auf diesem Gerät merken“ ausschalten und erneut versuchen.');
  }
  return id;
}

export async function loadConnection(id) {
  const tab = temporary.get(id);
  if (tab) return { id, ...structuredClone(tab) };
  if (!canRemember) return null;
  const entry = (await readLibraries()).find(item => item.id === id);
  if (!entry) return null;
  try {
    return { id, ...await unpack(entry) };
  } catch {
    throw new Error('Mediathek nicht lesbar. Bitte entfernen und neu verbinden.');
  }
}

export async function forgetConnection(id) {
  if (temporary.delete(id) || !canRemember) return;
  await editLibraries(entries => entries.filter(item => item.id !== id));
}
