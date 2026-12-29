const CACHE = 'tuttipad-shell-v17';
self.addEventListener('install', (event) =>
  event.waitUntil(
    (async () => {
      const assets = await (await fetch('/precache.json')).json();
      await (await caches.open(CACHE)).addAll(['/', '/precache.json', ...assets]);
      await self.skipWaiting();
    })(),
  ),
);
self.addEventListener('activate', (event) =>
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if ((key.startsWith('dokumentsync-v') || key.startsWith('tuttipad-shell-v')) && key !== CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  ),
);
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method === 'POST' && url.origin === self.location.origin && ['/share', '/teilen'].includes(url.pathname)) {
    event.respondWith(receiveFiles(event.request));
    return;
  }
  if (
    event.request.method !== 'GET' ||
    url.origin !== self.location.origin ||
    url.pathname.startsWith('/api/')
  )
    return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const request =
        event.request.mode === 'navigate' && ['/', '/index.html'].includes(url.pathname)
          ? '/'
          : event.request;
      return (await cache.match(request)) || fetch(event.request);
    })(),
  );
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
