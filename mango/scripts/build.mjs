// Bundle only the browser assets distributed by this project, never a USB directory.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import encodeQR from 'qr';

const local = process.argv[2] === '--local';
const output = resolve(process.argv[local ? 3 : 2] || (local ? 'evidence/router-local' : 'evidence/tuttipad'));
const mango = new URL('../', import.meta.url);
const web = new URL('../../web/public/', import.meta.url);
const stage = await mkdtemp(join(tmpdir(), 'tuttipad-'));
const revision = createHash('sha256');
const link = local ? 'http://127.0.0.1:4174/' : 'http://192.168.8.1:4173/';
async function pack(name, bytes) {
  revision.update(name).update(bytes);
  const file = join(stage, 'web', name + '.gz');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, gzipSync(bytes, { level: 9 }));
}
try {
  const assets = ['sw.js', 'precache.json'];
  const precache = JSON.parse(await readFile(new URL('precache.json', web), 'utf8'));
  for (const path of precache) {
    if (!/^\/(?:index\.html|manifest\.webmanifest|assets\/[\w./-]+)$/.test(path) || path.includes('..'))
      throw Error('Invalid asset path');
    assets.push(path.slice(1));
  }
  for (const asset of assets) await pack(asset, await readFile(new URL(asset, web)));
  await pack('api/invite', JSON.stringify({
    link, localOnly: local, qr: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(encodeQR(link, 'svg', { border: 4 })),
  }));
  await copyFile(new URL('go.mod', mango), join(stage, 'go.mod'));
  for (const name of ['main.go', 'session.go', 'documents.go'])
    await copyFile(new URL('src/' + name, mango), join(stage, name));
  await mkdir(dirname(output), { recursive: true });
  const target = local ? {} : { GOOS: 'linux', GOARCH: 'mipsle', GOMIPS: 'softfloat' };
  const flags = `-s -w -X main.address=${new URL(link).host} -X main.revision=${revision.digest('hex')}`;
  execFileSync('go', ['build', '-trimpath', '-ldflags', flags, '-o', output, '.'],
    { cwd: stage, env: { ...process.env, ...target, CGO_ENABLED: '0' }, stdio: 'inherit' });
  if (!local) {
    const bytes = await readFile(output);
    if (bytes.length > 12 * 1024 * 1024) throw Error('Binary exceeds the 12 MiB limit of the init script.');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const init = await readFile(new URL('openwrt/tuttipad.init', mango), 'utf8');
    await writeFile(output + '.init', init.replaceAll('@SHA256@', hash), { mode: 0o755 });
    console.log(`Generated ${output}.init for SHA-256 ${hash}`);
  }
  console.log(`Bundled ${assets.length} web assets and the QR code for ${link} in ${output}`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
