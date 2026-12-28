import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer as startNode } from '../../server/src/server.mjs';

// Reuse the existing browser contracts against a fresh Go process per test.
// The real router must never be a target of these destructive restart tests.
export async function startServer(options) {
  const binary = process.env.TEST_ROUTER_LOCAL;
  if (!binary) return startNode(options);
  if (options.host) throw Error('The local Go build only supports loopback tests.');
  const dir = await mkdtemp(join(tmpdir(), 'tuttipad-test-'));
  const url = 'http://127.0.0.1:4174';
  const child = spawn(binary, ['-dir', dir], { stdio: ['ignore', 'ignore', 'pipe'] });
  const done = new Promise(resolve => child.once('close', resolve));
  let log = '';
  child.stderr.on('data', chunk => { log += chunk; });
  async function close() {
    if (child.exitCode === null && !child.killed) child.kill();
    await done;
    await rm(dir, { recursive: true, force: true });
  }
  try {
    await once(child, 'spawn');
    for (let n = 0; n < 100 && child.exitCode === null; n++) {
      await delay(30);
      if (!log.includes('TuttiPad listening on 127.0.0.1:4174')) continue;
      const response = await fetch(url + '/api/status', { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (response?.ok && (await response.json()).readyForTest) return { url, close };
    }
    throw Error('Go test server did not start. ' + log);
  } catch (error) {
    await close();
    throw error;
  }
}
