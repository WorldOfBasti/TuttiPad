// Two passive views log reconnects without polling the router during the break.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';
import { giveUpLead, openPeer, showRehearsalMenu, takeLead } from '../../e2e/helpers/browser.js';

const local = process.argv[2] === '--local';
assert.ok(local || process.argv[2] === '--router', 'Specify --router or --local.');
const url = local ? 'http://127.0.0.1:4174/' : 'http://192.168.8.1:4173/';
const seconds = Number(process.argv[3] || 600);
assert.ok(Number.isInteger(seconds) && seconds >= 2 && seconds <= 3600);
const before = await fetch(url + 'api/status', { redirect: 'error', signal: AbortSignal.timeout(5000) });
assert.ok((await before.json()).readyForTest, 'Close other tabs and use the original startup file.');

const browser = await chromium.launch();
const log = { url, seconds, started: new Date().toISOString(), changes: [], reconnects: [0, 0], turnMs: null };
try {
  const peers = await Promise.all([openPeer(browser, url), openPeer(browser, url)]);
  const [lead, other] = peers.map(p => p.page);
  for (const [view, { page }] of peers.entries()) {
    await expect(page.locator('#connection')).toHaveText('2 verbunden');
    await expect(page.locator('#document-name')).toHaveText('demo-1MiB.pdf');
    await expect(page.locator('#document')).toHaveAttribute('data-id', /.+/);
    await expect(page.locator('canvas[data-page="1"]')).toBeVisible();
    await page.exposeFunction('recordConnection', state => {
      log.changes.push({ view, time: new Date().toISOString(), state });
    });
    await page.evaluate(() => {
      const field = document.querySelector('#connection');
      let last = field.textContent;
      new MutationObserver(() => {
        if (field.textContent === last) return;
        last = field.textContent;
        window.recordConnection(last);
      }).observe(field, { childList: true, subtree: true, characterData: true });
    });
    page.on('request', req => {
      if (req.url().startsWith(url + 'api/events')) log.reconnects[view]++;
    });
  }
  const id = await lead.locator('#document').getAttribute('data-id');
  log.idleStart = new Date().toISOString();
  console.log(`Two clients ready. Waiting ${seconds} seconds without interaction.`);
  await wait(seconds * 1000);
  log.idleEnd = new Date().toISOString();
  // Never take over when another participant has joined during the break.
  const after = await fetch(url + 'api/status', { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal((await after.json()).clients, 2, 'Client count changed. Skipping the page turn.');
  for (const { page } of peers) {
    await expect(page.locator('#connection')).toHaveText('2 verbunden');
    await expect(page.locator('#document')).toHaveAttribute('data-id', id);
  }
  await takeLead(lead);
  await showRehearsalMenu(lead);
  await lead.locator('#mode').selectOption('part');
  await expect(other.locator('#follow-option')).toHaveJSProperty('hidden', false);
  const start = performance.now();
  await lead.locator('#next').click();
  await expect(other.locator('#page')).toHaveValue('2');
  await expect(other.locator('canvas[data-page="2"]')).toBeVisible();
  log.turnMs = Math.round(performance.now() - start);
  await lead.locator('#previous').click();
  await expect(other.locator('#page')).toHaveValue('1');
  await giveUpLead(lead);
  assert.deepEqual(log.reconnects, [0, 0], 'At least one client reconnected.');
  assert.deepEqual(log.changes, [], 'The connection indicator changed.');
} finally {
  await mkdir('evidence', { recursive: true });
  const path = `evidence/mango-idle-${log.started.replace(/[:.]/g, '-')}.json`;
  await writeFile(path, JSON.stringify(log, null, 2) + '\n');
  console.log(`Results saved to ${path}`);
  await browser.close();
}
