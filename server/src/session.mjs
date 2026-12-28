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

  function findTab(tab) {
    return tab && [...clients.values()].find(client => client.tab === tab);
  }
  function conducts(client) {
    return leader && client?.tab === leader.tab && client.secret === leader.secret;
  }
  function broadcast() {
    const shared = { work, mode, positions, clients: clients.size };
    for (const [response, client] of clients) {
      const role = conducts(client) ? 'leader' : 'player';
      response.write(`data: ${JSON.stringify({ ...shared, role, canLead: !leader })}\n\n`);
    }
  }
  function setLeader(client) {
    clearTimeout(releaseTimer);
    leader = client;
    epoch++;
    mode = 'self';
    positions = {};
    broadcast();
  }
  function checkLeader(client, expected) {
    if (!conducts(client) || expected !== epoch) throw invalid('Only the leader can change this.', 403);
  }
  const ping = setInterval(() => {
    for (const response of clients.keys()) response.write(': ping\n\n');
  }, 15000);
  ping.unref();

  async function handle(req, res, url) {
    const secret = /(?:^|;\s*)tuttipad-leader=([a-f0-9-]{36})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    if (req.method === 'GET' && url.pathname === '/api/events') {
      const tab = url.searchParams.get('tab');
      // A duplicated tab can inherit sessionStorage. It joins as a separate player.
      if (findTab(tab)) {
        await new Promise(resolve => setTimeout(resolve, 100));
        if (res.destroyed) return;
        if (findTab(tab)) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.end(`event: newtab\ndata: ${randomUUID()}\n\n`);
          return;
        }
      }
      const client = { tab: uuid.test(tab || '') ? tab : null, secret };
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      res.write('retry: 1000\n\n');
      clients.set(res, client);
      if (conducts(client)) clearTimeout(releaseTimer);
      res.on('close', () => {
        if (!clients.delete(res)) return;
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
      res.writeHead(200, { 'Content-Type': file.mime, 'Content-Length': file.bytes.length }).end(file.bytes);
      return;
    }
    if (req.method !== 'POST') throw invalid('Unknown action.', 404);
    // Cached clients may still send the original header until they reload.
    const tab = req.headers['x-tuttipad-tab'] ?? req.headers['x-probe-tab'];
    const active = uuid.test(tab || '') && findTab(tab);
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
          if (findTab(tab) !== active) throw invalid('Rejoin the rehearsal.', 409);
          active.secret = randomUUID();
          res.setHeader('Set-Cookie', `tuttipad-leader=${active.secret}; HttpOnly; SameSite=Strict; Path=/api/${secure ? '; Secure' : ''}`);
          setLeader(active);
        }
      } else if (role === 'player') {
        checkLeader(sender, expected);
        setLeader(null);
      } else throw invalid('Unknown role.');
    } else if (url.pathname === '/api/document') {
      checkLeader(sender, expected);
      const title = decodeURIComponent(req.headers['x-work-title'] || '').trim();
      if (title.length > 120) throw invalid('The piece title is too long.');
      const next = await readParts(req);
      checkLeader(sender, expected);
      const metadata = next.map(({ id, name, mime, fingerprint }) => ({ id, name, mime, fingerprint }));
      parts = next;
      work = { id: randomUUID(), title, parts: metadata };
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
    clearTimeout(releaseTimer);
    clearInterval(ping);
    for (const response of clients.keys()) response.end();
    clients.clear();
  }
  return { handle, close };
}
