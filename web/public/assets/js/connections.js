import { editLibraries, readLibraries } from './storage.js';
import { normalizeRoot, onMango } from './webdav.js';

const plain = onMango && !isSecureContext;
export const canRemember = plain || (isSecureContext && Boolean(crypto.subtle));
const temporary = new Map();
const encode = value => new TextEncoder().encode(JSON.stringify(value));

function configuration({ label, url, folder = [], username = '', password = '', provider, root }) {
  if (provider) {
    if (plain || !['google', 'onedrive'].includes(provider) || !root) throw new Error('Ungültige Mediathek.');
    // Whitelist the bookmark fields. Access tokens and directory listings never belong here.
    return { label, provider, root };
  }
  const source = { label, url: normalizeRoot(url, { username, password }), folder: [...folder] };
  if (username || password) Object.assign(source, { username, password });
  return source;
}

async function encrypt(id, source) {
  // Same-origin app code can still use this key.
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encode(id) }, key, encode(source));
  return { id, iv, key, data };
}

async function unpack(entry) {
  if (plain) return configuration(entry);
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

function summary(id, { label, url, provider }) {
  if (provider) return { id, label, provider };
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

export async function saveConnection(value) {
  const source = configuration(value);
  const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
  if (canRemember) {
    try {
      const entry = plain ? { id, ...source } : await encrypt(id, source);
      await editLibraries(entries => [...entries, entry]);
      return id;
    } catch { /* Keep it in memory only. Never fall back to plaintext on HTTPS. */ }
  }
  temporary.set(id, source);
  return null;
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
