// The installed app receives an OS share as a navigation POST. Keep it private to
// this browser until the conductor explicitly shares it with the rehearsal.
const params = new URL(location.href).searchParams;
export const shareKey = params.get('share') ?? params.get('teilen');
// Pending imports from the previous service worker still use its inbox and URL.
const inboxName = params.has('share') ? 'tuttipad-inbox' : 'probe-geteilte-dateien';
const urlFor = key => new URL('/share-inbox/' + key, location.origin).href;

export async function incomingFiles(key) {
  if (!/^\d{13}-[a-f\d-]{36}$/.test(key)) return [];
  const response = await (await caches.open(inboxName)).match(urlFor(key));
  return response ? (await response.formData()).getAll('file') : [];
}

export async function forgetFiles(key) {
  await (await caches.open(inboxName)).delete(urlFor(key));
}
