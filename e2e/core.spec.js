import { test, expect, chromium, firefox, webkit } from '@playwright/test';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lanHost, startServer } from './helpers/backend.js';
import {
  openPeer, giveUpLead, takeLead, documentProxy, showRehearsalMenu,
  ready,
  upload,
  shown,
  png,
  evidence,
  evidenceDir,
  fixture,
  sha,
} from './helpers/browser.js';
let server;
test.beforeEach(async () => {
  server = await startServer({ port: 0 });
});
test.afterEach(async () => {
  if (server) await server.close();
  server = null;
});

async function close(peers) {
  for (const peer of peers) await peer.context.close();
}
function clean(peers) {
  expect(peers.flatMap((p) => p.errors)).toEqual([]);
  expect(peers.flatMap((p) => p.external)).toEqual([]);
}

test('automatic join, complete PDF and file replacement from either browser', async ({ browser }) => {
  const a = await openPeer(browser, server.url),
    b = await openPeer(browser, server.url);
  try {
    await expect(a.page.locator('#connection')).toHaveText('2 verbunden');
    await expect(a.page.getByRole('button', { name: 'Noten öffnen' })).toBeHidden();
    const id = await upload(a.page);
    expect(await shown(a.page, id)).toEqual(await shown(b.page, id));
    const bytes = await (await b.page.request.get(`${server.url}/api/document?id=${id}`)).body();
    expect(sha(bytes)).toBe(sha(await readFile(fixture)));
    await giveUpLead(a.page);
    const imageId = await upload(b.page, await png(b.page), 'image.png', 'image/png');
    expect(await shown(a.page, imageId, 1)).toEqual(await shown(b.page, imageId, 1));
    clean([a, b]);
    await evidence('automatic-sync', [a, b]);
  } finally {
    await close([a, b]);
  }
});

test('a silent stream cannot strand a player on the old page or piece', async ({ browser }) => {
  const a = await openPeer(browser, server.url);
  const b = await openPeer(browser, server.url, { viewport: { width: 390, height: 844 } });
  try {
    // Drop messages without delivering an error or closing the connection.
    await b.page.addInitScript(() => {
      window.EventSource = class extends EventSource {
        constructor(...args) {
          super(...args);
          window.stream = this;
          for (const type of ['message', 'pulse']) this.addEventListener(type, event => {
            if (this.silent) event.stopImmediatePropagation();
          });
        }
      };
    });
    await b.page.reload();
    await ready(b.page);
    const first = await upload(a.page);
    await shown(b.page, first);
    await showRehearsalMenu(a.page);
    await a.page.locator('#mode').selectOption('part');
    await expect(b.page.locator('#mode')).toHaveValue('part');
    const silence = () => b.page.evaluate(() => { window.stream.silent = true; });
    await silence();
    await a.page.locator('#next').click();
    await a.page.locator('#next').click();
    await expect(b.page.locator('canvas[data-page="3"]')).toBeInViewport({ timeout: 4000 });
    await expect(b.page.locator('#page')).toHaveValue('3');
    await silence();
    const id = await upload(a.page, await readFile(new URL('./fixtures/scan.pdf', import.meta.url)), 'Next.pdf');
    await shown(b.page, id);
    await expect(b.page.locator('#document-name')).toHaveText('Next.pdf');
    await expect(a.page.locator('#connection')).toHaveText('2 verbunden');
    clean([a, b]);
  } finally { await close([a, b]); }
});

test('a stuck PDF request or page acknowledgement recovers without a reload', async ({ browser }) => {
  let stall = true;
  const proxy = await documentProxy(server.url, response => {
    if (!stall) return;
    stall = false;
    return new Promise(resolve => response.once('close', resolve));
  });
  const a = await openPeer(browser, server.url), b = await openPeer(browser, proxy.url);
  try {
    const id = await upload(a.page);
    await shown(b.page, id);
    expect(stall).toBe(false);
    await showRehearsalMenu(a.page);
    await a.page.locator('#mode').selectOption('part');
    await expect(b.page.locator('#mode')).toHaveValue('part');
    await a.page.evaluate(() => {
      const request = window.fetch;
      window.fetch = async (url, options) => {
        const result = await request(url, options);
        if (url !== '/api/position') return result;
        window.fetch = request;
        window.replay = () => request(url, { ...options, signal: undefined });
        await new Promise((_, reject) => {
          options.signal.throwIfAborted();
          options.signal.addEventListener('abort', () => reject(options.signal.reason));
        });
      };
    });
    await a.page.locator('#next').click();
    await expect(b.page.locator('#page')).toHaveValue('2');
    await a.page.locator('#next').click();
    await expect(b.page.locator('#page')).toHaveValue('3', { timeout: 4000 });
    // A delayed retry of the previous turn must not rewind the session.
    expect(await a.page.evaluate(async () => (await window.replay()).status)).toBe(204);
    await b.page.reload();
    await shown(b.page, id);
    await expect(b.page.locator('#page')).toHaveValue('3');
    await expect(a.page.locator('#error')).toBeHidden();
    clean([a, b]);
  } finally { await close([a, b]); await proxy.close(); }
});

test('late join, reload and return to the page need no pairing', async ({ browser }, info) => {
  const a = await openPeer(browser, server.url),
    b = await openPeer(browser, server.url);
  let c;
  try {
    const id = await upload(a.page);
    await shown(b.page, id);
    c = await openPeer(browser, server.url);
    await shown(c.page, id);
    await expect(a.page.locator('#connection')).toHaveText('3 verbunden');
    await b.page.goto('about:blank');
    await expect(a.page.locator('#connection')).toHaveText('2 verbunden');
    await b.page.goto(server.url);
    await ready(b.page);
    await shown(b.page, id);
    await b.page.reload();
    await ready(b.page);
    await shown(b.page, id);
    clean([a, b, c]);
    await evidence('late-join-reconnect', [a, b, c]);
    await b.page.screenshot({
      path: `${evidenceDir}/${info.project.name}-viewer.png`,
      fullPage: true,
    });
  } finally {
    await close([a, b, c].filter(Boolean));
  }
});

test('2 MiB PDF and rejected inputs preserve the shared file', async ({ browser }) => {
  const a = await openPeer(browser, server.url),
    b = await openPeer(browser, server.url);
  try {
    const original = await readFile(fixture);
    const bytes = Buffer.concat([original, Buffer.alloc(2 * 1024 * 1024 - original.length, 32)]);
    const id = await upload(a.page, bytes, '2-MiB.pdf');
    await shown(b.page, id);
    for (const [name, mimeType, buffer, text] of [
      ['too-large.pdf', 'application/pdf', Buffer.alloc(10 * 1024 * 1024 + 1), '10 MiB'],
      ['broken.pdf', 'application/pdf', Buffer.from('not a PDF'), null],
      ['text.txt', 'text/plain', Buffer.from('text'), 'PDF, PNG oder JPEG'],
    ]) {
      await expect(a.page.locator('#file')).toBeEnabled();
      await a.page.locator('#file').setInputFiles({ name, mimeType, buffer });
      await expect(a.page.locator('#error')).toBeVisible();
      if (text) await expect(a.page.locator('#error')).toContainText(text);
      await shown(a.page, id);
      await shown(b.page, id);
    }
    const tab = await a.page.evaluate(() => sessionStorage.getItem('tuttipad-tab'));
    const invalid = await a.page.request.post(`${server.url}/api/document`, {
      headers: { 'Content-Type': 'text/plain', 'X-TuttiPad-Tab': tab },
      data: 'invalid',
    });
    expect(invalid.status()).toBe(415);
    expect((await invalid.text()).trim()).toBe('Choose a PDF, PNG or JPEG file.');
    const tooLarge = await a.page.request.post(`${server.url}/api/document`, {
      headers: { 'Content-Type': 'application/pdf', 'X-TuttiPad-Tab': tab },
      data: Buffer.alloc(10 * 1024 * 1024 + 1),
    });
    expect(tooLarge.status()).toBe(413);
    await shown(b.page, id);
    clean([a, b]);
    await evidence('file-validation', [a, b]);
  } finally {
    await close([a, b]);
  }
});

test('a PDF stays private until confirmed and cannot be published after a handoff', async ({ browser }) => {
  const a = await openPeer(browser, server.url);
  const b = await openPeer(browser, server.url);
  try {
    const original = await upload(a.page);
    await shown(b.page, original);
    const tab = await a.page.evaluate(() => sessionStorage.getItem('tuttipad-tab'));
    const token = '12345678-4321-4321-4321-123456789012';
    const headers = { 'X-TuttiPad-Tab': tab, 'Content-Type': 'application/pdf', 'X-TuttiPad-Preview': token };
    const staged = await a.page.request.post(server.url + '/api/stage', { headers, data: await readFile(fixture) });
    expect(staged.status()).toBe(204);
    const id = staged.headers()['x-tuttipad-stage'];
    expect(id).toBeTruthy();
    await expect(b.page.locator('#pending')).toBeVisible();
    const player = await b.page.evaluate(() => sessionStorage.getItem('tuttipad-tab'));
    const spoof = await b.page.request.post(server.url + '/api/preview', { headers: { ...headers, 'X-TuttiPad-Tab': player } });
    expect(spoof.status()).toBe(403);
    expect((await b.page.request.get(server.url + '/api/document?id=' + id)).status()).toBe(409);
    await giveUpLead(a.page);
    await expect(b.page.locator('#pending')).toBeHidden();
    await takeLead(a.page);
    expect((await a.page.request.post(server.url + '/api/preview', { headers })).status()).toBe(409);
    const late = await a.page.request.post(server.url + '/api/document', { headers: { ...headers, 'X-TuttiPad-Stage': id } });
    expect(late.status()).toBe(409);
    await shown(b.page, original);
    clean([a, b]);
  } finally { await close([a, b]); }
});

test('a checked first page reaches the phone while a large upload is still pending', async ({ browser }) => {
  const a = await openPeer(browser, server.url);
  const b = await openPeer(browser, server.url, { viewport: { width: 390, height: 844 } });
  try {
    const original = await upload(a.page);
    await shown(b.page, original);
    await a.page.evaluate(() => {
      const request = window.fetch;
      const gate = new Promise(resolve => { window.finishUpload = resolve; });
      const start = new Promise(resolve => { window.startUpload = resolve; });
      window.previewSent = false;
      window.fetch = async (url, options) => {
        if (url === '/api/stage') await start;
        if (url === '/api/preview') window.previewSent = true;
        const response = await request(url, options);
        if (url === '/api/stage') await gate;
        return response;
      };
    });
    const bytes = await readFile(new URL('./fixtures/demo-5MiB.pdf', import.meta.url));
    await a.page.locator('#file').setInputFiles({ name: 'Large.pdf', mimeType: 'application/pdf', buffer: bytes });
    await expect(a.page.locator('#preview canvas')).toBeVisible();
    expect(await a.page.evaluate(() => window.previewSent)).toBe(false);
    await a.page.evaluate(() => window.startUpload());
    const preview = b.page.locator('#preview img');
    await expect(preview).toBeVisible();
    const url = await preview.getAttribute('src');
    const image = await b.page.request.get(server.url + url);
    expect(image.headers()['content-type']).toBe('image/jpeg');
    expect((await image.body()).length).toBeLessThanOrEqual(192 * 1024);
    await expect(b.page.locator('#document')).toHaveAttribute('data-id', original);
    expect(await b.page.evaluate(async () => (await (await import('/assets/js/storage.js')).readDocument()).id)).toBe(original);
    // A player joining during the switch should not also download the old PDF.
    const joining = await openPeer(browser, server.url);
    try {
      await expect(joining.page.locator('#preview img')).toBeVisible();
      expect(await joining.page.evaluate(() => performance.getEntriesByType('resource')
        .some(entry => new URL(entry.name).pathname === '/api/document'))).toBe(false);
    } finally { await joining.context.close(); }
    await a.page.evaluate(() => window.finishUpload());
    await expect(a.page.locator('#document-name')).toHaveText('Large.pdf');
    await expect(a.page.locator('#document')).toHaveAttribute('data-id', /.+/);
    const id = await a.page.locator('#document').getAttribute('data-id');
    await shown(b.page, id);
    await expect(b.page.locator('#preview')).toBeHidden();
    await expect(b.page.locator('#pending')).toBeHidden();
    expect((await b.page.request.get(server.url + url)).status()).toBe(404);
    await a.page.locator('#file').setInputFiles({ name: 'Broken.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(2 * 1024 * 1024) });
    await expect(a.page.locator('#error')).toBeVisible();
    await expect(b.page.locator('#pending')).toBeHidden();
    await expect(b.page.locator('#preview')).toBeHidden();
    await shown(b.page, id);
    clean([a, b]);
  } finally { await close([a, b]); }
});

test('the first sheet appears before publication and before the full download, with no duplicate bytes', async ({ browser }) => {
  const ranges = [];
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const proxy = await documentProxy(server.url, async response => {
    const size = Number(response.headers['content-length']);
    ranges.push({ status: response.statusCode, size });
    if (size > 256 * 1024) await wait;
  });
  const a = await openPeer(browser, server.url), b = await openPeer(browser, proxy.url);
  try {
    await takeLead(a.page);
    const bytes = await readFile(new URL('./fixtures/scan.pdf', import.meta.url));
    await a.page.evaluate(() => {
      const request = window.fetch;
      const gate = new Promise(resolve => { window.confirmUpload = resolve; });
      window.downloads = 0;
      window.fetch = async (url, options) => {
        if (options?.headers?.['X-TuttiPad-Stage']) await gate;
        if (String(url).startsWith('/api/document?')) window.downloads++;
        return request(url, options);
      };
    });
    await a.page.locator('#file').setInputFiles({ name: 'Score.pdf', mimeType: 'application/pdf', buffer: bytes });
    await expect(a.page.locator('#preview canvas')).toBeVisible();
    await expect(b.page.locator('canvas')).toHaveCount(0);
    await a.page.evaluate(() => window.confirmUpload());
    await expect(b.page.locator('#preview canvas')).toBeVisible();
    await expect(b.page.locator('#document')).toHaveAttribute('data-id', '');
    await expect(a.page.locator('#document')).toHaveAttribute('data-id', /.+/);
    const id = await a.page.locator('#document').getAttribute('data-id');
    expect(await a.page.evaluate(() => window.downloads)).toBe(0);
    release();
    await shown(b.page, id);
    await expect(b.page.locator('#preview')).toBeHidden();
    expect(ranges.every(r => r.status === 206)).toBe(true);
    expect(ranges.reduce((total, r) => total + r.size, 0)).toBe(bytes.length);
    const stored = await b.page.evaluate(async () => {
      const { readDocument } = await import('/assets/js/storage.js');
      const digest = await crypto.subtle.digest('SHA-256', (await readDocument()).bytes);
      return [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, '0')).join('');
    });
    expect(stored).toBe(sha(bytes));
    const other = await upload(a.page, null, 'Score.pdf');
    await shown(b.page, other);
    const previous = ranges.length;
    const again = await upload(a.page, bytes, 'Renamed.pdf');
    await shown(b.page, again);
    await expect(b.page.locator('#document-name')).toHaveText('Renamed.pdf');
    expect(ranges).toHaveLength(previous);
    clean([a, b]);
  } finally {
    release();
    await close([a, b]);
    await proxy.close();
  }
});

test('a late join reads the padded USB score without repeated 128 KiB scans', async ({ browser }) => {
  const ranges = [];
  const proxy = await documentProxy(server.url, response => {
    ranges.push(Number(response.headers['content-length']));
  });
  const a = await openPeer(browser, server.url);
  let b;
  try {
    const bytes = await readFile(new URL('./fixtures/demo-5MiB.pdf', import.meta.url));
    const id = await upload(a.page, bytes, 'USB.pdf');
    b = await openPeer(browser, proxy.url);
    await shown(b.page, id);
    expect(ranges.length).toBeLessThanOrEqual(6);
    expect(ranges.reduce((total, size) => total + size, 0)).toEqual(bytes.length);
    clean([a, b]);
  } finally {
    await close([a, b].filter(Boolean));
    await proxy.close();
  }
});

test('a failed PDF range never replaces the offline copy and can be retried', async ({ browser }) => {
  let fail = true;
  const proxy = await documentProxy(server.url, (response, client) => {
    if (fail && Number(response.headers['content-length']) > 256 * 1024) {
      client.writeHead(503).end('Could not read the file.');
    }
  });
  const a = await openPeer(browser, server.url), b = await openPeer(browser, proxy.url);
  try {
    const old = await upload(a.page);
    await shown(b.page, old);
    const next = await upload(a.page, await readFile(new URL('./fixtures/scan.pdf', import.meta.url)));
    await expect(b.page.locator('#retry')).toBeVisible();
    await expect(b.page.locator('#preview')).toBeHidden();
    expect(await b.page.evaluate(async () => (await (await import('/assets/js/storage.js')).readDocument()).id)).toBe(old);
    fail = false;
    await b.page.locator('#retry').click();
    await shown(b.page, next);
    clean([a, b]);
  } finally {
    await close([a, b]);
    await proxy.close();
  }
});

test('stopped server keeps the cached file; restart reconnects automatically', async ({ browser }) => {
  const a = await openPeer(browser, server.url),
    b = await openPeer(browser, server.url);
  const url = server.url,
    port = Number(new URL(url).port);
  try {
    const id = await upload(a.page);
    await shown(b.page, id);
    await server.close();
    server = null;
    await expect(a.page.locator('#connection')).toHaveText('Offline');
    await expect(a.page.locator('#file')).toBeDisabled();
    expect((await a.page.reload()).fromServiceWorker()).toBe(true);
    expect((await b.page.reload()).fromServiceWorker()).toBe(true);
    await shown(a.page, id);
    await shown(b.page, id);
    const cold = await browser.newContext();
    try {
      await expect((await cold.newPage()).goto(url, { timeout: 10000 })).rejects.toThrow();
    } finally {
      await cold.close();
    }
    server = await startServer({ port });
    await ready(a.page);
    await ready(b.page);
    await expect(a.page.locator('canvas')).toHaveCount(0);
    await expect(b.page.locator('canvas')).toHaveCount(0);
    const next = await upload(b.page);
    await shown(a.page, next);
    clean([a, b]);
    await evidence('server-restart', [a, b], {
      offlineReload: true,
      automaticReconnect: true,
      coldProfileFailed: true,
    });
  } finally {
    await close([a, b]);
  }
});

test('persistent browser restart opens the last file without the server', async ({ browserName }) => {
  const dir = await mkdtemp(join(tmpdir(), 'tuttipad-'));
  const type = { chromium, firefox, webkit }[browserName];
  let context;
  try {
    context = await type.launchPersistentContext(dir);
    const page = await context.newPage();
    await page.goto(server.url);
    await ready(page);
    const id = await upload(page);
    await shown(page, id);
    const url = server.url;
    await context.close();
    context = null;
    await server.close();
    server = null;
    context = await type.launchPersistentContext(dir);
    const restored = await context.newPage();
    expect((await restored.goto(url)).fromServiceWorker()).toBe(true);
    await shown(restored, id);
    await expect(restored.locator('#connection')).toHaveText('Offline');
    await evidence('offline-browser-restart', [{ page: restored, errors: [], external: [] }]);
  } finally {
    await context?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('plain HTTP LAN origin synchronizes without a secure context', async ({ browser }) => {
  test.skip(!lanHost, 'No LAN IPv4 available');
  await server.close();
  server = await startServer({ port: 0, host: lanHost });
  const url = server.url;
  const a = await openPeer(browser, url),
    b = await openPeer(browser, url);
  try {
    expect(await a.page.evaluate(() => isSecureContext)).toBe(false);
    expect(await a.page.evaluate(() => 'serviceWorker' in navigator)).toBe(false);
    await a.page.getByRole('button', { name: 'Einladen' }).click();
    await expect(a.page.getByLabel('Probenlink')).toHaveValue(url + '/');
    await a.page.locator('#invite-dialog [data-close]').click();
    const id = await upload(a.page);
    await shown(b.page, id);
    await showRehearsalMenu(a.page);
    await a.page.locator('#mode').selectOption('part');
    await a.page.locator('#next').click();
    await expect(b.page.locator('#page')).toHaveValue('2');
    clean([a, b]);
    await evidence('http-lan', [a, b], { origin: url, pageFollowed: 2, physicalDevices: 1 });
  } finally {
    await close([a, b]);
  }
});

test('a delayed old download cannot replace the newer shared file', async ({ browser }) => {
  let release, received;
  const delayed = new Promise(resolve => { release = resolve; });
  const intercepted = new Promise(resolve => { received = resolve; });
  const proxy = await documentProxy(server.url, async response => {
    if (response.headers['content-type'] === 'application/pdf') {
      received();
      await delayed;
    }
  });
  const a = await openPeer(browser, server.url), b = await openPeer(browser, proxy.url);
  try {
    await upload(a.page);
    await intercepted;
    const latest = await upload(a.page, await png(a.page), 'new.png', 'image/png');
    await shown(b.page, latest, 1);
    release();
    await b.page.waitForTimeout(400);
    await shown(a.page, latest, 1);
    await shown(b.page, latest, 1);
    clean([a, b]);
    await evidence('latest-file-wins', [a, b]);
  } finally {
    release();
    await close([a, b]);
    await proxy.close();
  }
});
