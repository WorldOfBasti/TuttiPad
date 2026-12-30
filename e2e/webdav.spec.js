import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { startServer, lanTLS } from './helpers/backend.js';
import { openPeer, ready, sha, showRehearsalMenu, shown, takeLead } from './helpers/browser.js';
import { startWebDAV, webDAVFile, webDAVUser } from './helpers/webdav.js';

let app, dav, dialog;
test.beforeEach(async ({ page }) => {
  app = await startServer({ port: 0 });
  await page.goto(app.url);
  await ready(page);
  await takeLead(page);
  await page.locator('#open').click();
  dialog = page.locator('#library-dialog');
});
test.afterEach(async () => {
  await dav?.close();
  dav = null;
  await app?.close();
});

const button = name => dialog.getByRole('button', { name, exact: true });
async function add(url, label) {
  await button('WebDAV hinzufügen').click();
  await dialog.getByLabel('WebDAV-Adresse').fill(url);
  await dialog.getByLabel('Name (optional)', { exact: true }).fill(label);
}

test('library shares just the selected PDF, including on a phone and with late joiners', async ({ browser, page }) => {
  dav = await startWebDAV({ origin: app.url });
  const peer = await openPeer(browser, app.url);
  try {
    await page.setViewportSize({ width: 360, height: 680 });
    await add(dav.url, 'Orchester');
    await button('Verbinden').click();
    await expect(button('Big Band')).toBeVisible();
    await button('Diesen Ordner verwenden').click();
    const rows = dialog.locator('#dav-browser li > button');
    await expect(rows).toHaveText(['Big Band', 'Adagio.pdf', 'Zugabe.pdf']);
    await dialog.getByLabel('Sortieren nach').selectOption('date');
    await expect(rows.nth(1)).toHaveAccessibleName('Zugabe.pdf');
    await button('Big Band').click();
    await expect(button(webDAVFile)).toBeInViewport();
    await button('Zurück').click();
    await button('Big Band').click();
    expect(dav.requests.some(r => r.method === 'GET')).toBe(false);
    await button(webDAVFile).click();
    await expect(dialog).toBeHidden();
    await expect(peer.page.locator('#document-name')).toHaveText(webDAVFile);
    await expect(peer.page.locator('#document')).toHaveAttribute('data-id', /.+/);
    const id = await peer.page.locator('#document').getAttribute('data-id');
    const expected = sha(await readFile(new URL('./fixtures/demo-1MiB.pdf', import.meta.url)));
    for (const view of [page, peer.page]) {
      await shown(view, id);
      // The page scales differently on the phone and the desktop. Compare the actual offline copies.
      expect(await view.evaluate(async () => {
        const { readDocument } = await import('/assets/js/storage.js');
        const { bytes } = await readDocument();
        const hash = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
      })).toBe(expected);
    }
    await showRehearsalMenu(page);
    await page.locator('#mode').selectOption('part');
    await page.locator('#next').click();
    await expect(peer.page.locator('#page')).toHaveValue('2');
    await expect(peer.page.locator('#open')).toBeHidden();
    expect(peer.external).toEqual([]);
    const late = await openPeer(browser, app.url);
    try {
      await shown(late.page, id);
      await expect(late.page.locator('#page')).toHaveValue('2');
      expect(late.external).toEqual([]);
    } finally { await late.context.close(); }
    expect(dav.requests.filter(r => r.method === 'GET').map(r => r.path))
      .toEqual(['/dav/Big%20Band/' + encodeURIComponent(webDAVFile)]);
    expect(dav.requests.every(r => !r.authorization && ['OPTIONS', 'PROPFIND', 'GET'].includes(r.method))).toBe(true);
    await page.locator('#open').click();
    await expect(button('Orchester')).toBeVisible();
    await page.reload();
    await ready(page);
    await page.locator('#open').click();
    await expect(button('WebDAV hinzufügen')).toBeVisible();
    await expect(button('Orchester')).toHaveCount(0);
  } finally { await peer.context.close(); }
});

test('WebDAV errors, cancellation and retry leave the local picker usable', async ({ page }) => {
  dav = await startWebDAV();
  await add(dav.url, 'Test');
  for (const [path, message] of [
    ['missing', /nicht gefunden/], ['invalid', /Ungültige WebDAV/], ['unsupported', /nicht verfügbar/],
    ['redirect', /nicht erreichbar/],
  ]) {
    await dialog.locator('#dav-url').fill(dav.url + path);
    await button('Verbinden').click();
    await expect(dialog.getByRole('status')).toHaveText(message);
  }
  expect(dav.requests.filter(r => r.path === '/dav/')).toEqual([]);
  await dialog.locator('#dav-url').fill(dav.url + 'slow');
  await button('Verbinden').click();
  await expect.poll(() => dav.requests.some(r => r.path.endsWith('/slow/') && r.method === 'PROPFIND')).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.locator('#open').click();
  await expect(button('Test')).toHaveCount(0);
  const picker = page.waitForEvent('filechooser');
  await button('Vom Gerät auswählen').click();
  await (await picker).setFiles('e2e/fixtures/demo.pdf');
  await expect(page.locator('#document-name')).toHaveText('demo.pdf');
});

test('a cached app opens an available DAV source locally without a rehearsal server', async ({ page }) => {
  dav = await startWebDAV({ origin: app.url });
  await add(dav.url, 'Lokales Archiv');
  await dialog.locator('#dav-remember').check();
  await button('Verbinden').click();
  await button('Diesen Ordner verwenden').click();
  await expect(button('Adagio.pdf')).toBeVisible();
  await app.close();
  app = null;
  await expect(dialog).toBeHidden();
  expect((await page.reload()).fromServiceWorker()).toBe(true);
  await expect(page.locator('#connection')).toHaveText('Offline');
  await page.locator('#open').click();
  await button('Lokales Archiv').click();
  await expect(dialog).toContainText('PDF auf diesem Gerät öffnen');
  await button('Adagio.pdf').click();
  await expect(page.locator('#document-name')).toHaveText('Adagio.pdf');
  await expect(page.locator('#document canvas').first()).toBeVisible();
  await expect(page.locator('#connection')).toHaveText('Offline');
});

test('the HTTP Mango remembers only anonymous folders in this browser', async ({ page }) => {
  const mango = 'http://192.168.8.1:4173';
  dav = await startWebDAV();
  // Keep the entire test on loopback, even if a real Mango is on this network.
  await page.route(mango + '/**', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith('/api/')) return route.abort();
    const target = pathname.startsWith('/dav/') ? new URL(dav.url).origin : app.url;
    await route.fulfill({ response: await route.fetch({ url: target + pathname }) });
  });
  await page.goto(mango);
  expect(await page.evaluate(() => isSecureContext)).toBe(false);
  await page.locator('#open').click();
  await add(mango + '/dav/', 'Vereinsnoten');
  await expect(dialog.locator('#dav-password')).toBeHidden();
  const remember = dialog.locator('#dav-remember');
  await expect(remember).not.toBeChecked();
  await remember.check();
  await expect(dialog).toContainText('Unverschlüsselt');
  await button('Verbinden').click();
  await button('Big Band').click();
  await expect(dialog.locator('nav strong')).toHaveText('Big Band');
  await button('Diesen Ordner verwenden').click();
  await expect(button(webDAVFile)).toBeVisible();
  const stored = await page.evaluate(async () => {
    const { saveConnection } = await import('/assets/js/connections.js');
    for (const source of [{ url: 'https://dav.example/', username: 'test', password: 'secret' },
      { url: 'https://dav.example/public.php/dav/files/demoToken/' }]) {
      await saveConnection({ label: 'Privat', ...source }, true).catch(() => {});
    }
    return (await import('/assets/js/storage.js')).readLibraries();
  });
  expect(stored).toEqual([{ id: expect.any(String), label: 'Vereinsnoten', url: mango + '/dav/', folder: ['Big Band'] }]);
  await page.reload();
  await page.locator('#open').click();
  await button('Vereinsnoten').click();
  await expect(button(webDAVFile)).toBeVisible();
  await button('Zurück').click();
  await button('Vereinsnoten entfernen').click();
  await button('Entfernen').click();
  await expect(button('Vereinsnoten')).toHaveCount(0);
  await page.reload();
  await page.locator('#open').click();
  await expect(button('WebDAV hinzufügen')).toBeVisible();
  await expect(button('Vereinsnoten')).toHaveCount(0);
  expect(dav.requests.every(r => !r.authorization && r.method === 'PROPFIND')).toBe(true);
});

test('upgrades older encrypted connections locally and isolates unreadable entries', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { readLibraries, editLibraries } = await import('/assets/js/storage.js');
    const { listConnections, loadConnection, forgetConnection } = await import('/assets/js/connections.js');
    const encode = value => new TextEncoder().encode(JSON.stringify(value));
    const id = 'old', label = 'Verein', host = 'dav.example';
    const source = { url: 'https://dav.example/dav/', folder: ['Probe'], username: 'test', password: 'demo' };
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encode([id, label, host]) }, key, encode(source));
    const old = { id, label, host, iv, key, data };
    await editLibraries(() => [old, { ...old, id: 'damaged' }]);
    const menu = await listConnections();
    await forgetConnection('damaged');
    const rows = await readLibraries();
    return { menu, keys: Object.keys(rows[0]).sort(), restored: await loadConnection(id) };
  });
  expect(result.menu.map(item => item.label)).toEqual(['Verein', 'Mediathek nicht lesbar']);
  expect(result.keys).toEqual(['data', 'id', 'iv', 'key']);
  expect(result.restored).toMatchObject({ label: 'Verein', folder: ['Probe'], password: 'demo' });
});

test.describe('authenticated WebDAV on a loopback TLS fixture', () => {
  test.skip(!process.env.TLS_CERT || !process.env.TLS_KEY, 'Set TLS_CERT and TLS_KEY to test HTTPS WebDAV.');
  test.use({ ignoreHTTPSErrors: true });

  test('remembers only by consent, isolates accounts and limits navigation to the saved folder', async ({ page }) => {
    dav = await startWebDAV({ tls: await lanTLS(), origin: app.url });
    const leaked = [];
    page.on('request', request => {
      if (request.url().startsWith(app.url + '/') && request.headers().authorization) leaked.push(request.url());
    });
    await add(dav.url + 'private', 'Verein');
    await dialog.locator('#dav-user').fill(webDAVUser.username);
    await dialog.locator('#dav-password').fill('wrong');
    await dialog.locator('#dav-remember').check();
    await button('Verbinden').click();
    await expect(dialog.getByRole('status')).toContainText('Anmeldung fehlgeschlagen');
    await dialog.locator('#dav-password').fill(webDAVUser.password);
    await button('Verbinden').click();
    await button('Big Band').click();
    await expect(dialog.locator('nav strong')).toHaveText('Big Band');
    await button('Diesen Ordner verwenden').click();
    await expect(button(webDAVFile)).toBeVisible();
    await button('Zurück').click();
    await add(dav.url, 'Privat');
    await button('Verbinden').click();
    await button('Diesen Ordner verwenden').click();
    await button('Zurück').click();
    await expect(button('Verein')).toBeVisible();
    await expect(button('Privat')).toBeVisible();
    expect(dav.requests.filter(r => r.path === '/dav/').every(r => !r.authorization)).toBe(true);
    const persisted = await page.evaluate(async () => {
      const { readLibraries } = await import('/assets/js/storage.js');
      return (await readLibraries()).map(item => ({ json: JSON.stringify(item), extractable: item.key.extractable }));
    });
    expect(persisted).toHaveLength(1);
    expect(persisted[0].extractable).toBe(false);
    for (const value of [webDAVUser.username, webDAVUser.password, '/private/', 'Big Band', 'Verein', new URL(dav.url).host])
      expect(persisted[0].json).not.toContain(value);
    await page.reload();
    await ready(page);
    await page.locator('#open').click();
    await button('Verein').click();
    await expect(dialog.locator('#dav-browser li')).toHaveCount(1);
    await button(webDAVFile).click();
    await expect(page.locator('#document-name')).toHaveText(webDAVFile);
    expect(dav.requests.filter(r => r.method === 'GET').map(r => r.authorized)).toEqual([true]);
    expect(leaked).toEqual([]);
    await page.locator('#open').click();
    await expect(button('Verein')).toBeVisible();
    await expect(button('Privat')).toHaveCount(0);
    await button('Verein entfernen').click();
    await button('Entfernen').click();
    await expect(button('Verein')).toHaveCount(0);
    expect(await page.evaluate(async () => (await import('/assets/js/storage.js')).readLibraries())).toEqual([]);
    expect(dav.requests.every(r => ['OPTIONS', 'PROPFIND', 'GET'].includes(r.method))).toBe(true);
  });

  test('opens a Nextcloud folder share via WebDAV without calling other APIs', async () => {
    dav = await startWebDAV({ tls: await lanTLS(), origin: app.url });
    await add(dav.url + 'index.php/s/demoToken', 'Freigabe');
    await dialog.locator('#dav-share').check();
    await button('Verbinden').click();
    await button('Diesen Ordner verwenden').click();
    await button('Adagio.pdf').click();
    await expect(dialog).toBeHidden();
    expect(dav.requests.every(r => r.path.startsWith('/dav/public.php/dav/files/demoToken/'))).toBe(true);
    expect(dav.requests.some(r => r.method === 'GET')).toBe(true);
  });

  test('a protected folder link uses only the share password for listing and download', async ({ page }) => {
    dav = await startWebDAV({ tls: await lanTLS(), origin: app.url, sharePassword: 'Probe✓' });
    await add(dav.url + 's/demoToken', 'Vereinsnoten');
    await dialog.locator('#dav-user').fill(webDAVUser.username);
    await dialog.locator('#dav-password').fill(webDAVUser.password);
    await dialog.locator('#dav-share').check();
    await expect(dialog.locator('#dav-user')).toBeHidden();
    const password = dialog.getByLabel('Freigabepasswort (optional)');
    await expect(password).toHaveValue('');
    await button('Verbinden').click();
    await expect(dialog.getByRole('status')).toContainText('Freigabepasswort prüfen');
    await password.fill('Probe✓');
    await button('Verbinden').click();
    await button('Diesen Ordner verwenden').click();
    await button('Adagio.pdf').click();
    await expect(page.locator('#document-name')).toHaveText('Adagio.pdf');
    expect(dav.requests.every(r => r.path.startsWith('/dav/public.php/dav/files/demoToken/') && !r.authorized)).toBe(true);
  });
});
