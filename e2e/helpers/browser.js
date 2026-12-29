import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
export const fixture = new URL('../fixtures/demo.pdf', import.meta.url);
export const evidenceDir = `evidence/${process.env.REPORT_NAME || 'lan-offline'}`;
export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function ready(page) {
  await expect(page.locator('#connection')).toHaveText(/^\d+ verbunden$/);
  await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return;
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) =>
        navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }),
      );
    }
  });
  await expect(page.locator('#offline')).toHaveAttribute(
    'data-state',
    (await page.evaluate(() => isSecureContext)) ? 'ready' : 'unavailable',
  );
}

export async function openPeer(browser, url, options = {}) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    ignoreHTTPSErrors: false,
    ...options,
  });
  const errors = [],
    external = [];
  await context.route('**/*', (route) => {
    if (new URL(route.request().url()).origin !== new URL(url).origin) {
      external.push(route.request().url());
      return route.abort();
    }
    return route.continue();
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(url);
  await ready(page);
  return { page, context, errors, external };
}

export async function showRehearsalMenu(page) {
  const panel = page.locator('#rehearsal-panel');
  if (!await panel.isVisible()) await page.getByRole('button', { name: 'Probe und Einstellungen' }).click();
  await expect(panel).toBeVisible();
}

export async function takeLead(page) {
  await showRehearsalMenu(page);
  await page.getByRole('button', { name: 'Probe leiten', exact: true }).click();
  await expect(page.locator('#open')).toBeVisible();
  await expect(page.locator('#role')).toHaveText('Leitung abgeben');
}

export async function giveUpLead(page) {
  await showRehearsalMenu(page);
  await page.getByRole('button', { name: 'Leitung abgeben' }).click();
  await expect(page.locator('#open')).toBeHidden();
  await expect(page.locator('#role')).toHaveText('Probe leiten');
}

export async function upload(page, buffer = null, name = 'demo.pdf', mimeType = 'application/pdf') {
  buffer ||= await readFile(fixture);
  const previous = await page.locator('#document').getAttribute('data-id');
  if (await page.locator('#file').isDisabled()) await takeLead(page);
  await expect(page.locator('#file')).toBeEnabled();
  await page.locator('#file').setInputFiles({ name, mimeType, buffer });
  let next;
  await expect.poll(async () => {
    next = await page.locator('#document').getAttribute('data-id');
    return Boolean(next) && next !== previous;
  }).toBe(true);
  return next;
}

export async function shown(page, id, count = 3) {
  await expect(page.locator('#document')).toHaveAttribute('data-id', id);
  await expect(page.locator('.sheet')).toHaveCount(count);
  await expect(page.locator('canvas').first()).toBeVisible();
  return page
    .locator('canvas')
    .first()
    .evaluate((canvas) => [...canvas.getContext('2d').getImageData(100, 130, 1, 1).data]);
}

export async function png(page) {
  return Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 400;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#c87035';
      ctx.fillRect(0, 0, 320, 400);
      return canvas.toDataURL().split(',')[1];
    }),
    'base64',
  );
}

export async function evidence(name, peers, extra = {}) {
  const info = test.info();
  const data = {
    date: new Date().toISOString(),
    test: info.title,
    project: info.project.name,
    clients: await Promise.all(
      peers.map(({ page, errors, external }) =>
        page.evaluate(
          ({ errors, external }) => ({
            browser: navigator.userAgent,
            connection: document.querySelector('#connection').textContent,
            id: document.querySelector('#document').dataset.id,
            name: document.querySelector('#document-name').textContent,
            pages: document.querySelectorAll('.sheet').length,
            secureContext: isSecureContext,
            serviceWorker: !!navigator.serviceWorker?.controller,
            offlineReady: document.querySelector('#offline').dataset.state,
            errors,
            external,
          }),
          { errors, external },
        ),
      ),
    ),
    ...extra,
  };
  await mkdir(evidenceDir, { recursive: true });
  const body = JSON.stringify(data, null, 2);
  await writeFile(`${evidenceDir}/${info.project.name}-${name}.json`, body);
  await info.attach(name, { body, contentType: 'application/json' });
}

// Intercept a real download before it reaches the browser. Service workers in
// WebKit can bypass Playwright's page-level request interception.
export async function documentProxy(origin, onDocument) {
  const proxy = http.createServer((req, res) => {
    const url = new URL(req.url, origin);
    const upstream = http.request(url, { method: req.method, headers: { ...req.headers, host: url.host } }, async response => {
      response.on('error', () => res.destroy());
      if (url.pathname === '/api/document' && req.method === 'GET') await onDocument(response, res);
      if (res.writableEnded || res.destroyed) {
        response.resume();
        return;
      }
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent && !res.destroyed) res.writeHead(503).end();
      else res.destroy();
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  await new Promise((resolve, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + proxy.address().port,
    close: () => new Promise(resolve => {
      proxy.close(resolve);
      proxy.closeAllConnections();
    }),
  };
}
