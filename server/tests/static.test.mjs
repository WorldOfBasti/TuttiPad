import assert from 'node:assert/strict';
import test from 'node:test';
import { startServer } from '../src/server.mjs';

test('the server serves static files only from web/public', async t => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  for (const path of ['/', '/sw.js', '/precache.json', '/assets/js/app.js', '/assets/vendor/pdf.worker.mjs']) {
    const response = await fetch(server.url + path, { method: 'HEAD' });
    assert.equal(response.status, 200, path);
  }
  for (const path of ['/package.json', '/src/server.mjs', '/scripts/prepare.mjs', '/tests/precache.test.mjs', '/e2e/fixtures/demo.pdf']) {
    const response = await fetch(server.url + path, { method: 'HEAD' });
    assert.equal(response.status, 404, path);
  }
});
