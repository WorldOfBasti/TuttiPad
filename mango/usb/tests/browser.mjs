// The app and session stay local. The unmodified browser contacts the Mango via HTTP.
import { chromium, webkit, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createHash, X509Certificate } from 'node:crypto';
import { startServer } from '../../../server/src/server.mjs';

const origin = 'https://tuttipad.de';
const tls = {
  key: await readFile(process.env.TLS_KEY || '.certs/local-key.pem'),
  cert: await readFile(process.env.TLS_CERT || '.certs/local.pem'),
};
const app = await startServer({ port: 0, tls });
const address = new URL(app.url).host;
// The service worker also needs to trust this one local test certificate.
const spki = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' });
const pin = createHash('sha256').update(spki).digest('base64');

async function check(engine, mode) {
  const isChromium = engine === chromium;
  const browser = await engine.launch(isChromium ? { args: [
    '--no-proxy-server', '--host-resolver-rules=MAP tuttipad.de:443 ' + address,
    '--ignore-certificate-errors-spki-list=' + pin,
    '--ip-address-space-overrides=' + address + '=public',
  ] } : {});
  console.log(engine.name(), browser.version(), mode);
  try {
    const cached = isChromium && mode === 'offline';
    const context = await browser.newContext({ ignoreHTTPSErrors: !isChromium, serviceWorkers: cached ? 'allow' : 'block' });
    if (isChromium) await context.grantPermissions(mode === 'denied' ? [] : ['local-network-access'], { origin });
    if (!isChromium) {
      // WebKit has no Chromium host resolver flags. Fulfil only app requests locally.
      await context.route(origin + '/**', async route => {
        const path = new URL(route.request().url()).pathname;
        if (path.startsWith('/api/')) return route.abort();
        await route.fulfill({ response: await context.request.get(app.url + path) });
      });
    } else if (mode !== 'session') {
      await context.route(origin + '/api/**', route => route.abort());
    }
    const page = await context.newPage();
    page.on('pageerror', e => console.error(e.message));
    page.on('console', msg => {
      if (/mixed content|network access|insecure|CORS/i.test(msg.text())) console.log(msg.text().slice(0, 340));
    });
    page.on('response', r => {
      if (r.url().includes(':18473/')) console.log(r.request().method(), r.status(), r.url());
    });
    await page.goto(origin);
    expect(await page.evaluate(() => isSecureContext && location.origin)).toBe(origin);
    if (cached) {
      await expect(page.locator('#offline')).toHaveAttribute('data-state', 'ready', { timeout: 30000 });
      // Only the USB endpoint is still reachable after preparing the app.
      await context.route(origin + '/**', route => route.abort());
      await page.reload();
      expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
      console.log('Reopened cached HTTPS app with app network blocked');
    }
    let player;
    if (mode === 'session') {
      player = await context.newPage();
      await player.goto(origin);
      await page.locator('#role').click();
    }
    await page.locator('#show-usb').click({ timeout: 10000 });
    const dialog = page.locator('#library-dialog');
    const folder = dialog.getByRole('button', { name: 'Big Band', exact: true });
    await expect(dialog.locator('[role=status]')).not.toHaveText(/^(Lädt …|Das Lesen dauert länger)/, { timeout: 190000 });
    const message = await dialog.locator('[role=status]').innerText();
    if (message) {
      console.log('Browser result:', message);
      await expect(dialog.getByRole('link')).toHaveAttribute('href', 'http://192.168.8.1:18473/Noten/');
      if (isChromium) expect(mode).toBe('denied');
      else {
        const opened = context.waitForEvent('page', { timeout: 10000 });
        await dialog.getByRole('link').click();
        const direct = await opened;
        await expect(direct.getByRole('link', { name: 'Erstes.pdf' })).toBeVisible({ timeout: 15000 });
        console.log('Direct folder link opened');
      }
      return;
    }
    expect(mode).not.toBe('denied');
    await expect(dialog.getByText('test.txt')).toHaveCount(0);
    await folder.click();
    const name = 'Zweites Stück #2 & 50%.pdf';
    await dialog.getByRole('button', { name }).click({ timeout: 190000 });
    await expect(dialog).toBeHidden({ timeout: 200000 });
    for (const view of [page, player].filter(Boolean)) {
      await expect(view.locator('#document-name')).toHaveText(name, { timeout: 30000 });
      await expect(view.locator('#total')).toHaveText('3');
      await expect(view.locator('#document canvas').first()).toBeVisible();
    }
    if (player) {
      await page.locator('#rehearsal').click();
      await page.locator('#mode').selectOption('part');
      await page.locator('#next').click();
      await expect(player.locator('#page')).toHaveValue('2', { timeout: 10000 });
    }
    console.log('PDF rendered, 3 pages', player ? 'and page 2 synchronized' : 'without a session');
  } finally { await browser.close(); }
}

try {
  for (const [engine, mode] of [[chromium, 'denied'], [chromium, 'offline'], [chromium, 'session'], [webkit, 'offline']]) {
    try { await check(engine, mode); }
    catch (error) { process.exitCode = 1; console.error(error.message.slice(0, 880)); }
  }
} finally { await app.close(); }
