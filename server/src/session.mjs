import { createHash, randomUUID } from 'node:crypto';

const maxFile = 10 * 1024 * 1024;
const maxBatch = 50 * 1024 * 1024;
const types = ['application/pdf', 'image/png', 'image/jpeg'];
const uuid = /^[a-f0-9-]{36}$/;
const invalid = (message, status = 400) => Object.assign(new Error(message), { status });

async function readBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    throw invalid('File too large.', 413);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw invalid('File too large.', 413);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function part(name, mime, bytes) {
  if (!types.includes(mime)) throw invalid('Choose a PDF, PNG or JPEG file.', 415);
  if (!name || name.length > 255 || !bytes.length) throw invalid('Missing file or file name.');
  if (bytes.length > maxFile) throw invalid('Maximum file size is 10 MiB.', 413);
  return { id: randomUUID(), name, mime, fingerprint: createHash('sha256').update(bytes).digest('hex'), bytes };
}

function download(req, res, file) {
  const { bytes, mime } = file;
  const headers = { 'Content-Type': mime, 'Accept-Ranges': 'bytes' };
  // PDF.js requests single intervals. Fall back to the full file for other forms.
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  if (!range) return res.writeHead(200, { ...headers, 'Content-Length': bytes.length }).end(bytes);
  const start = Number(range[1]);
  const end = range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
  if (start > end) return res.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` }).end();
  res.writeHead(206, { ...headers, 'Content-Length': end - start + 1,
    'Content-Range': `bytes ${start}-${end}/${bytes.length}` }).end(bytes.subarray(start, end + 1));
}

async function readParts(req) {
  const type = req.headers['content-type'] || '';
  if (type.startsWith('multipart/form-data;')) {
    const body = await readBody(req, maxBatch + 64 * 1024);
    const form = await new Response(body, { headers: { 'Content-Type': type } }).formData();
    const files = form.getAll('file');
    if (!files.length || files.length > 32) throw invalid('Choose between 1 and 32 parts.');
    if (files.some(file => typeof file === 'string')) throw invalid('Missing file.');
    if (files.reduce((sum, file) => sum + file.size, 0) > maxBatch) throw invalid('Maximum size per piece is 50 MiB.', 413);
    return Promise.all(files.map(async file => part(file.name, file.type, Buffer.from(await file.arrayBuffer()))));
  }
  if (!types.includes(type)) {
    req.resume();
    throw invalid('Choose a PDF, PNG or JPEG file.', 415);
  }
  const name = decodeURIComponent(req.headers['x-file-name'] || 'Document');
  return [part(name, type, await readBody(req, maxFile))];
}

// One rehearsal per server. A browser cookie and a tab ID keep the conductor across reloads.
export function createSession(secure) {
  const clients = new Map();
  let leader = null, releaseTimer, work = null, parts = [];
  let epoch = 0, sequence = 0, mode = 'self', positions = {};
  let staged, pending, expiry, lastView, lastTurn, uploading = false;

  function discardStage() {
    clearTimeout(expiry);
    staged = null;
    pending = null;
  }

  function conducts(client) {
    return leader && client.tab === leader.tab && client.secret === leader.secret;
  }
  function broadcast() {
    const shared = { staging: true, livePreview: true, work, mode, positions, clients: clients.size, canLead: !leader };
    if (pending) shared.pending = { id: pending.id, ready: !!pending.image };
    const messages = {};
    for (const client of clients.values()) {
      const role = conducts(client) ? 'leader' : 'player';
      messages[role] ??= `data: ${JSON.stringify({ ...shared, role })}\n\n`;
      client.response.write(messages[role]);
    }
  }
  function setLeader(client) {
    discardStage();
    clearTimeout(releaseTimer);
    leader = client && { tab: client.tab, secret: client.secret };
    epoch++;
    mode = 'self';
    positions = {};
    broadcast();
  }
  function checkLeader(client, expected) {
    if (!conducts(client) || expected !== epoch) throw invalid('Only the leader can change this.', 403);
  }
  const ping = setInterval(() => {
    for (const { response } of clients.values()) response.write('event: pulse\ndata: 1\n\n');
  }, 400);
  ping.unref();

  async function handle(req, res, url) {
    const secret = /(?:^|;\s*)tuttipad-leader=([a-f0-9-]{36})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    if (req.method === 'GET' && url.pathname === '/api/events') {
      const id = url.searchParams.get('tab');
      const view = url.searchParams.get('view');
      // Listeners without a valid tab ID can only observe the rehearsal.
      const tab = uuid.test(id || '') ? id : Symbol();
      const previous = clients.get(tab);
      // A duplicated tab can inherit sessionStorage. It joins as a separate player.
      if (previous && uuid.test(view || '') && previous.view === view && previous.secret === secret) {
        clients.delete(tab);
        previous.response.end();
      } else if (previous) {
        await new Promise(resolve => setTimeout(resolve, 100));
        if (res.destroyed) return;
        if (clients.has(tab)) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end(`event: newtab\ndata: ${randomUUID()}\n\n`);
          return;
        }
      }
      const client = { tab, secret, view, response: res };
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      res.write('retry: 1000\n\n');
      clients.set(tab, client);
      if (conducts(client)) clearTimeout(releaseTimer);
      res.on('close', () => {
        if (clients.get(tab) !== client) return;
        clients.delete(tab);
        if (conducts(client)) {
          releaseTimer = setTimeout(() => setLeader(null), 5000);
          releaseTimer.unref();
        }
        broadcast();
      });
      broadcast();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/document') {
      const file = parts.find(item => item.id === url.searchParams.get('id'));
      if (!file) throw invalid(work ? 'The piece has changed.' : 'No file available.', work ? 409 : 404);
      return download(req, res, file);
    }
    if (req.method === 'GET' && url.pathname === '/api/preview') {
      if (!pending?.image || pending.id !== url.searchParams.get('id')) throw invalid('No preview.', 404);
      return download(req, res, { bytes: pending.image, mime: 'image/jpeg' });
    }
    if (req.method !== 'POST') throw invalid('Unknown action.', 404);
    // Cached clients may still send the original header until they reload.
    const tab = req.headers['x-tuttipad-tab'] ?? req.headers['x-probe-tab'];
    const active = clients.get(tab);
    if (!active) {
      req.resume();
      throw invalid('Join the rehearsal first.', 403);
    }
    const sender = { tab, secret };
    const expected = epoch;
    if (url.pathname === '/api/role') {
      const { role } = JSON.parse(await readBody(req, 256));
      if (role === 'leader') {
        if (leader && !conducts(sender)) throw invalid('This rehearsal already has a leader.', 409);
        if (!leader) {
          if (clients.get(tab) !== active) throw invalid('Rejoin the rehearsal.', 409);
          active.secret = randomUUID();
          res.setHeader('Set-Cookie', `tuttipad-leader=${active.secret}; HttpOnly; SameSite=Strict; Path=/api/${secure ? '; Secure' : ''}`);
          setLeader(active);
        }
      } else if (role === 'player') {
        checkLeader(sender, expected);
        setLeader(null);
      } else throw invalid('Unknown role.');
    } else if (url.pathname === '/api/preview') {
      checkLeader(sender, expected);
      const transfer = pending;
      if (!transfer || transfer.token !== req.headers['x-tuttipad-preview']) throw invalid('The piece has changed.', 409);
      const image = await readBody(req, 192 * 1024);
      checkLeader(sender, expected);
      if (pending !== transfer) throw invalid('The piece has changed.', 409);
      if (!image.length) discardStage();
      else {
        if (pending.image) throw invalid('The piece has changed.', 409);
        if (req.headers['content-type'] !== 'image/jpeg' || image[0] !== 255 || image[1] !== 216 || image[2] !== 255)
          throw invalid('Invalid preview.');
        pending.image = image;
      }
      broadcast();
    } else if (url.pathname === '/api/document' || url.pathname === '/api/stage') {
      checkLeader(sender, expected);
      if (uploading) throw invalid('Upload in progress.', 409);
      const staging = url.pathname === '/api/stage';
      const id = req.headers['x-tuttipad-stage'];
      let next;
      if (!staging && id) {
        if (staged?.parts[0].id !== id) throw invalid('The piece has changed.', 409);
        next = staged;
        discardStage();
      } else {
        if (staging && req.headers['content-type'] !== 'application/pdf') throw invalid('Invalid file selection.');
        const title = decodeURIComponent(req.headers['x-work-title'] || '').trim();
        if (title.length > 120) throw invalid('The piece title is too long.');
        const hadPending = !!pending;
        discardStage();
        uploading = true;
        const token = req.headers['x-tuttipad-preview'];
        const transfer = staging && uuid.test(token || '') ? { token, id: randomUUID() } : null;
        pending = transfer;
        if (pending || hadPending) broadcast();
        try {
          next = { id: transfer?.id ?? randomUUID(), title, parts: await readParts(req) };
          checkLeader(sender, expected);
          if (transfer !== pending) throw invalid('The piece has changed.', 409);
        } catch (error) {
          if (pending) {
            pending = null;
            broadcast();
          }
          throw error;
        } finally {
          uploading = false;
        }
        if (staging) {
          staged = next;
          expiry = setTimeout(() => { discardStage(); broadcast(); }, 120000).unref();
          res.writeHead(204, { 'X-TuttiPad-Stage': next.parts[0].id }).end();
          return;
        }
      }
      parts = next.parts;
      const metadata = parts.map(({ id, name, mime, fingerprint, bytes }) => ({ id, name, mime, fingerprint, size: bytes.length }));
      work = { id: next.id, title: next.title, parts: metadata };
      positions = {};
      broadcast();
    } else if (url.pathname === '/api/position') {
      checkLeader(sender, expected);
      const next = JSON.parse(await readBody(req, 1024));
      checkLeader(sender, expected);
      const source = parts.find(file => file.id === next.part);
      if (!work || next.work !== work.id || !source) throw invalid('The piece has changed.', 409);
      // Older open tabs can still send the former group-wide mode.
      const nextMode = next.mode === 'all' ? 'part' : next.mode;
      if (!['self', 'part'].includes(nextMode) || !Number.isSafeInteger(next.page) || next.page < 1 ||
          !Number.isFinite(next.offset) || next.offset < 0 || next.offset > 1) throw invalid('Invalid page position.');
      if (Number.isSafeInteger(next.turn) && next.turn > 0) {
        if (next.view !== clients.get(tab)?.view || (lastView === next.view && next.turn <= lastTurn)) {
          return res.writeHead(204).end();
        }
        lastView = next.view;
        lastTurn = next.turn;
      }
      positions = {};
      mode = nextMode;
      if (mode !== 'self') {
        const cue = { page: next.page, offset: next.offset, seq: ++sequence };
        for (const item of parts) {
          if (source.fingerprint === item.fingerprint) positions[item.id] = cue;
        }
      }
      broadcast();
    } else throw invalid('Unknown action.', 404);
    res.writeHead(204).end();
  }
  function close() {
    discardStage();
    clearTimeout(releaseTimer);
    clearInterval(ping);
    for (const { response } of clients.values()) response.end();
    clients.clear();
  }
  return { handle, close };
}
