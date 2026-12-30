import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import test from 'node:test';

const web = new URL('../public/', import.meta.url);

test('the offline cache and Mango build include all linked files and app icons', async () => {
  const paths = JSON.parse(await readFile(new URL('precache.json', web), 'utf8'));
  const html = await readFile(new URL('index.html', web), 'utf8');
  const manifest = JSON.parse(await readFile(new URL('manifest.webmanifest', web), 'utf8'));
  assert.equal(new Set(paths).size, paths.length);
  assert.ok(paths.includes('/index.html'));
  assert.ok(!paths.some(path => path.includes('quickjs-eval.')));
  assert.ok(paths.includes('/assets/js/cloud.js') && paths.includes('/assets/js/cloud-auth.js'));
  assert.ok(!paths.some(path => /cloud\.json|oauth4webapi|onedrive\.html/.test(path)));
  assert.ok(paths.every(path => path.startsWith('/') && !path.startsWith('//')));
  for (const [, path] of html.matchAll(/(?:src|href)="(\/[^"]+)"/g)) {
    assert.ok(paths.includes(path), path);
  }
  for (const icon of manifest.icons) assert.ok(paths.includes(icon.src), icon.src);
  for (const path of paths) await access(new URL('.' + path, web));
});
