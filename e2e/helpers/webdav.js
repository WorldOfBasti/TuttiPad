import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';

export const webDAVUser = { username: 'Jörg', password: 'Pröbe:✓' };
export const webDAVFile = 'Grüße #2 & 50%.pdf';
const basic = 'Basic ' + Buffer.from(webDAVUser.username + ':' + webDAVUser.password).toString('base64');
const shared = '/dav/public.php/dav/files/demoToken/';
const band = 'Big%20Band/';
const score = encodeURIComponent(webDAVFile);

function entry(href, collection = false, year = 2024) {
  return `<d:response><d:href>${href}</d:href><d:propstat><d:prop>
    <d:resourcetype>${collection ? '<d:collection/>' : ''}</d:resourcetype>
    <d:getlastmodified>${new Date(Date.UTC(year, 0, 1)).toUTCString()}</d:getlastmodified>
  </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

function listing(root, path) {
  // Some DAV servers mark collections by resourcetype alone.
  const children = path === root ? [
    entry(root + 'Zugabe.pdf', false, 2025),
    entry(root + 'Big%20Band', true),
    entry(root + 'Adagio.pdf'),
    entry(root + 'Notes.txt'),
    entry('https://127.0.0.1:1' + root + 'Foreign.pdf'),
    entry(root + '../Escape.pdf'),
    entry(root + 'Nested%2FSecret.pdf'),
  ] : [entry(path + score)];
  return `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${entry(path, true)}${children.join('')}</d:multistatus>`;
}

export async function startWebDAV({ tls, origin = '*', sharePassword } = {}) {
  const pdf = await readFile(new URL('../fixtures/demo-1MiB.pdf', import.meta.url));
  const requests = [];
  function handle(req, res) {
    const { method, headers, url: path } = req;
    const authorized = headers.authorization === basic;
    requests.push({ method, path, depth: headers.depth, origin: headers.origin,
      authorization: Boolean(headers.authorization), authorized });
    req.resume();
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'PROPFIND, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Depth, Content-Type, X-Requested-With');
    if (method === 'OPTIONS') return res.writeHead(204).end();
    if (path === '/dav/slow/') return;
    if (path === '/dav/unsupported/') return res.writeHead(405).end();
    if (path === '/dav/redirect/') return res.writeHead(302, { Location: '/dav/' }).end();
    const xml = { 'Content-Type': 'application/xml; charset=utf-8' };
    if (path === '/dav/invalid/') return res.writeHead(207, xml).end('<broken>');
    const privateRoot = path.startsWith('/dav/private/');
    if (privateRoot && !authorized)
      return res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Probe", charset="UTF-8"' }).end();
    if (path.startsWith(shared)) {
      if (method === 'PROPFIND' && headers['x-requested-with'] !== 'XMLHttpRequest') return res.writeHead(401).end();
      const expected = sharePassword ? 'Basic ' + Buffer.from('anonymous:' + sharePassword).toString('base64') : undefined;
      if (headers.authorization !== expected) return res.writeHead(401).end();
    }
    const root = privateRoot ? '/dav/private/' : path.startsWith(shared) ? shared : '/dav/';
    if (method === 'PROPFIND' && [root, root + band].includes(path)) {
      if (headers.depth !== '1') return res.writeHead(400).end();
      return res.writeHead(207, xml).end(listing(root, path));
    }
    if (method === 'GET' && ['Adagio.pdf', 'Zugabe.pdf', band + score].some(file => path === root + file)) {
      res.setHeader('Content-Type', 'application/pdf');
      if (path.endsWith(score)) {
        res.write(pdf.subarray(0, 512)); // Chunked, without Content-Length.
        return res.end(pdf.subarray(512));
      }
      return res.end(pdf);
    }
    res.writeHead(404).end();
  }
  const server = tls ? https.createServer(tls, handle) : http.createServer(handle);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    url: `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}/dav/`,
    requests,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}
