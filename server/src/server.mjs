import http from 'node:http';
import https from 'node:https';
import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import encodeQR from 'qr';
import { createSession } from './session.mjs';

const root = fileURLToPath(new URL('../../web/public/', import.meta.url));
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
};

const isLoopback = host => host === 'localhost' || host === '[::1]' || /^127\.(\d{1,3}\.){2}\d{1,3}$/.test(host);

export async function startServer({ port = 4173, host = '127.0.0.1', tls, appUrl } = {}) {
  const session = createSession(Boolean(tls));
  const certificate = tls && new X509Certificate(tls.cert);
  const configuredOrigin = appUrl && new URL(appUrl).origin;

  function invitation(req, url) {
    const protocol = tls || url.searchParams.has('https') ? 'https:' : 'http:';
    const address = new URL('/', configuredOrigin || `${protocol}//${req.headers.host || 'localhost'}`);
    if (!appUrl && isLoopback(address.hostname) && host === '0.0.0.0') {
      const local = Object.values(networkInterfaces()).flat().find(item =>
        item.family === 'IPv4' && !item.internal && (!certificate || certificate.checkIP(item.address)));
      if (local) address.hostname = local.address;
    }
    const link = address.href;
    return {
      link,
      localOnly: isLoopback(address.hostname),
      qr: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(encodeQR(link, 'svg', { border: 4 })),
    };
  }

  const handler = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/api/invite') {
        const body = JSON.stringify(invitation(req, url));
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
        return;
      }
      if (req.method === 'POST' && ['/share', '/teilen'].includes(url.pathname)) {
        req.resume();
        res.writeHead(303, { Location: '/?share=error' }).end();
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        await session.handle(req, res, url);
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end('GET/HEAD only');
        return;
      }
      const pathname = decodeURIComponent(url.pathname);
      const path = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
      if (!path.startsWith(root.endsWith(sep) ? root : root + sep)) {
        res.writeHead(403).end();
        return;
      }
      let bytes;
      try {
        bytes = await readFile(path);
      } catch {
        res.writeHead(404).end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': mime[extname(path)] || 'application/octet-stream' });
      res.end(req.method === 'HEAD' ? undefined : bytes);
    } catch (error) {
      if (!res.headersSent) res.writeHead(error.status || 400).end(error.message);
      else res.destroy();
    }
  };

  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, host, ok);
  });
  return {
    url: `${tls ? 'https' : 'http'}://${host}:${server.address().port}`,
    close: () =>
      new Promise((ok, fail) => {
        session.close();
        server.closeAllConnections();
        server.close((error) => (error ? fail(error) : ok()));
      }),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  if (Boolean(process.env.TLS_CERT) !== Boolean(process.env.TLS_KEY))
    throw new Error('Set both TLS_CERT and TLS_KEY to enable HTTPS.');
  const tls =
    process.env.TLS_CERT && process.env.TLS_KEY
      ? {
          cert: await readFile(process.env.TLS_CERT),
          key: await readFile(process.env.TLS_KEY),
        }
      : undefined;
  const port = Number(process.env.PORT || 4173);
  await startServer({ port, host: process.env.HOST || '0.0.0.0', tls, appUrl: process.env.APP_URL });
  const protocol = tls ? 'https' : 'http';
  const certificate = tls && new X509Certificate(tls.cert);
  if (!certificate || certificate.checkIP('127.0.0.1'))
    console.log(`Local: ${protocol}://127.0.0.1:${port}`);
  if (process.env.APP_URL) console.log(`App URL: ${process.env.APP_URL}`);
  for (const address of Object.values(networkInterfaces()).flat()) {
    if (
      address.family === 'IPv4' &&
      !address.internal &&
      (!certificate || certificate.checkIP(address.address))
    )
      console.log(`LAN: ${protocol}://${address.address}:${port}`);
  }
  if (tls && !process.env.APP_URL)
    console.log('For a fixed domain, set APP_URL in .env to its HTTPS URL.');
  if (!tls) console.log('Configure HTTPS in .env to let phones reopen the app offline.');
}
