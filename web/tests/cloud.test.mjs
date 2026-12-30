import assert from 'node:assert/strict';
import test from 'node:test';
import { listCloudFolder, LoginExpired, readCloudPDF } from '../public/assets/js/cloud.js';
import { maxFileBytes } from '../public/assets/js/server-errors.js';

const session = { token: 'test-token', expires: Date.now() + 60000 };
const signal = new AbortController().signal;
const file = { id: 'item!23', name: 'Score.pdf' };

test('Drive follows empty pages, keeps duplicate names distinct and never sends the token in a URL', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: new URL(url), options });
    if (calls.length === 1) return Response.json({ files: [], nextPageToken: 'next+&' });
    return Response.json({
      files: ['a', 'b'].map(id => ({ id, name: 'Tune.pdf', mimeType: 'application/pdf' })),
    });
  });
  const result = await listCloudFolder('google', session, 'start-folder', signal);
  assert.deepEqual(result.map(item => item.id), ['a', 'b']);
  assert.equal(calls[1].url.searchParams.get('pageToken'), 'next+&');
  for (const { url, options } of calls) {
    assert.equal(url.origin, 'https://www.googleapis.com');
    assert.match(url.searchParams.get('q'), /'start-folder' in parents/);
    assert.ok(!url.href.includes(session.token));
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.cache, 'no-store');
  }
});

test('Graph pagination stays on Graph even if a link points back to the rehearsal', async t => {
  const next = 'https://graph.microsoft.com/v1.0/me/drive/root/children?$skiptoken=another';
  const fetch = t.mock.method(globalThis, 'fetch', async url => Response.json({
    value: [], '@odata.nextLink': url.href === next ? 'https://tuttipad.de/private' : next,
  }));
  await assert.rejects(listCloudFolder('onedrive', session, 'root', signal), /Ungültige Antwort/);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(fetch.mock.calls[1].arguments[0].href, next);
  await assert.rejects(listCloudFolder('google', session, "id' or 'other", signal), /Ungültige Antwort/);
  assert.equal(fetch.mock.callCount(), 2);
});

test('expired access, non-PDF files and oversized metadata stop before a download', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected request'); });
  const expired = { ...session, expires: 0 };
  await assert.rejects(readCloudPDF('onedrive', expired, file, signal), LoginExpired);
  await assert.rejects(listCloudFolder('google', expired, 'root', signal), LoginExpired);
  for (const provider of ['google', 'onedrive', 'dropbox']) {
    await assert.rejects(readCloudPDF(provider, session, { ...file, name: 'x.txt' }, signal), /PDF/);
    await assert.rejects(readCloudPDF(provider, session, { ...file, size: maxFileBytes + 1 }, signal), /10 MiB/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('direct links reject foreign hosts, HTTP and embedded credentials', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    '@microsoft.graph.downloadUrl': 'https://tuttipad.de/api/document?private',
  }));
  await assert.rejects(readCloudPDF('onedrive', session, file, signal), /Ungültige Antwort/);
  for (const link of [
    'https://dropboxusercontent.com.example.org/page', 'https://tuttipad.de/path',
    'http://dl.dropboxusercontent.com/link', 'https://user@dl.dropboxusercontent.com/link',
    'http://192.168.8.1:4173/api/role',
  ]) await assert.rejects(readCloudPDF('dropbox', null, { ...file, link }, signal), /Ungültige Antwort/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('a Dropbox download cannot exceed the PDF limit or follow a redirect', async t => {
  const link = 'https://dl.dropboxusercontent.com/file';
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    new Response('body', { headers: { 'Content-Length': String(maxFileBytes + 1) } }));
  await assert.rejects(readCloudPDF('dropbox', null, { ...file, link }, signal), /10 MiB/);
  const options = fetch.mock.calls[0].arguments[1];
  assert.deepEqual(options.headers, {});
  assert.equal(options.redirect, 'error');
  assert.equal(options.credentials, 'omit');
});
