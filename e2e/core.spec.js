import { test, expect, chromium, firefox, webkit } from '@playwright/test';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { startServer } from './helpers/backend.js';
import {
  openPeer, giveUpLead, documentProxy, showRehearsalMenu,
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

test('automatic join, complete PDF and file replacement from either browser', async ({
  browser,
}, info) => {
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
    await evidence('automatic-sync', [a, b], info);
  } finally {
    await close([a, b]);
  }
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
    await evidence('late-join-reconnect', [a, b, c], info);
    await b.page.screenshot({
      path: `${evidenceDir}/${info.project.name}-viewer.png`,
      fullPage: true,
    });
  } finally {
    await close([a, b, c].filter(Boolean));
  }
});

test('2 MiB PDF and rejected inputs preserve the shared file', async ({ browser }, info) => {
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
    await evidence('file-validation', [a, b], info);
  } finally {
    await close([a, b]);
  }
});

test('stopped server keeps the cached file; restart reconnects automatically', async ({
  browser,
}, info) => {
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
    await evidence('server-restart', [a, b], info, {
      offlineReload: true,
      automaticReconnect: true,
      coldProfileFailed: true,
    });
  } finally {
    await close([a, b]);
  }
});

test('persistent browser restart opens the last file without the server', async ({
  browserName,
}, info) => {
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
    await evidence('offline-browser-restart', [{ page: restored, errors: [], external: [] }], info);
  } finally {
    await context?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('plain HTTP LAN origin synchronizes without a secure context', async ({ browser }, info) => {
  const address = process.env.LAN_TEST_HOST || Object.values(networkInterfaces())
    .flat()
    .find((i) => i.family === 'IPv4' && !i.internal)?.address;
  test.skip(!address, 'No LAN IPv4 available');
  await server.close();
  server = await startServer({ port: 0, host: address });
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
    await evidence('http-lan', [a, b], info, { origin: url, pageFollowed: 2, physicalDevices: 1 });
  } finally {
    await close([a, b]);
  }
});

test('a delayed old download cannot replace the newer shared file', async ({ browser }, info) => {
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
    await evidence('latest-file-wins', [a, b], info);
  } finally {
    release();
    await close([a, b]);
    await proxy.close();
  }
});
