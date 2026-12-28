import { test, expect, chromium, firefox, webkit } from '@playwright/test';
import { startServer } from '../server/src/server.mjs';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { giveUpLead, openPeer, upload, shown, png, evidence } from './helpers/browser.js';

for (const [first, second] of [
  ['chromium', 'firefox'],
  ['firefox', 'webkit'],
  ['webkit', 'chromium'],
]) {
  test(`${first} and ${second}: automatic join and file changes in both directions`, async ({}, info) => {
    const types = { chromium, firefox, webkit };
    const browsers = [await types[first].launch(), await types[second].launch()];
    const tls = process.env.TLS_CERT &&
      process.env.TLS_KEY && {
        cert: await readFile(process.env.TLS_CERT),
        key: await readFile(process.env.TLS_KEY),
      };
    const address =
      process.env.LAN_TEST_HOST ||
      Object.values(networkInterfaces())
        .flat()
        .find((i) => i.family === 'IPv4' && !i.internal)?.address;
    const server = await startServer({ port: 0, ...(tls && { host: address, tls }) });
    const url = server.url;
    try {
      const a = await openPeer(browsers[0], url),
        b = await openPeer(browsers[1], url);
      const id = await upload(a.page);
      await shown(b.page, id);
      await giveUpLead(a.page);
      const next = await upload(b.page, await png(b.page), 'image.png', 'image/png');
      expect(await shown(a.page, next, 1)).toEqual(await shown(b.page, next, 1));
      expect(a.errors.concat(b.errors, a.external, b.external)).toEqual([]);
      await evidence(`${first}-${second}`, [a, b], info, {
        versions: browsers.map((b) => b.version()),
        origin: url,
        certificateValidation: 'enabled',
      });
    } finally {
      for (const browser of browsers) await browser.close();
      await server.close();
    }
  });
}
