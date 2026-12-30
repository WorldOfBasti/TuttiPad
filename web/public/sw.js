const CACHE = 'tuttipad-shell-v27';

async function install() {
  const assets = await (await fetch('/precache.json')).json();
  const cache = await caches.open(CACHE);
  await cache.addAll(['/', '/precache.json', ...assets]);
  await self.skipWaiting();
}

async function activate() {
  for (const key of await caches.keys()) {
    if ((key.startsWith('dokumentsync-v') || key.startsWith('tuttipad-shell-v')) && key !== CACHE) await caches.delete(key);
  }
  await self.clients.claim();
}

async function asset(request, path) {
  const cache = await caches.open(CACHE);
  const key = request.mode === 'navigate' && ['/', '/index.html'].includes(path) ? '/' : request;
  return (await cache.match(key)) || fetch(request);
}

self.addEventListener('install', event => event.waitUntil(install()));
self.addEventListener('activate', event => event.waitUntil(activate()));
self.addEventListener('fetch', event => {
  const { request } = event;
  const { origin, pathname } = new URL(request.url);
  if (origin !== self.location.origin || pathname.startsWith('/api/')) return;
  if (request.method === 'GET') event.respondWith(asset(request, pathname));
  else if (request.method === 'POST' && ['/share', '/teilen'].includes(pathname)) event.respondWith(receiveFiles(request));
});

async function receiveFiles(request) {
  const destination = new URL('/', location.origin);
  try {
    const form = await request.formData();
    const files = form.getAll('file');
    if (!files.length || files.length > 32 ||
        files.some(file => !(file instanceof File) || !file.size || file.size > 10 * 1024 * 1024 ||
          !['application/pdf', 'image/png', 'image/jpeg'].includes(file.type)) ||
        files.reduce((size, file) => size + file.size, 0) > 50 * 1024 * 1024) {
      throw new Error('Invalid files.');
    }
    const inbox = await caches.open('tuttipad-inbox');
    // Expire abandoned shares on the next import. Each target window has its own key.
    const now = Date.now();
    const inboxes = [inbox];
    if (await caches.has('probe-geteilte-dateien')) inboxes.push(await caches.open('probe-geteilte-dateien'));
    for (const cache of inboxes) {
      for (const entry of await cache.keys()) {
        const created = Number(new URL(entry.url).pathname.split('/').at(-1).split('-')[0]);
        if (created < now - 86400000) await cache.delete(entry);
      }
    }
    const key = now + '-' + crypto.randomUUID();
    const payload = new FormData();
    for (const file of files) payload.append('file', file);
    await inbox.put(new URL('/share-inbox/' + key, self.location.origin).href, new Response(payload));
    destination.searchParams.set('share', key);
  } catch {
    destination.searchParams.set('share', 'error');
  }
  return Response.redirect(destination.href, 303);
}
