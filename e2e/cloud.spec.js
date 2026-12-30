import { test, expect } from '@playwright/test';
import { openPeer, ready, showRehearsalMenu, shown, takeLead } from './helpers/browser.js';
import { name, pdf, providers, rehearsal, verifyGoogle } from './helpers/cloud.js';

let app, cloud, dialog;
const button = name => dialog.getByRole('button', { name, exact: true });
const status = () => dialog.getByRole('status');
const libraries = page => page.evaluate(async () => (await import('/assets/js/storage.js')).readLibraries());
const file = { name, mimeType: 'application/pdf', buffer: pdf };

test.afterEach(async () => { await app?.close(); });

async function device(page) {
  const picker = page.waitForEvent('filechooser');
  await button('Vom Gerät auswählen').click();
  await (await picker).setFiles(file);
  await expect(page.locator('#document-name')).toHaveText(name);
}

async function start(page) {
  await page.goto(app.url);
  await expect(page.locator('#connection')).toHaveText(/verbunden/);
  await takeLead(page);
  await page.locator('#open').click();
  dialog = page.locator('#library-dialog');
  await expect(dialog).toHaveAttribute('aria-busy', 'false');
}

test.describe('direct cloud access', () => {
  test.skip(Boolean(process.env.TEST_ROUTER_LOCAL), 'The HTTP Mango intentionally omits OAuth assets.');
  // WebKit can bypass Playwright interception through a controlling service worker.
  test.use({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  test.beforeEach(async ({ page, context }) => {
    app = await rehearsal();
    cloud = await providers(context, app.url);
    await start(page);
    expect(cloud.requests).toEqual([]);
  });

  for (const provider of ['Google Drive', 'OneDrive', 'Dropbox']) {
    test(provider + ' shares only the selected PDF and syncs page turns', async ({ browser, page }) => {
      const peer = await openPeer(browser, app.url, { ignoreHTTPSErrors: true, serviceWorkers: 'allow' });
      try {
        await page.setViewportSize({ width: 360, height: 680 });
        await expect(button(provider)).toBeInViewport();
        await button(provider).click();
        if (provider === 'Dropbox') {
          await page.evaluate(() => { window.cancelLogin = true; });
          await button('PDF auswählen').click();
          await expect(status()).toContainText('abgebrochen');
          await page.evaluate(() => { window.cancelLogin = false; });
          await button('PDF auswählen').click();
          expect(await page.evaluate(() => window.chooserOptions)).toMatchObject({
            linkType: 'direct', multiselect: false, extensions: ['.pdf'], sizeLimit: 10 * 1024 * 1024,
          });
        } else {
          await button('Anmelden').click();
          const rows = dialog.locator('#dav-browser li > button');
          await expect(rows).toHaveText(['private-band', name, 'private-encore.pdf']);
          if (provider === 'Google Drive') await verifyGoogle(page);
          await dialog.getByLabel('Sortieren nach').selectOption('date');
          await expect(rows.nth(1)).toHaveAccessibleName('private-encore.pdf');
          await button('private-band').click();
          await expect(button(name)).toBeInViewport();
          await button('Zurück').click();
          await button('private-band').click();
          await button('Ordner als Mediathek speichern').click();
          await button('Zurück').click();
          const records = await libraries(page);
          expect(records).toHaveLength(1);
          expect(Object.keys(records[0]).sort()).toEqual(['data', 'id', 'iv', 'key']);
          expect(await page.evaluate(async () => {
            const { listConnections, loadConnection } = await import('/assets/js/connections.js');
            return loadConnection((await listConnections())[0].id);
          })).toEqual({ id: records[0].id, provider: provider === 'OneDrive' ? 'onedrive' : 'google', label: 'private-band', root: 'private-dir' });
          await button('private-band').click();
          await expect(rows).toHaveCount(1);
          await button(name).click();
        }
        await expect(dialog).toBeHidden();
        await expect(peer.page.locator('#document-name')).toHaveText(name);
        await expect(peer.page.locator('#document')).toHaveAttribute('data-id', /.+/);
        const id = await peer.page.locator('#document').getAttribute('data-id');
        await shown(peer.page, id);
        await shown(page, id);
        await showRehearsalMenu(page);
        await page.locator('#mode').selectOption('part');
        await page.locator('#next').click();
        await expect(peer.page.locator('#page')).toHaveValue('2');
        await expect(peer.page.locator('#open')).toBeHidden();
        expect(peer.external).toEqual([]);
        expect(await libraries(peer.page)).toEqual([]);
        expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('private-');
        if (provider !== 'Dropbox') {
          await page.reload();
          await expect(page.locator('#connection')).toHaveText(/verbunden/);
          await page.locator('#open').click();
          await button('private-band').click();
          await expect(button('Anmelden')).toBeVisible();
          await button('Zurück').click();
          await button('private-band entfernen').click();
          await button('Entfernen').click();
          await expect(button('private-band entfernen')).toHaveCount(0);
        }
        expect(await libraries(page)).toEqual([]);
        app.verify(cloud.secrets);
      } finally { await peer.context.close(); }
    });
  }

  test('cancel, consent, expiry, network failure and invalid downloads are recoverable', async ({ page }) => {
    await button('Google Drive').click();
    await page.evaluate(() => { window.cancelLogin = true; });
    await button('Anmelden').click();
    await expect(status()).toContainText('abgebrochen');
    await page.evaluate(() => { window.cancelLogin = false; window.denyScope = true; });
    await button('Anmelden').click();
    await expect(status()).toContainText('Leseberechtigung');
    await page.evaluate(() => { window.denyScope = false; });
    cloud.status = 403;
    await button('Anmelden').click();
    await expect(status()).toContainText('Leseberechtigung');
    cloud.status = 200;
    cloud.fail = true;
    await button('Neu laden').click();
    await expect(status()).toContainText('nicht erreichbar');
    cloud.fail = false;
    await button('Neu laden').click();
    cloud.status = 401;
    await button(name).click();
    await expect(status()).toContainText('abgelaufen');
    cloud.status = 200;
    await button('Anmelden').click();
    cloud.body = '<html>private-login</html>';
    await button(name).click();
    await expect(status()).toContainText('keine PDF');
    expect(app.requests.filter(r => r.url === '/api/stage')).toEqual([]);
    await button('Zurück').click();
    await device(page);
    app.verify();
  });

  test('if the provider SDK cannot load, the device picker still works', async ({ page }) => {
    await page.route('https://accounts.google.com/gsi/client', route => route.abort());
    await button('Google Drive').click();
    await expect(status()).toContainText('nicht erreichbar');
    await device(page);
    app.verify();
  });

  test('denied OneDrive consent never exchanges a code and leaves the picker usable', async ({ page }) => {
    cloud.cancel = true;
    await button('OneDrive').click();
    await button('Anmelden').click();
    await expect(status()).toContainText('Leseberechtigung');
    expect(cloud.requests.some(url => url.includes('/token'))).toBe(false);
    await device(page);
    app.verify(cloud.secrets);
  });

  test('a cancelled popup cannot resume a later login', async ({ page, context }) => {
    cloud.pending = true;
    await button('OneDrive').click();
    const popup = context.waitForEvent('page');
    await button('Anmelden').click();
    const child = await popup;
    await expect(child.getByText('Sign in')).toBeVisible();
    await child.close();
    await button('Abbrechen').click();
    await expect(status()).toContainText('Abgebrochen');
    expect(cloud.requests.some(url => url.includes('/token'))).toBe(false);
    cloud.pending = false;
    await button('Anmelden').click();
    await expect(button(name)).toBeVisible();
    expect(cloud.secrets[0]).not.toBe(cloud.secrets[2]);
    await button(name).click();
    await expect(dialog).toBeHidden();
    app.verify(cloud.secrets);
  });

  test('separate libraries retain their own sign-in and recover from a revoked token', async ({ page }) => {
    for (const provider of ['Google Drive', 'OneDrive']) {
      await button(provider).click();
      await button('Anmelden').click();
      await button('private-band').click();
      await button('Ordner als Mediathek speichern').click();
      await button('Zurück').click();
    }
    await expect(button('private-band')).toHaveCount(2);
    const saved = dialog.locator('#library-home li').filter({ hasText: 'OneDrive' });
    cloud.status = 401;
    await saved.getByRole('button', { name: 'private-band', exact: true }).click();
    await expect(status()).toContainText('abgelaufen');
    await expect(dialog.getByRole('heading', { name: 'OneDrive' })).toBeVisible();
    cloud.status = 200;
    await button('Anmelden').click();
    await expect(button(name)).toBeVisible();
    await button('Zurück').click();
    await saved.getByRole('button', { name: 'private-band entfernen' }).click();
    await button('Entfernen').click();
    await expect(button('private-band')).toHaveCount(1);
    cloud.status = 404;
    await button('private-band').click();
    await expect(status()).toContainText('Konto prüfen');
    await button('Konto wechseln').click();
    cloud.status = 200;
    await button('Anmelden').click();
    await button(name).click();
    await expect(dialog).toBeHidden();
    app.verify(cloud.secrets);
  });
});

test.describe('offline fallback', () => {
  test.use({ ignoreHTTPSErrors: true });
  test('an unconfigured site works without loading any SDK', async ({ page, context }) => {
    app = await rehearsal({ config: {} });
    cloud = await providers(context, app.url);
    await start(page);
    await expect(dialog.locator('#cloud-options')).toBeHidden();
    await expect(button('WebDAV hinzufügen')).toBeVisible();
    await device(page);
    expect(cloud.requests).toEqual([]);
    app.verify();
  });

  test('the cached app opens a local PDF offline without contacting a provider', async ({ page, context }) => {
    app = await rehearsal();
    cloud = await providers(context, app.url);
    await start(page);
    await ready(page);
    const { requests } = app;
    await app.close();
    app = null;
    await expect(dialog).toBeHidden();
    expect((await page.reload()).fromServiceWorker()).toBe(true);
    await expect(page.locator('#connection')).toHaveText('Offline');
    await page.locator('#open').click();
    await expect(dialog.locator('#device-hint')).toContainText('Offline');
    await expect(button('Google Drive')).toHaveCount(0);
    await device(page);
    await expect(page.locator('#document canvas').first()).toBeVisible();
    expect(cloud.requests).toEqual([]);
    expect(requests.filter(r => r.url === '/api/stage')).toEqual([]);
  });
});

test('HTTP Mango offers the device picker and shares the local file without cloud traffic', async ({ browser }) => {
  app = await rehearsal({ router: true });
  const context = await browser.newContext({ proxy: app.proxy });
  const page = await context.newPage();
  const external = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === app.url) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  try {
    await start(page);
    expect(await page.evaluate(() => isSecureContext)).toBe(false);
    await expect(dialog.locator('#device-hint')).toContainText('HTTPS');
    await expect(button('Google Drive')).toHaveCount(0);
    await expect(button('USB-Noten')).toBeVisible();
    await device(page);
    await expect(page.locator('#document canvas').first()).toBeVisible();
    expect(external).toEqual([]);
    expect(app.requests.some(r => r.url.includes('cloud.json'))).toBe(false);
    app.verify();
  } finally { await context.close(); }
});
