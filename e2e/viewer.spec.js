import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { startServer } from './helpers/backend.js';
import decodeQR from 'qr/decode.js';
import { openPeer, ready, upload, shown, png, takeLead, giveUpLead, fixture, documentProxy, showRehearsalMenu } from './helpers/browser.js';

let server;
test.beforeEach(async () => { server = await startServer({ port: 0 }); });
test.afterEach(async () => { await server?.close(); });

// A real, indexed 100-page PDF without external fixtures.
function longScore() {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', ''];
  const kids = [];
  for (let i = 1; i <= 100; i++) {
    const page = objects.length + 1;
    kids.push(page + ' 0 R');
    const content = `0.1 0.3 0.2 rg 40 500 ${20 + i} 100 re f\n`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> /Contents ${page + 1} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}endstream`);
  }
  objects[1] = `<< /Type /Pages /Count 100 /Kids [${kids.join(' ')}] >>`;
  return makePDF(objects);
}

function makePDF(objects) {
  let pdf = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f '];
  for (const [i, object] of objects.entries()) {
    offsets.push(String(pdf.length).padStart(10, '0') + ' 00000 n ');
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(pdf + `xref\n0 ${offsets.length}\n${offsets.join('\n')}\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`, 'latin1');
}

async function turn(page, value) {
  await page.getByRole('textbox', { name: 'Seitenzahl' }).fill(String(value));
  await page.getByRole('textbox', { name: 'Seitenzahl' }).press('Enter');
}
const pageField = page => page.getByRole('textbox', { name: 'Seitenzahl' });

test('system colours keep the toolbar readable without recolouring PDFs, ink or photos', async ({ browser }) => {
  const { page, context, errors } = await openPeer(browser, server.url, {
    viewport: { width: 400, height: 800 }, colorScheme: 'light',
  });
  try {
    const sheet = page.locator('#document .sheet').first();
    const contrast = (element, scheme) => element.evaluate((el, scheme) => {
      function luminance(rgb) {
        const [r, g, b] = rgb.match(/\d+/g).map(n => n / 255)
          .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const { color, backgroundColor } = getComputedStyle(el);
      const [bright, dim] = scheme === 'dark' ? [color, backgroundColor] : [backgroundColor, color];
      return (luminance(bright) + 0.05) / (luminance(dim) + 0.05);
    }, scheme);
    await upload(page);
    await page.locator('#pen').click();
    await sheet.locator('.ink').click();
    await expect(sheet.locator('.ink path')).toHaveCount(1);
    const header = page.locator('header');
    expect(await contrast(header, 'light')).toBeGreaterThanOrEqual(4.5);
    expect(await contrast(pageField(page), 'light')).toBeGreaterThanOrEqual(4.5);
    const pdf = await sheet.screenshot();
    await page.emulateMedia({ colorScheme: 'dark' });
    expect(await contrast(header, 'dark')).toBeGreaterThanOrEqual(4.5);
    expect(await contrast(pageField(page), 'dark')).toBeGreaterThanOrEqual(4.5);
    expect(pdf.equals(await sheet.screenshot())).toBe(true);

    await upload(page, await png(page), 'Foto.png', 'image/png');
    const photo = await sheet.screenshot();
    await page.emulateMedia({ colorScheme: 'light' });
    expect(photo.equals(await sheet.screenshot())).toBe(true);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('a PDF with an embedded JPEG keeps its colours and page orientation', async ({ browser }) => {
  const peer = await openPeer(browser, server.url);
  const { page } = peer;
  try {
    const encoded = await page.evaluate(() => {
      const sheet = document.createElement('canvas');
      sheet.width = 640;
      sheet.height = 960;
      const ctx = sheet.getContext('2d');
      ctx.fillStyle = '#e02814';
      ctx.fillRect(0, 0, 640, 480);
      ctx.fillStyle = '#1448e0';
      ctx.fillRect(0, 480, 640, 480);
      return sheet.toDataURL('image/jpeg').split(',')[1];
    });
    const jpeg = Buffer.from(encoded, 'base64').toString('latin1');
    const paint = 'q 640 0 0 960 0 0 cm /Scan Do Q\n';
    const score = makePDF([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 640 960] /Resources << /XObject << /Scan 5 0 R >> >> /Contents 4 0 R >>',
      `<< /Length ${paint.length} >>\nstream\n${paint}endstream`,
      `<< /Type /XObject /Subtype /Image /Width 640 /Height 960 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n${jpeg}\nendstream`,
    ]);
    await upload(page, score);
    const [top, bottom] = await page.locator('#document canvas').evaluate(canvas =>
      [0.25, 0.75].map(y => [...canvas.getContext('2d').getImageData(canvas.width / 2, canvas.height * y, 1, 1).data]));
    expect(top[0]).toBeGreaterThan(200);
    expect(top[2]).toBeLessThan(40);
    expect(bottom[0]).toBeLessThan(40);
    expect(bottom[2]).toBeGreaterThan(200);
    expect(peer.errors).toEqual([]);
  } finally { await peer.context.close(); }
});

test('only one tab can conduct, hand off and recover after reload or departure', async ({ browser }) => {
  const a = await openPeer(browser, server.url);
  const b = await openPeer(browser, server.url);
  try {
    const compete = page => page.evaluate(async () => (await fetch('/api/role', {
      method: 'POST', headers: { 'X-TuttiPad-Tab': sessionStorage.getItem('tuttipad-tab') },
      body: JSON.stringify({ role: 'leader' }),
    })).status);
    const results = await Promise.all([compete(a.page), compete(b.page)]);
    expect([...results].sort()).toEqual([204, 409]);
    const [leader, player] = results[0] === 204 ? [a, b] : [b, a];
    const id = await upload(leader.page);
    await shown(player.page, id);
    await expect(player.page.locator('#open')).toBeHidden();
    await showRehearsalMenu(player.page);
    await expect(player.page.locator('#mode')).toBeHidden();
    const rejected = await player.page.evaluate(async () =>
      Promise.all(['document', 'position'].map(async path => (await fetch('/api/' + path, {
        method: 'POST', headers: { 'X-TuttiPad-Tab': sessionStorage.getItem('tuttipad-tab') }, body: 'invalid',
      })).status)));
    expect(rejected).toEqual([403, 403]);
    await leader.page.reload();
    await ready(leader.page);
    await shown(leader.page, id);
    await showRehearsalMenu(leader.page);
    await expect(leader.page.getByRole('button', { name: 'Leitung abgeben' })).toBeVisible();
    const duplicatePromise = leader.page.waitForEvent('popup');
    await leader.page.evaluate(() => window.open(location.href, '_blank'));
    const duplicate = await duplicatePromise;
    await ready(duplicate);
    await expect(duplicate.locator('#open')).toBeHidden();
    expect(await duplicate.evaluate(() => sessionStorage.getItem('tuttipad-tab')))
      .not.toBe(await leader.page.evaluate(() => sessionStorage.getItem('tuttipad-tab')));
    await duplicate.close();
    const denied = await player.page.evaluate(async () => (await fetch('/api/document', {
      method: 'POST', headers: { 'X-TuttiPad-Tab': sessionStorage.getItem('tuttipad-tab'), 'Content-Type': 'image/png' },
      body: new Uint8Array([1]),
    })).status);
    expect(denied).toBe(403);
    await giveUpLead(leader.page);
    await takeLead(player.page);
    await player.context.close();
    await takeLead(leader.page);
    await shown(leader.page, id);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

test('page 37 of 100, sticky tools, rotation, zoom and offline reading on a phone viewport', async ({ browser }) => {
  const { page, context, errors } = await openPeer(browser, server.url);
  try {
    await page.setViewportSize({ width: 360, height: 700 });
    await upload(page, longScore(), 'Score.pdf');
    await expect(page.locator('#total')).toHaveText('100');
    await turn(page, 37);
    const sheet = page.locator('canvas[data-page="37"]');
    await expect(sheet).toBeVisible();
    expect(await page.locator('canvas').count()).toBeLessThan(10);
    await expect(page.locator('#open')).toBeInViewport();
    await expect(page.locator('#next')).toBeInViewport();
    const portrait = await sheet.boundingBox();
    expect(portrait.height).toBeGreaterThan(portrait.width);
    await showRehearsalMenu(page);
    await page.getByRole('button', { name: 'Ansicht drehen' }).click();
    await expect.poll(() => sheet.evaluate(el => el.width > el.height)).toBe(true);
    await page.getByRole('button', { name: 'Vergrößern' }).click();
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await sheet.boundingBox())?.width ?? 0).toBeGreaterThan(portrait.width);
    await expect(pageField(page)).toHaveValue('37');
    await page.setViewportSize({ width: 700, height: 360 });
    await expect(pageField(page)).toHaveValue('37');
    await expect(sheet).toBeInViewport();
    await page.setViewportSize({ width: 360, height: 700 });
    await expect(sheet).toBeInViewport();
    await turn(page, 999);
    await expect(pageField(page)).toHaveValue('100');
    await expect(page.locator('#next')).toBeDisabled();
    await turn(page, 'abc');
    await expect(pageField(page)).toHaveValue('100');
    await turn(page, 0);
    await expect(pageField(page)).toHaveValue('1');
    await page.locator('#next').click();
    await page.locator('#scroller').focus();
    await page.keyboard.press('ArrowRight');
    await expect(pageField(page)).toHaveValue('3');
    await page.locator('#previous').click();
    await expect(pageField(page)).toHaveValue('2');
    await page.keyboard.press('PageDown');
    await expect(pageField(page)).toHaveValue('3');
    await page.keyboard.press('PageUp');
    await expect(pageField(page)).toHaveValue('2');
    await server.close();
    server = null;
    expect((await page.reload()).fromServiceWorker()).toBe(true);
    await expect(pageField(page)).toHaveValue('2');
    await expect(page.locator('#connection')).toHaveText('Offline');
    await expect.poll(() => page.locator('canvas[data-page="2"]').evaluate(el => el.width > el.height)).toBe(true);
    await page.locator('#next').click();
    await expect(pageField(page)).toHaveValue('3');
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('one toolbar leaves the score in place when opening the rehearsal menu on phones and tablets', async ({ browser }) => {
  const { page, context, errors } = await openPeer(browser, server.url, { viewport: { width: 320, height: 680 } });
  try {
    const name = 'Evening Song – a very long title for the entire orchestra – Clarinet.pdf';
    await upload(page, null, name);
    await page.locator('#fit').click();
    await showRehearsalMenu(page);
    await page.locator('#paged').click();
    await page.getByRole('button', { name: 'Menü schließen' }).click();
    await page.locator('#next').click();
    for (const [width, height] of [[320, 680], [390, 844], [768, 1024], [1280, 900]]) {
      await page.setViewportSize({ width, height });
      const scroller = page.locator('#scroller');
      await expect(page.locator('.sheet').nth(1)).toBeInViewport({ ratio: 0.99 });
      await expect(page.locator('#rehearsal-panel')).toBeHidden();
      expect(await page.evaluate(() => document.body.scrollWidth)).toBe(width);
      const bounds = await scroller.boundingBox();
      expect(bounds.height).toBeGreaterThanOrEqual(height - 56);
      for (const id of ['previous', 'page', 'next', 'fit', 'pen', 'open', 'rehearsal']) {
        const box = await page.locator('#' + id).boundingBox();
        expect(box.y + box.height).toBeLessThanOrEqual(bounds.y);
      }
      await showRehearsalMenu(page);
      await expect(page.locator('#mode')).toBeVisible();
      await expect(page.locator('#piece-name')).toHaveText(name);
      await expect(page.locator('#rotate')).toBeVisible();
      await page.locator('#rehearsal-panel').hover();
      await page.mouse.wheel(0, 200);
      await page.keyboard.press('Escape');
      await expect(page.locator('#rehearsal-panel')).toBeHidden();
      expect(await scroller.boundingBox()).toEqual(bounds);
      await expect(pageField(page)).toHaveValue('2');
    }
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('portrait and landscape sheets each fit the screen before and after rotation', async ({ browser }) => {
  const { page, context, errors } = await openPeer(browser, server.url, { viewport: { width: 820, height: 1100 } });
  try {
    const score = makePDF([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] >>',
      ...['595 842', '842 595', '595 842'].map(size =>
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${size}] /Resources << >> >>`),
    ]);
    await upload(page, score, 'Mixed.pdf');
    await turn(page, 2);
    const canvas = page.locator('canvas[data-page="2"]');
    await expect(canvas).toBeInViewport({ ratio: 0.99 });
    const fits = () => page.locator('#scroller').evaluate(el =>
      [...el.querySelectorAll('.sheet')].every(sheet => Math.abs(sheet.offsetWidth - el.clientWidth) <= 1));
    await expect.poll(fits).toBe(true);
    await showRehearsalMenu(page);
    await page.locator('#rotate').click();
    await page.keyboard.press('Escape');
    await expect.poll(() => canvas.evaluate(el => el.height > el.width)).toBe(true);
    await expect.poll(fits).toBe(true);
    await page.locator('#fit').click();
    await expect(canvas).toBeInViewport({ ratio: 0.99 });
    await expect(pageField(page)).toHaveValue('2');
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('whole page and full width keep the current page, with optional page snapping', async ({ browser }) => {
  const { page, context, errors } = await openPeer(browser, server.url);
  try {
    await upload(page);
    await turn(page, 2);
    const sheet = page.locator('.sheet').nth(1);
    const scroller = page.locator('#scroller');
    const paged = page.getByRole('button', { name: 'Seitenweise blättern' });
    const scroll = () => scroller.evaluate(el => { el.scrollTop = el.clientHeight * 1.7; });
    await page.locator('#larger').click();
    await page.getByRole('button', { name: 'Ganze Seite' }).click();
    await expect(sheet).toBeInViewport({ ratio: 0.99 });
    await page.setViewportSize({ width: 1280, height: 640 });
    await expect(sheet).toBeInViewport({ ratio: 0.99 });
    await expect(pageField(page)).toHaveValue('2');
    await scroll();
    await expect(sheet).not.toBeInViewport({ ratio: 0.5 });
    await paged.click();
    await expect(sheet).toBeInViewport({ ratio: 0.99 });
    await scroll();
    await expect(pageField(page)).toHaveValue('3');
    await expect(page.locator('.sheet').last()).toBeInViewport({ ratio: 0.99 });
    await page.keyboard.press('PageUp');
    await expect(pageField(page)).toHaveValue('2');
    await page.keyboard.press('Home');
    await scroller.hover();
    await page.mouse.wheel(0, 1500);
    await expect(pageField(page)).toHaveValue('2');
    await page.reload();
    await ready(page);
    await expect(paged).toHaveAttribute('aria-pressed', 'true');
    await expect(sheet).toBeInViewport({ ratio: 0.99 });
    await page.getByRole('button', { name: 'Volle Breite' }).click();
    expect((await sheet.boundingBox()).width).toBeGreaterThan(1240);
    const top = (await sheet.boundingBox()).y;
    await scroller.evaluate(el => { el.scrollTop += 100; });
    expect((await sheet.boundingBox()).y).toBeLessThan(top);
    await paged.click();
    await expect(scroller).toHaveCSS('scroll-snap-type', 'none');
    await expect(pageField(page)).toHaveValue('2');
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('trackpad momentum does not swallow the next swipe or flip extra pages', async ({ browser }) => {
  const { page, context, errors } = await openPeer(browser, server.url);
  try {
    await upload(page, longScore());
    await page.locator('#fit').click();
    await page.locator('#paged').click();
    const scroller = page.locator('#scroller');
    let time = 0;
    // Consecutive swipes can arrive before the previous one stops coasting.
    async function wheel(deltas, expected) {
      await scroller.evaluate((el, { deltas, time }) => {
        for (const deltaY of deltas) {
          const event = new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true });
          Object.defineProperty(event, 'timeStamp', { value: time += 20 });
          el.dispatchEvent(event);
        }
      }, { deltas, time });
      time += deltas.length * 20;
      await expect(pageField(page)).toHaveValue(String(expected), { timeout: 3000 });
      await expect(page.locator('.sheet').nth(expected - 1)).toBeInViewport({ ratio: 0.99 });
    }
    const swipe = [4, 18, 46, 90, 75, 58, 46, 33, 25, 21, 17, 15, 13, 9, 7, 5, 3, 2, 1, 1];
    for (const target of [2, 3, 4, 5]) await wheel(swipe, target);
    await wheel([-12], 4);
    await wheel([12], 5);
    await wheel(Array(15).fill(10), 6);
    await wheel(Array.from({ length: 20 }, (_, i) => 4 + i % 2), 7);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('only the same score follows, with personal opt-out, late join and remembered voice', async ({ browser }) => {
  const peers = [];
  try {
    for (let i = 0; i < 3; i++) peers.push(await openPeer(browser, server.url));
    const [host, guitar, vocal] = peers.map(peer => peer.page);
    await takeLead(host);
    const pdf = await readFile(fixture);
    const picture = await png(host);
    const batch = async title => {
      await host.locator('#file').setInputFiles([
        { name: title + ' - Guitar.pdf', mimeType: 'application/pdf', buffer: pdf },
        { name: title + ' - Vocals.pdf', mimeType: 'application/pdf', buffer: Buffer.concat([pdf, Buffer.from(' ')]) },
        { name: title + ' - Solo.png', mimeType: 'image/png', buffer: picture },
      ]);
      await expect(host.locator('#document-name')).toHaveText(title + ' - Guitar.pdf');
    };
    await batch('Overture');
    for (const player of [guitar, vocal]) {
      await expect(player.locator('#voice')).toHaveValue('');
      await expect(player.locator('.sheet')).toHaveCount(0);
    }
    await guitar.locator('#voice').selectOption({ label: 'Guitar' });
    await vocal.locator('#voice').selectOption({ label: 'Vocals' });
    await expect(vocal.locator('#total')).toHaveText('3');
    await turn(host, 2);
    await expect(pageField(guitar)).toHaveValue('1');
    await showRehearsalMenu(host);
    await host.locator('#mode').selectOption('part');
    await expect(pageField(guitar)).toHaveValue('2');
    await expect(pageField(vocal)).toHaveValue('1');
    await turn(host, 3);
    await expect(pageField(guitar)).toHaveValue('3');
    await expect(pageField(vocal)).toHaveValue('1');
    await showRehearsalMenu(vocal);
    await expect(vocal.locator('#follow')).toBeHidden();
    await showRehearsalMenu(guitar);
    await guitar.locator('#follow').uncheck();
    await turn(host, 2);
    const watching = await openPeer(browser, server.url);
    peers.push(watching);
    await watching.page.locator('#voice').selectOption({ label: 'Guitar' });
    await expect(pageField(watching.page)).toHaveValue('2');
    await expect(pageField(guitar)).toHaveValue('3');
    await guitar.reload();
    await ready(guitar);
    await expect(guitar.locator('#follow')).not.toBeChecked();
    await expect(pageField(guitar)).toHaveValue('3');
    await showRehearsalMenu(guitar);
    await guitar.locator('#follow').check();
    await expect(pageField(guitar)).toHaveValue('2');
    await expect(pageField(vocal)).toHaveValue('1');
    await vocal.locator('#voice').selectOption({ label: 'Solo' });
    await expect(vocal.locator('#total')).toHaveText('1');
    await expect(pageField(vocal)).toHaveValue('1');
    await showRehearsalMenu(vocal);
    await vocal.locator('#voice').selectOption({ label: 'Vocals' });
    await expect(pageField(vocal)).toHaveValue('1');
    // A free scroll within a page uses a page-relative offset on different screen sizes.
    await host.locator('#scroller').evaluate(el => {
      const sheet = document.querySelectorAll('.sheet')[1];
      el.scrollTop = sheet.offsetTop + sheet.offsetHeight * 0.35;
    });
    await expect.poll(() => guitar.locator('#scroller').evaluate(el => {
      const sheet = document.querySelectorAll('.sheet')[1];
      return Math.round((el.scrollTop - sheet.offsetTop) / sheet.offsetHeight * 100);
    })).toBe(35);
    const late = await openPeer(browser, server.url);
    peers.push(late);
    await late.page.locator('#voice').selectOption({ label: 'Guitar' });
    await expect(pageField(late.page)).toHaveValue('2');
    await guitar.reload();
    await ready(guitar);
    await expect(guitar.locator('#document-name')).toHaveText('Overture - Guitar.pdf');
    await expect(pageField(guitar)).toHaveValue('2');
    await guitar.locator('#fit').click();
    await guitar.locator('#paged').click();
    await turn(host, 3);
    await expect(pageField(guitar)).toHaveValue('3');
    await expect(guitar.locator('.sheet').last()).toBeInViewport({ ratio: 0.99 });
    await expect(host.locator('#paged')).toHaveAttribute('aria-pressed', 'false');
    await expect(host.locator('#fit')).toHaveAccessibleName('Ganze Seite');
    await showRehearsalMenu(host);
    await host.locator('#mode').selectOption('self');
    await turn(host, 1);
    await batch('Finale');
    await expect(vocal.locator('#document-name')).toHaveText('Finale - Vocals.pdf');
    await expect(guitar.locator('#document-name')).toHaveText('Finale - Guitar.pdf');
    expect(peers.flatMap(peer => peer.errors)).toEqual([]);
  } finally {
    for (const peer of peers) await peer.context.close();
  }
});

test('a prepared setlist survives reload, can be reordered and opens the correct voices', async ({ browser }) => {
  const leader = await openPeer(browser, server.url);
  const player = await openPeer(browser, server.url);
  try {
    const pdf = await readFile(fixture);
    const { page: a } = leader;
    const { page: b } = player;
    const list = a.getByRole('dialog', { name: 'Stückliste' });
    const openList = async () => {
      await showRehearsalMenu(a);
      await a.getByRole('button', { name: 'Stückliste', exact: true }).click();
    };
    await openList();
    for (const title of ['Overture', 'Finale']) {
      await list.getByLabel('Titel (optional)').fill(title);
      await list.getByLabel('Noten und Stimmen eines Stücks').setInputFiles(['Guitar', 'Vocals'].map(voice => ({
        name: `${title} - ${voice}.pdf`, mimeType: 'application/pdf', buffer: pdf,
      })));
      await list.getByRole('button', { name: 'Zur Liste hinzufügen' }).click();
      await expect(list.getByRole('button', { name: `Stück öffnen: ${title}` })).toBeEnabled();
    }
    await expect(b.locator('canvas')).toHaveCount(0);
    await list.getByRole('button', { name: 'Finale nach oben' }).click();
    await expect(list.getByRole('listitem').first()).toContainText('Finale');
    await a.reload();
    await ready(a);
    await openList();
    await expect(list.getByRole('listitem').first()).toContainText('Finale');
    await list.getByRole('button', { name: 'Stück öffnen: Finale' }).click();
    await expect(list).toBeHidden();
    await b.locator('#voice').selectOption({ label: 'Vocals' });
    await expect(b.locator('#document-name')).toHaveText('Finale');
    await expect(b.locator('#document-name')).toHaveAttribute('title', 'Finale - Vocals.pdf');
    await expect(a.locator('#document-name')).toHaveText('Finale');
    await openList();
    await list.getByRole('button', { name: 'Stück öffnen: Overture' }).click();
    await expect(b.locator('#document-name')).toHaveAttribute('title', 'Overture - Vocals.pdf');
    await expect(a.locator('#document-name')).toHaveText('Overture');
    await openList();
    await list.getByRole('button', { name: 'Finale aus der Liste entfernen' }).click();
    await expect(list.getByRole('listitem')).toHaveCount(1);
    expect(leader.errors.concat(player.errors)).toEqual([]);
  } finally {
    await leader.context.close();
    await player.context.close();
  }
});

test('the invitation QR decodes to the join link and opens the current rehearsal', async ({ browser }) => {
  const lan = await startServer({ port: 0, host: '0.0.0.0' });
  const host = await openPeer(browser, lan.url.replace('0.0.0.0', '127.0.0.1'));
  let guest;
  try {
    const id = await upload(host.page);
    await showRehearsalMenu(host.page);
    await host.page.getByRole('button', { name: 'Einladen' }).click();
    const linkInput = host.page.getByLabel('Probenlink');
    await expect(linkInput).toHaveValue(/^http:\/\/[^/]+\/$/);
    const link = await linkInput.inputValue();
    const qr = host.page.getByAltText('QR-Code für den Probenbeitritt');
    const raster = await qr.evaluate(async img => {
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 350;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, 350, 350);
      ctx.drawImage(img, 0, 0, 350, 350);
      return [...ctx.getImageData(0, 0, 350, 350).data];
    });
    expect(decodeQR({ data: Uint8Array.from(raster), width: 350, height: 350 })).toBe(link);
    if (new URL(link).hostname !== '127.0.0.1') await expect(qr).toBeVisible();
    guest = await openPeer(browser, link);
    await shown(guest.page, id);
    await expect(host.page.locator('#connection')).toHaveText('2 verbunden');
    expect(host.errors.concat(guest.errors)).toEqual([]);
  } finally {
    await guest?.context.close();
    await host.context.close();
    await lan.close();
  }
});

test('personal strokes keep their page and survive rotation, a piece change and offline reload', async ({ browser }) => {
  const leader = await openPeer(browser, server.url, { viewport: { width: 360, height: 680 }, hasTouch: true });
  const guest = await openPeer(browser, server.url);
  const { page } = leader;
  try {
    const id = await upload(page);
    await shown(guest.page, id);
    await turn(page, 2);
    const layer = page.locator('.ink[data-page="2"]');
    const marks = layer.locator('path');
    const pen = page.getByRole('button', { name: 'Markieren' });
    await pen.click();
    await expect(pen).toHaveAttribute('aria-pressed', 'true');
    const area = await layer.boundingBox();
    await page.mouse.move(area.x + 45, area.y + 100);
    await page.mouse.down();
    await page.mouse.move(area.x + 130, area.y + 155, { steps: 6 });
    await page.mouse.up();
    await expect(page.getByRole('button', { name: 'Rückgängig' })).toBeEnabled();
    await expect(marks).toHaveCount(1);
    const stroke = await marks.first().getAttribute('d');
    expect(stroke).toContain(' L');
    await page.touchscreen.tap(area.x + 90, area.y + 165);
    await expect(marks).toHaveCount(2);
    await page.getByRole('button', { name: 'Rückgängig' }).click();
    await expect(marks).toHaveCount(1);
    await expect(guest.page.locator('.ink path')).toHaveCount(0);
    await pen.click();
    await showRehearsalMenu(page);
    await page.getByRole('button', { name: 'Ansicht drehen' }).click();
    await expect(layer.locator('g')).toHaveAttribute('transform', /rotate\(90\)/);
    await page.getByRole('button', { name: 'Vergrößern' }).click();
    await page.keyboard.press('Escape');
    await expect(marks).toHaveAttribute('d', stroke);
    await expect(pageField(page)).toHaveValue('2');

    await upload(page, await png(page), 'Scan.png', 'image/png');
    await expect(page.locator('.ink path')).toHaveCount(0);
    await pen.click();
    const picture = await page.locator('.ink[data-page="1"]').boundingBox();
    await page.touchscreen.tap(picture.x + 35, picture.y + 80);
    await expect(page.getByRole('button', { name: 'Rückgängig' })).toBeEnabled();
    const second = await upload(page, null, 'Renamed score.pdf');
    expect(second).not.toBe(id);
    await turn(page, 2);
    await expect(marks).toHaveAttribute('d', stroke);
    await server.close();
    server = null;
    expect((await page.reload()).fromServiceWorker()).toBe(true);
    await expect(page.locator('#connection')).toHaveText('Offline');
    await expect(pageField(page)).toHaveValue('2');
    await expect(marks).toHaveAttribute('d', stroke);
    expect(leader.errors.concat(guest.errors)).toEqual([]);
  } finally {
    await leader.context.close();
    await guest.context.close();
  }
});

test('individual pens and highlighter survive reload, one eraser swipe undoes as a group', async ({ browser }) => {
  const { page, context, errors } = await openPeer(browser, server.url, { viewport: { width: 360, height: 720 } });
  try {
    await upload(page);
    const button = name => page.getByRole('button', { name, exact: true });
    const layer = page.locator('.ink[data-page="1"]');
    const paths = layer.locator('path');
    const drag = async (x1, y1, x2, y2) => {
      const box = await layer.boundingBox();
      await page.mouse.move(box.x + x1 * box.width, box.y + y1 * box.height);
      await page.mouse.down();
      await page.mouse.move(box.x + x2 * box.width, box.y + y2 * box.height);
      await page.mouse.up();
    };
    await button('Ganze Seite').click();
    await button('Markieren').click();
    await drag(.2, .2, .8, .2);
    await button('Stift 2').click();
    await button('Farbe und Strichstärke').click();
    await button('Grün').click();
    await button('Dick').click();
    await page.keyboard.press('Escape');
    await drag(.2, .45, .8, .45);
    await button('Textmarker').click();
    await drag(.2, .7, .8, .7);
    await expect(paths).toHaveCount(3);
    await page.reload();
    await ready(page);
    await button('Markieren').click();
    await expect(paths).toHaveCount(3);
    await expect(paths.nth(0)).toHaveAttribute('stroke', '#b01d37');
    await expect(paths.nth(1)).toHaveAttribute('stroke', '#087953');
    const widths = await paths.evaluateAll(nodes => nodes.map(n => Number(n.getAttribute('stroke-width'))));
    expect(widths[0]).toBeLessThan(widths[1]);
    expect(widths[1]).toBeLessThan(widths[2]);
    await expect(paths.nth(2)).toHaveCSS('stroke-opacity', '0.48');
    await button('Stift 2').click();
    await button('Farbe und Strichstärke').click();
    await expect(button('Grün')).toHaveAttribute('aria-pressed', 'true');
    await expect(button('Dick')).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await showRehearsalMenu(page);
    await button('Ansicht drehen').click();
    await page.keyboard.press('Escape');
    await expect(layer.locator('g')).toHaveAttribute('transform', /rotate\(90\)/);
    await button('Radierer').click();
    // Both endpoints miss the strokes. The single move between them crosses two.
    await drag(.68, .5, .15, .5);
    await expect(paths).toHaveCount(1);
    await expect(paths.first()).toHaveAttribute('stroke', '#b01d37');
    await button('Rückgängig').click();
    await expect(paths).toHaveCount(3);
    await expect(paths.nth(2)).toHaveClass('marker');
    await button('Wiederholen').click();
    await expect(paths).toHaveCount(1);
    await page.keyboard.press('Control+z');
    await expect(paths).toHaveCount(3);
    await button('Stift 3').click();
    await drag(.1, .2, .1, .5);
    await expect(button('Wiederholen')).toBeDisabled();
    await expect(paths.nth(3)).toHaveAttribute('stroke', '#192127');
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('legacy strokes stay erasable by touch and edits remain on their own page offline', async ({ browser }) => {
  const { page, context, errors } = await openPeer(browser, server.url, { hasTouch: true });
  try {
    await upload(page);
    await page.evaluate(async () => {
      const { readDocument, editAnnotations } = await import('/assets/js/storage.js');
      const { fingerprint } = await readDocument();
      await editAnnotations(fingerprint, () => [1, 2].map(page => ({ page, data: 'M100 421 L500 421' })));
    });
    await page.reload();
    await ready(page);
    await page.locator('#fit').click();
    await page.locator('#pen').click();
    const first = page.locator('.ink[data-page="1"]');
    await expect(first.locator('path')).toHaveCSS('stroke', 'rgb(176, 29, 55)');
    await page.getByRole('button', { name: 'Radierer' }).click();
    await first.tap();
    await expect(first.locator('path')).toHaveCount(0);
    await server.close();
    server = null;
    expect((await page.reload()).fromServiceWorker()).toBe(true);
    await expect(page.locator('#connection')).toHaveText('Offline');
    await expect(page.locator('.ink[data-page="2"] path')).toHaveCount(1);
    await expect(first.locator('path')).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('an incoming share is private until confirmed, and can be discarded', async ({ browser }) => {
  const a = await openPeer(browser, server.url);
  const b = await openPeer(browser, server.url);
  try {
    const manifest = await (await a.page.request.get(server.url + '/manifest.webmanifest')).json();
    const target = manifest.share_target;
    expect(target.action).toBe('/share');
    expect(target.params.files[0].accept).toContain('application/pdf');
    const bytes = Array.from(await readFile(fixture));
    const share = async name => {
      await Promise.all([
        a.page.waitForURL('**/?share=*'),
        a.page.evaluate(({ bytes, name, target }) => {
          const form = document.createElement('form');
          form.method = target.method;
          form.enctype = target.enctype;
          form.action = target.action;
          const input = document.createElement('input');
          input.type = 'file';
          input.name = target.params.files[0].name;
          const data = new DataTransfer();
          data.items.add(new File([new Uint8Array(bytes)], name, { type: 'application/pdf' }));
          input.files = data.files;
          form.append(input);
          document.body.append(form);
          form.submit();
        }, { bytes, name, target }),
      ]);
      await expect(a.page.locator('#incoming-name')).toHaveText(name);
    };
    await share('Draft.pdf');
    await expect(b.page.locator('canvas')).toHaveCount(0);
    await a.page.getByRole('button', { name: 'Verwerfen' }).click();
    await expect(a.page.locator('#incoming')).toBeHidden();
    await share('Rehearsal.pdf');
    await a.page.reload();
    await expect(a.page.locator('#incoming-name')).toHaveText('Rehearsal.pdf');
    await a.page.getByRole('button', { name: 'Leiten und teilen' }).click();
    await expect(b.page.locator('#document-name')).toHaveText('Rehearsal.pdf');
    await expect(a.page.locator('#incoming')).toBeHidden();
    await expect.poll(() => a.page.evaluate(async () => (await (await caches.open('tuttipad-inbox')).keys()).length)).toBe(0);
    expect(a.errors.concat(b.errors)).toEqual([]);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

test('a failed download can be retried and the last readable part survives loss of the server', async ({ browser }) => {
  let interrupt = false;
  const proxy = await documentProxy(server.url, (_response, client) => {
    if (interrupt) client.writeHead(503).end('Could not read the file.');
  });
  const host = await openPeer(browser, server.url);
  const player = await openPeer(browser, proxy.url);
  try {
    const first = await upload(host.page);
    await shown(player.page, first);
    interrupt = true;
    // Each failure must require new content. Renaming a cached PDF skips the network.
    const pdf = await readFile(fixture);
    const next = await upload(host.page, Buffer.concat([pdf, Buffer.from(' ')]), 'Finale.pdf');
    await expect(player.page.locator('#retry')).toBeVisible();
    await expect(player.page.locator('#message')).toHaveText('Lesefehler.');
    interrupt = false;
    await player.page.getByRole('button', { name: 'Erneut laden' }).click();
    await shown(player.page, next);
    interrupt = true;
    await upload(host.page, Buffer.concat([pdf, Buffer.from('  ')]), 'Encore.pdf');
    await expect(player.page.locator('#retry')).toBeVisible();
    await server.close();
    server = null;
    await expect(player.page.locator('#connection')).toHaveText('Offline');
    await shown(player.page, next);
    await expect(player.page.locator('#document-name')).toHaveText('Finale.pdf');
  } finally {
    await host.context.close();
    await player.context.close();
    await proxy.close();
  }
});
