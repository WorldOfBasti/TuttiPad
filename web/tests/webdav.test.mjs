import assert from 'node:assert/strict';
import test from 'node:test';
import { maxFileBytes } from '../public/assets/js/server-errors.js';
import { listFolder, normalizeRoot, pdfBytes, readPDF } from '../public/assets/js/webdav.js';

test('DAV roots preserve subfolders and reject ambiguous paths, credentials and external HTTP', () => {
  assert.equal(normalizeRoot(' https://DAV.example:443/Äpfel & Birnen '), 'https://dav.example/%C3%84pfel%20&%20Birnen/');
  assert.equal(normalizeRoot('http://192.168.8.1:18473/Noten/'), 'http://192.168.8.1:18473/Noten/');
  for (const value of [
    'http://192.168.example.org', 'http://172.32.0.1/', 'http://example.org/', 'file:///scores', '/scores',
    'https://name:secret@dav.test/', 'https://dav.test?token=x', 'https://dav.test/#top', 'https://dav.test/share//x',
    'https://dav.test/one/../two', 'https://dav.test/%2E%2e/', 'https://dav.test/k%2fz', 'https://dav.test/k%5Cz',
  ]) assert.throws(() => normalizeRoot(value), Error, value);
});

test('ordinary HTTP pages cannot sign in, share tokens require HTTPS and children stay under the root', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected request'); });
  const auth = { username: 'name', password: 'pass' };
  await assert.rejects(listFolder({ ...auth, url: 'https://dav.example' }, []), /HTTPS/);
  await assert.rejects(listFolder({ url: 'https://dav.example/public.php/dav/files/demo/' }, []), /HTTPS/);
  globalThis.isSecureContext = true;
  t.after(() => { delete globalThis.isSecureContext; });
  await assert.rejects(listFolder({ ...auth, url: 'http://192.168.8.1' }, []), /HTTPS/);
  for (const path of ['s/demo', 'public.php/dav/files/demo/', '%70ublic.php/webdav/']) {
    await assert.rejects(listFolder({ url: 'http://192.168.8.1/' + path }, []), /HTTPS/);
  }
  for (const name of ['../foo.pdf', 'a\\b.pdf', 'a%2fb.pdf', '.x.pdf']) {
    await assert.rejects(readPDF({ url: 'https://dav.example' }, [], name), /Dateipfad/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('WebDAV sends only explicit UTF-8 credentials and keeps requests under the selected folder', async t => {
  globalThis.isSecureContext = true;
  t.after(() => { delete globalThis.isSecureContext; });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url: url.href, ...options });
    return new Response('private response', { status: 401 });
  });
  const source = { url: 'https://dav.example/public.php/dav/files/share/', username: 'Müller', password: 'Ä:🌍' };
  await assert.rejects(listFolder(source, ['Big Band']), { status: 401 });
  await assert.rejects(readPDF(source, ['Big Band'], '#2 & 50%.PDF'), { status: 401 });
  const [list, pdf] = requests;
  assert.equal(list.method, 'PROPFIND');
  assert.equal(list.headers.Depth, '1');
  assert.equal(list.headers['X-Requested-With'], 'XMLHttpRequest');
  assert.equal(list.url, source.url + 'Big%20Band/');
  assert.equal(pdf.method, 'GET');
  assert.equal(pdf.url, list.url + '%232%20%26%2050%25.PDF');
  for (const request of requests) {
    assert.equal(request.headers.Authorization, 'Basic ' + Buffer.from('Müller:Ä:🌍').toString('base64'));
    assert.equal(request.credentials, 'omit');
    assert.equal(request.redirect, 'error');
    assert.equal(request.referrerPolicy, 'no-referrer');
    assert.equal(request.cache, 'no-store');
  }
});

test('a sign-in page with HTTP 200 is never passed on to the rehearsal', async t => {
  const source = { url: 'https://dav.example/' };
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('<html>Sign in</html>'));
  await assert.rejects(readPDF(source, [], 'music.pdf'), /keine PDF/);
  fetch.mock.mockImplementation(async () => new Response('%PDF-1.6\n'));
  assert.equal(new TextDecoder().decode(await readPDF(source, [], 'music.pdf')), '%PDF-1.6\n');
});

test('PDF reads enforce the limit even when the size is unknown or wrong', async () => {
  const body = new Uint8Array([1, 2, 3]);
  assert.deepEqual(await pdfBytes(new Response(body)), body.buffer);
  await assert.rejects(pdfBytes(new Response(body, { headers: { 'Content-Length': '5' } })), /Unvollständig/);
  await assert.rejects(pdfBytes(new Response(body, { headers: { 'Content-Length': String(maxFileBytes + 1) } })), /10 MiB/);
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(maxFileBytes));
      controller.enqueue(body);
    },
    cancel() { cancelled = true; },
  });
  await assert.rejects(pdfBytes(new Response(stream)), /10 MiB/);
  assert.equal(cancelled, true);
});
