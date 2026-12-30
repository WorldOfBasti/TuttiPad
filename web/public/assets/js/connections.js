import { editLibraries, readLibraries } from './storage.js';
import { normalizeRoot } from './webdav.js';

export const canRemember = isSecureContext && Boolean(crypto.subtle);
const temporary = new Map();
const encode = value => new TextEncoder().encode(JSON.stringify(value));

// Keep the menu readable without opening credentials. Bind each encrypted
// configuration to that menu entry, including its displayed host.
function parameters({ id, label, host, iv }) {
  return { name: 'AES-GCM', iv, additionalData: encode([id, label, host]) };
}

export async function listConnections() {
  // Temporary sources still work when the browser blocks storage.
  const saved = canRemember ? await readLibraries().catch(() => []) : [];
  return [
    ...saved.map(({ id, label, host }) => ({ id, label, host })),
    ...Array.from(temporary.values(), ({ id, label, host }) => ({ id, label, host, temporary: true })),
  ];
}

export async function saveConnection({ label, url, username = '', password = '', folder = [] }, remember) {
  const endpoint = new URL(normalizeRoot(url));
  if ((username || password) && (!isSecureContext || endpoint.protocol !== 'https:'))
    throw new Error('Zugangsdaten erfordern HTTPS.');
  const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
  const entry = { id, label, host: endpoint.host };
  // The URL path itself can contain a share token.
  const source = { url: endpoint.href, username, password, folder: [...folder] };
  if (!remember) {
    temporary.set(id, { ...entry, source });
    return id;
  }
  if (!canRemember) throw new Error('Zum Merken der Mediathek ist HTTPS erforderlich.');
  try {
    // Same-origin app code can still use this key. Only opt in on a trusted device.
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(parameters({ ...entry, iv }), key, encode(source));
    await editLibraries(entries => [...entries, { ...entry, iv, key, data }]);
  } catch {
    throw new Error('Speichern fehlgeschlagen. „Auf diesem Gerät merken“ ausschalten und erneut versuchen.');
  }
  return id;
}

export async function loadConnection(id) {
  const tab = temporary.get(id);
  if (tab) return { id, label: tab.label, ...structuredClone(tab.source) };
  if (!canRemember) return null;
  const entry = (await readLibraries()).find(item => item.id === id);
  if (!entry) return null;
  try {
    const bytes = await crypto.subtle.decrypt(parameters(entry), entry.key, entry.data);
    return { id, label: entry.label, ...JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    throw new Error('Zugangsdaten nicht lesbar. Mediathek entfernen und neu verbinden.');
  }
}

export async function forgetConnection(id) {
  if (temporary.delete(id) || !canRemember) return;
  await editLibraries(entries => entries.filter(item => item.id !== id));
}
