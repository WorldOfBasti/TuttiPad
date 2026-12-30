import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { withNativeJPEG } from './pdf-jpeg.mjs';

const web = new URL('../public/', import.meta.url);
const pdfjs = new URL('../../node_modules/pdfjs-dist/', import.meta.url);
const vendor = new URL('assets/vendor/', web);

// The service worker and the Mango build share this list. Only include published
// files, since a synced working copy may contain extra copies in assets/.
const assets = [
  '/index.html',
  '/manifest.webmanifest',
  '/assets/css/style.css',
  '/assets/js/app.js',
  '/assets/js/server-errors.js',
  '/assets/js/viewer.js',
  '/assets/js/ink.js',
  '/assets/js/ink-tools.js',
  '/assets/js/setlist.js',
  '/assets/js/connections.js',
  '/assets/js/cloud.js',
  '/assets/js/cloud-auth.js',
  '/assets/js/webdav.js',
  '/assets/js/library.js',
  '/assets/js/shared-files.js',
  '/assets/js/storage.js',
  '/assets/icons/icon.svg',
  '/assets/icons/icon-180.png',
  '/assets/icons/icon-192.png',
  '/assets/icons/icon-512.png',
];

async function addVendorFile(name, source = name) {
  assets.push('/assets/vendor/' + name);
  const target = new URL(name, vendor);
  const raw = await readFile(new URL(source, pdfjs));
  const bytes = name === 'pdf.worker.mjs' ? Buffer.from(withNativeJPEG(raw.toString())) : raw;
  // Avoid replacing unchanged files each time the IDE starts a rehearsal.
  try {
    if ((await readFile(target)).equals(bytes)) return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await writeFile(target, bytes);
}

await mkdir(vendor, { recursive: true });
// Online only. Keep the public IDs and the OAuth library out of the offline shell and Mango.
const env = new URL('../../.env', import.meta.url);
if (existsSync(env)) process.loadEnvFile(env);
await writeFile(new URL('cloud.json', vendor), JSON.stringify({
  google: process.env.GOOGLE_DRIVE_CLIENT_ID,
  dropbox: process.env.DROPBOX_APP_KEY,
  onedrive: process.env.ONEDRIVE_CLIENT_ID,
}));
const oauth = new URL('../../node_modules/oauth4webapi/', import.meta.url);
await copyFile(new URL('build/index.js', oauth), new URL('oauth4webapi.js', vendor));
await copyFile(new URL('LICENSE.md', oauth), new URL('LICENSE.oauth4webapi', vendor));

await addVendorFile('pdf.mjs', 'legacy/build/pdf.min.mjs');
await addVendorFile('pdf.worker.mjs', 'legacy/build/pdf.worker.mjs');
await addVendorFile('pdf_viewer.mjs', 'legacy/web/pdf_viewer.mjs');
await addVendorFile('pdf_viewer.css', 'legacy/web/pdf_viewer.css');
await mkdir(new URL('images/', vendor), { recursive: true });
for (const file of await readdir(new URL('legacy/web/images/', pdfjs))) {
  // Only the loading indicator and existing PDF notes use viewer icons.
  if (file === 'loading-icon.gif' || file.startsWith('annotation-')) {
    await addVendorFile('images/' + file, 'legacy/web/images/' + file);
  }
}
await addVendorFile('LICENSE.pdfjs', 'LICENSE');
for (const dir of ['standard_fonts', 'cmaps', 'wasm']) {
  const source = new URL(dir + '/', pdfjs);
  await mkdir(new URL(dir, vendor), { recursive: true });
  const files = await readdir(source, { withFileTypes: true });
  for (const file of files) {
    // QuickJS belongs to the PDF scripting sandbox, which TuttiPad never loads.
    if (!file.isFile() || file.name.startsWith('quickjs-eval.')) continue;
    await addVendorFile(`${dir}/${file.name}`);
  }
}
await writeFile(new URL('precache.json', web), JSON.stringify(assets));
console.log(`${assets.length} web assets prepared.`);
