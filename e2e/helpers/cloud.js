import http from 'node:http';
import https from 'node:https';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { expect } from '@playwright/test';
import { lanTLS, startServer } from './backend.js';
import { fixture } from './browser.js';

const clients = { google: 'public-google', dropbox: 'public-dropbox', onedrive: 'public-microsoft' };
export const pdf = await readFile(fixture);
export const mango = 'http://192.168.8.1:4173';
export const name = 'Noten #2.pdf';
const googleScope = 'https://www.googleapis.com/auth/drive.readonly';
const graphScope = 'https://graph.microsoft.com/Files.Read';

// Capture real HTTP traffic at the rehearsal endpoint, including service worker
// requests, popup navigations, headers and upload bodies. Only forward to loopback.
export async function rehearsal({ router = false, config = clients } = {}) {
  const app = await startServer({ port: 0 });
  const tls = !router && await lanTLS();
  const requests = [];
  function handle(req, res) {
    const record = { method: req.method, url: req.url, headers: req.headers, chunks: [] };
    requests.push(record);
    req.on('data', chunk => record.chunks.push(chunk));
    const { pathname, search } = new URL(req.url, app.url);
    if (!router && pathname === '/assets/vendor/cloud.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(config));
      return;
    }
    // Map the simulated Mango origin and Host together for Go's same-origin check.
    const headers = { ...req.headers, host: new URL(app.url).host };
    if (router && headers.origin === mango) headers.origin = app.url;
    const upstream = http.request(app.url + pathname + search, { method: req.method, headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    res.on('close', () => upstream.destroy());
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  }
  const server = tls ? https.createServer(tls, handle) : http.createServer(handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = (tls ? 'https' : 'http') + '://127.0.0.1:' + server.address().port;
  return {
    url: router ? mango : address, proxy: router ? { server: address } : undefined, requests,
    verify(privateValues = []) {
      const traffic = requests.map(({ method, url, headers, chunks }) =>
        [method, url, JSON.stringify(headers), Buffer.concat(chunks).toString()].join(' ')).join('\n');
      expect(traffic).not.toMatch(/authorization|bearer |private-|dropboxusercontent|1drv\.com|googleapis|graph\.microsoft|code_verifier|[?&](code|state)=/i);
      for (const value of privateValues) expect(traffic).not.toContain(value);
      const uploads = requests.filter(r => r.headers['content-type'] === 'application/pdf');
      expect(uploads).toHaveLength(1);
      expect(uploads[0].headers['x-file-name']).toBe(encodeURIComponent(name));
      expect(Buffer.concat(uploads[0].chunks)).toEqual(pdf);
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await app.close();
    },
  };
}

const gis = `
  window.google = { accounts: { oauth2: {
    initTokenClient(options) {
      window.googleOptions = options;
      return { requestAccessToken() {
        if (window.cancelLogin) return options.error_callback({type: 'popup_closed'});
        options.callback({access_token:'private-google-token', expires_in:3600, scope:window.denyScope ? '' : options.scope});
      }};
    },
    hasGrantedAllScopes: (result, scope) => result.scope === scope
  }}};
`;
const chooser = `
  window.Dropbox = {
    isBrowserSupported: () => true,
    choose(options) {
      window.chooserOptions = options;
      if (window.cancelLogin) return options.cancel();
      options.success([{ name: '${name}', bytes: 1432, link: 'https://dl.dropboxusercontent.com/private-link' }]);
    }
  };
`;

// Substitute only provider origins. The app, OAuth code exchange, popup callback,
// browser storage, rendering and rehearsal protocol run unchanged.
export async function providers(context, origin) {
  const cloud = { requests: [], secrets: [], status: 200 };
  const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization' };
  await context.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === origin) return route.continue();
    cloud.requests.push(url.href);
    const json = body => route.fulfill({ json: body, headers });
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (url.href === 'https://accounts.google.com/gsi/client')
      return route.fulfill({ contentType: 'text/javascript', body: gis });
    if (url.href === 'https://www.dropbox.com/static/api/2/dropins.js')
      return route.fulfill({ contentType: 'text/javascript', body: chooser });
    if (url.origin === 'https://login.microsoftonline.com') {
      if (url.pathname === '/common/oauth2/v2.0/authorize') {
        const params = Object.fromEntries(url.searchParams);
        expect(params).toMatchObject({
          client_id: clients.onedrive, response_type: 'code', response_mode: 'fragment', scope: graphScope,
          code_challenge_method: 'S256', redirect_uri: origin + '/onedrive.html',
        });
        expect(params.state.length).toBeGreaterThan(30);
        cloud.challenge = params.code_challenge;
        cloud.secrets.push(params.state, cloud.challenge);
        if (cloud.pending) return route.fulfill({ contentType: 'text/html', body: '<p>Sign in</p>' });
        const result = cloud.cancel ? 'error=access_denied' : 'code=private-code';
        const target = params.redirect_uri + '#' + result + '&state=' + params.state;
        return route.fulfill({ contentType: 'text/html', headers: { 'Cross-Origin-Opener-Policy': 'same-origin' },
          body: '<script>setTimeout(() => location.replace(' + JSON.stringify(target) + '), 650)</script>' });
      }
      expect(url.pathname).toBe('/common/oauth2/v2.0/token');
      const body = Object.fromEntries(new URLSearchParams(req.postData()));
      expect(body).toEqual({ grant_type: 'authorization_code', client_id: clients.onedrive, code: 'private-code',
        code_verifier: expect.any(String), redirect_uri: origin + '/onedrive.html', scope: graphScope });
      expect(createHash('sha256').update(body.code_verifier).digest('base64url')).toBe(cloud.challenge);
      cloud.secrets.push(body.code_verifier);
      return json({ token_type: 'Bearer', access_token: 'private-ms-token', scope: 'Files.Read', expires_in: 3600 });
    }
    expect(req.method()).toBe('GET');
    const google = url.origin === 'https://www.googleapis.com';
    const graph = url.origin === 'https://graph.microsoft.com';
    if (google || graph) {
      expect(req.headers().authorization).toBe('Bearer private-' + (google ? 'google' : 'ms') + '-token');
    } else {
      expect(req.headers().authorization).toBeUndefined();
      expect(['https://dl.dropboxusercontent.com', 'https://test.files.1drv.com']).toContain(url.origin);
    }
    if (cloud.fail) return route.abort();
    if (cloud.status !== 200) return route.fulfill({ status: cloud.status, headers });
    if (url.pathname === '/drive/v3/files' || url.pathname.endsWith('/children')) {
      const root = google ? url.searchParams.get('q').includes("'root' in parents") : url.pathname.endsWith('/root/children');
      const entries = root ? [
        { id: 'private-dir', name: 'private-band', folder: {}, mimeType: 'application/vnd.google-apps.folder' },
        { id: 'private-note', name: 'private-note.txt', file: {}, mimeType: 'text/plain' },
        { id: 'private-file2', name: 'private-encore.pdf', file: {}, mimeType: 'application/pdf', modifiedTime: '2025-01-01', lastModifiedDateTime: '2025-01-01' },
      ] : [];
      entries.push({ id: 'private-file', name, file: {}, mimeType: 'application/pdf', modifiedTime: '2022-01-01', lastModifiedDateTime: '2022-01-01' });
      return json(google ? { files: entries } : { value: entries });
    }
    if (graph) {
      expect(url.pathname).toBe('/v1.0/me/drive/items/private-file');
      expect(url.searchParams.get('$select')).toContain('@microsoft.graph.downloadUrl');
      return json({ '@microsoft.graph.downloadUrl': 'https://test.files.1drv.com/private-link' });
    }
    if (google) expect(url.href).toBe('https://www.googleapis.com/drive/v3/files/private-file?alt=media');
    return route.fulfill({ headers, contentType: 'application/pdf', body: cloud.body ?? pdf });
  });
  return cloud;
}

export async function verifyGoogle(page) {
  const options = await page.evaluate(() => {
    const { scope, client_id, include_granted_scopes } = window.googleOptions;
    return { scope, client_id, include_granted_scopes };
  });
  expect(options).toEqual({ client_id: clients.google, scope: googleScope, include_granted_scopes: false });
}
