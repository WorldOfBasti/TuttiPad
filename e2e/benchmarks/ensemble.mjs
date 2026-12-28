import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { startServer } from '../../server/src/server.mjs';
import { openPeer, ready, takeLead, showRehearsalMenu } from '../helpers/browser.js';

// One physical client, even when the real Mango serves every browser context.
const target = process.argv[2];
const router = target === '--router';
const localGo = target === '--router-local';
const countList = (process.argv[3] || (router ? '2,5' : '2,5,10,20,30')).split(',').map(Number);
const runs = Number(process.argv[4] || 1);
assert.ok(!target || router || localGo, 'Unknown test target');
assert.ok(countList.every((n,i) => Number.isInteger(n) && n >= 2 && n <= 30 && (!i || n > countList[i-1])));
assert.ok(Number.isInteger(runs) && runs >= 1 && runs <= 3);
const url = router ? 'http://192.168.8.1:4173' : localGo ? 'http://127.0.0.1:4174' : null;
if (url) {
  const status = await fetch(url + '/api/status', { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal((await status.json()).readyForTest, true, 'Only run tests in an empty rehearsal or with the original startup file.');
}
const browser = await chromium.launch();
const server = url ? { url } : await startServer({ port: 0 });
const peers = [];
const report = {
  started: new Date().toISOString(), node: process.version, chromium: browser.version(),
  server: router ? 'Mango USB' : localGo ? 'Go local' : 'Node local',
  network: router ? 'Mango LAN' : 'loopback', physicalDevices: 1,
  wirelessTest: router ? null : false, multiDeviceWiFiTest: false, completed: false, stages: [],
};
const elapsed = start => Math.round(performance.now() - start);
const all = fn => Promise.all(peers.map(({ page }) => fn(page)));

async function waitForPage(number) {
  await all(async page => {
    const handle = await page.waitForFunction(target => {
      const canvas = document.querySelector(`canvas[data-page="${target}"]`);
      if (!canvas || document.querySelector('#page').value !== String(target)) return false;
      const area = document.querySelector('#scroller').getBoundingClientRect();
      const rect = canvas.getBoundingClientRect();
      return rect.top < area.bottom && rect.bottom > area.top;
    }, number, { timeout: 10000 });
    await handle.dispose();
  });
}

async function runStage(count, run) {
  console.log(`Connecting ${count} local browser contexts including the leader…`);
  const added = count - peers.length;
  const joinStart = performance.now();
  // Limit concurrent installation of PDF.js and the service worker.
  while (peers.length < count) {
    const group = Array.from({ length: Math.min(3, count - peers.length) },
      () => openPeer(browser, server.url, { viewport: { width: 768, height: 900 } }));
    peers.push(...await Promise.all(group));
  }
  const lead = peers[0].page;
  const connected = `${count} verbunden`;
  await all(page => expect(page.locator('#connection')).toHaveText(connected));
  const joinMs = elapsed(joinStart);
  if (!report.stages.length) {
    await takeLead(lead);
    if (url) {
      const invite = await (await lead.request.get(url + '/api/invite')).json();
      assert.equal(invite.link, url + '/');
      assert.match(invite.qr, /^data:image\/svg\+xml/);
    }
  }
  if (url && !report.stages.length) {
    // Let the built-in demo finish before choosing the first file. Even loading
    // the same PDF again must assign a new id and complete its own upload.
    await expect(lead.locator('#document-name')).toHaveText('demo-1MiB.pdf', { timeout: 30000 });
    await expect(lead.locator('#document')).toHaveAttribute('data-id', /.+/, { timeout: 30000 });
  }
  if (report.stages.length || url) {
    // Let late arrivals finish the previous document before timing the next upload.
    const active = await lead.locator('#document').getAttribute('data-id');
    await all(page => expect(page.locator('#document')).toHaveAttribute('data-id', active, { timeout: 30000 }));
    await waitForPage(1);
  }

  const loadMs = {}, uploadMs = {};
  for (const mib of (run % 2 ? [1, 5] : [5, 1])) {
    const file = new URL(`../fixtures/demo-${mib}MiB.pdf`, import.meta.url);
    const previous = await lead.locator('#document').getAttribute('data-id');
    await expect(lead.locator('#file')).toBeEnabled();
    const start = performance.now();
    const [response] = await Promise.all([
      lead.waitForResponse(r => r.url().endsWith('/api/document') && r.request().method() === 'POST',
        { timeout: router ? 120000 : 30000 }),
      lead.locator('#file').setInputFiles(fileURLToPath(file)),
    ]);
    uploadMs[mib] = elapsed(start);
    assert.equal(response.status(), 204, 'Upload was not acknowledged');
    const ids = await all(async page => {
      const result = await page.waitForFunction(old => {
        const id = document.querySelector('#document').dataset.id;
        return id && id !== old && id;
      }, previous, { timeout: router ? 120000 : 30000 });
      const id = await result.jsonValue();
      await result.dispose();
      return id;
    });
    assert.equal(new Set(ids).size, 1, 'Clients opened different documents');
    await waitForPage(1);
    loadMs[mib] = elapsed(start);
    await all(page => expect(page.locator('#document-name')).toHaveText(`demo-${mib}MiB.pdf`));
  }

  await showRehearsalMenu(lead);
  await lead.locator('#mode').selectOption('part');
  await Promise.all(peers.slice(1).map(({ page }) => expect(page.locator('#follow-option')).toHaveJSProperty('hidden', false)));
  const turnsMs = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    await lead.locator(i % 2 ? '#previous' : '#next').click();
    await waitForPage(i % 2 ? 1 : 2);
    turnsMs.push(elapsed(start));
  }
  const last = peers.at(-1).page;
  const current = await lead.locator('#document').getAttribute('data-id');
  const rejoinStart = performance.now();
  await last.reload();
  await ready(last);
  await expect(last.locator('#document')).toHaveAttribute('data-id', current, { timeout: 30000 });
  await all(page => expect(page.locator('#connection')).toHaveText(connected));
  await waitForPage(1);
  const rejoinMs = elapsed(rejoinStart);
  await all(page => expect(page.locator('#error')).toBeHidden());
  assert.deepEqual(peers.flatMap(p => [...p.errors, ...p.external]), []);
  const sorted = [...turnsMs].sort((a, b) => a - b);
  const p95Ms = sorted[Math.ceil(sorted.length * 0.95) - 1];
  report.stages.push({ count, run, added, joinMs, uploadMs, loadMs, turnsMs, p95Ms, maxMs: sorted.at(-1), rejoined: true, rejoinMs });
  console.log(`${count} clients, 1/5 MiB PDFs in ${loadMs[1]}/${loadMs[5]} ms, 20 page turns, p95 ${p95Ms} ms`);
}

try {
  console.log(`${report.server}. All browsers run on one computer. This test does not measure Wi-Fi device capacity.`);
  for (const count of countList) {
    for (let run = 1; run <= runs; run++) await runStage(count, run);
  }
  report.completed = true;
} finally {
  await browser.close();
  await server.close?.();
  await mkdir('evidence', { recursive: true });
  const path = `evidence/ensemble-${report.started.replace(/[:.]/g, '-')}.json`;
  await writeFile(path, JSON.stringify(report, null, 2) + '\n');
  console.log(`Saved measurements for completed stages to ${path}`);
}
