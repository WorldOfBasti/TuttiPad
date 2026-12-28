import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { startServer } from '../server/src/server.mjs';
import { giveUpLead, openPeer, ready, upload, shown, png, evidence } from './helpers/browser.js';

test.describe('HTTPS on the local network', () => {
  test.skip(
    !process.env.TLS_CERT || !process.env.TLS_KEY,
    'Set TLS_CERT and TLS_KEY to use a LAN certificate trusted by the test browser.',
  );
  let server, tls, url;

  test.beforeEach(async () => {
    tls = {
      cert: await readFile(process.env.TLS_CERT),
      key: await readFile(process.env.TLS_KEY),
    };
    const address =
      process.env.LAN_TEST_HOST ||
      Object.values(networkInterfaces())
        .flat()
        .find((i) => i.family === 'IPv4' && !i.internal)?.address;
    expect(address, 'Reachable LAN address for the HTTPS test').toBeTruthy();
    server = await startServer({ port: 0, host: address, tls });
    url = server.url;
  });
  test.afterEach(async () => {
    if (server) await server.close();
  });

  test('automatic sharing and cached reload over HTTPS with only the LAN origin allowed', async ({
    browser,
  }, info) => {
    const peers = [];
    try {
      // openPeer blocks every other HTTP(S) origin; certificate validation stays enabled.
      const a = await openPeer(browser, url),
        b = await openPeer(browser, url);
      peers.push(a, b);
      expect(await a.page.evaluate(() => isSecureContext)).toBe(true);
      await expect(a.page.getByRole('button', { name: 'Noten öffnen' })).toBeHidden();
      const first = await upload(a.page);
      expect(await shown(b.page, first)).toEqual(await shown(a.page, first));

      const reloaded = await b.page.reload();
      expect(reloaded.fromServiceWorker()).toBe(true);
      await ready(b.page);
      await shown(b.page, first);
      await giveUpLead(a.page);
      const image = await upload(b.page, await png(b.page), 'local.png', 'image/png');
      await shown(a.page, image, 1);
      const c = await openPeer(browser, url);
      peers.push(c);
      await shown(c.page, image, 1);
      await expect(a.page.locator('#connection')).toHaveText('3 verbunden');
      expect(peers.flatMap((p) => p.errors.concat(p.external))).toEqual([]);
      await evidence('https-lan-only', peers, info, {
        origin: url,
        certificateValidation: 'enabled; no ignoreHTTPSErrors or browser security flags',
        networkPolicy: 'HTTP(S) requests to any other origin are blocked by the test',
        reloadFromServiceWorker: true,
        physicalWanDisconnected: false,
      });
    } finally {
      for (const peer of peers) await peer.context.close();
    }
  });

  test('cached HTTPS app reads without server and automatically rejoins the LAN server', async ({
    browser,
  }, info) => {
    const a = await openPeer(browser, url),
      b = await openPeer(browser, url);
    try {
      const first = await upload(a.page);
      await shown(b.page, first);
      const port = Number(new URL(url).port);
      await server.close();
      server = null;
      expect((await a.page.reload()).fromServiceWorker()).toBe(true);
      expect((await b.page.reload()).fromServiceWorker()).toBe(true);
      for (const peer of [a, b]) {
        await shown(peer.page, first);
        await expect(peer.page.locator('#offline')).toHaveAttribute('data-state', 'ready');
        await expect(peer.page.locator('#connection')).toHaveText('Offline');
        await expect(peer.page.locator('#file')).toBeDisabled();
      }
      server = await startServer({ port, host: new URL(url).hostname, tls });
      await ready(a.page);
      await ready(b.page);
      await expect(a.page.locator('canvas')).toHaveCount(0);
      await expect(b.page.locator('canvas')).toHaveCount(0);
      const next = await upload(b.page);
      await shown(a.page, next);
      expect([a, b].flatMap((p) => p.errors.concat(p.external))).toEqual([]);
      await evidence('https-server-recovery', [a, b], info, {
        origin: url,
        cachedReadWhileServerStopped: true,
        automaticRejoin: true,
        physicalWanDisconnected: false,
      });
    } finally {
      await a.context.close();
      await b.context.close();
    }
  });
});
