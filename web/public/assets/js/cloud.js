import { byName, readBytes, readPDFResponse } from './webdav.js';
import { maxFileBytes } from './server-errors.js';

const drive = 'https://www.googleapis.com/drive/v3/files';
const graph = 'https://graph.microsoft.com/v1.0/me/drive';
const folderType = 'application/vnd.google-apps.folder';
const tooMany = 'Zu viele Einträge. Bitte einen kleineren Ordner öffnen.';
const invalid = 'Ungültige Antwort vom Cloud-Dienst.';
const validId = id => typeof id === 'string' && /^[\w!-]+$/.test(id);

export class LoginExpired extends Error {
  constructor() { super('Anmeldung abgelaufen. Bitte erneut anmelden.'); }
}

async function request(url, signal, session) {
  if (session && session.expires <= Date.now()) throw new LoginExpired();
  const response = await fetch(url, {
    headers: session ? { Authorization: 'Bearer ' + session.token } : {},
    credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
  });
  if (response.status === 200) return response;
  await response.body?.cancel();
  if (session && response.status === 401) throw new LoginExpired();
  const messages = {
    401: 'Link abgelaufen. Bitte die PDF erneut auswählen.',
    403: 'Keine Leseberechtigung für diesen Ordner oder diese Datei.',
    404: 'Ordner oder Datei nicht gefunden. Konto prüfen.',
    429: 'Zu viele Anfragen. Bitte später erneut versuchen.',
  };
  throw new Error(messages[response.status] || 'Cloud nicht erreichbar. Bitte erneut versuchen.');
}

async function metadata(url, signal, session) {
  const response = await request(url, signal, session);
  const bytes = await readBytes(response, 4 * 1024 * 1024, tooMany);
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { throw new Error(invalid); }
}

export async function listCloudFolder(provider, session, id = 'root', signal) {
  if (!validId(id)) throw new Error(invalid);
  const google = provider === 'google';
  const base = google ? new URL(drive) : new URL(graph + (id === 'root' ? '/root' : '/items/' + id) + '/children');
  if (google) {
    base.search = new URLSearchParams({
      q: "'" + id + "' in parents and trashed = false and (mimeType = '" + folderType + "' or mimeType = 'application/pdf')",
      fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,size)', pageSize: '100',
    });
  } else base.searchParams.set('$select', 'id,name,folder,file,lastModifiedDateTime,size');

  const entries = [];
  let next = base;
  for (let page = 0; next; page++) {
    if (page >= 100) throw new Error(tooMany);
    // Never forward the bearer token to a server supplied by a pagination link.
    if (next.origin !== base.origin || next.username || next.password) throw new Error(invalid);
    const data = await metadata(next, signal, session);
    const items = google ? data?.files : data?.value;
    if (!Array.isArray(items)) throw new Error(invalid);
    for (const item of items) {
      if (!validId(item?.id) || typeof item.name !== 'string' || !item.name) continue;
      const directory = google ? item.mimeType === folderType : Boolean(item.folder);
      const pdf = google ? item.mimeType === 'application/pdf' : Boolean(item.file);
      if (!directory && !(pdf && /\.pdf$/i.test(item.name))) continue;
      entries.push({
        id: item.id, name: item.name, directory, size: Number(item.size),
        modified: Date.parse(google ? item.modifiedTime : item.lastModifiedDateTime) || 0,
      });
    }
    next = null;
    if (google && data.nextPageToken) {
      base.searchParams.set('pageToken', data.nextPageToken);
      next = base;
    } else if (!google && data['@odata.nextLink']) next = new URL(data['@odata.nextLink']);
  }
  return entries.sort(byName);
}

export async function readCloudPDF(provider, session, file, signal) {
  if (!/\.pdf$/i.test(file?.name) || /[\x00-\x1f\x7f/\\]/.test(file.name)) throw new Error('Bitte eine PDF auswählen.');
  if (Number(file.size ?? file.bytes) > maxFileBytes) throw new Error('Maximal 10 MiB pro PDF.');
  if (provider !== 'dropbox' && !validId(file.id)) throw new Error(invalid);
  if (provider === 'google') {
    return readPDFResponse(await request(drive + '/' + file.id + '?alt=media', signal, session));
  }

  // Graph /content redirects after a CORS preflight. Request a fresh direct URL
  // for the selected file only. Both direct links work without a bearer token.
  const dropbox = provider === 'dropbox';
  let link = file.link;
  if (!dropbox) {
    const item = await metadata(graph + '/items/' + file.id + '?$select=id,@microsoft.graph.downloadUrl', signal, session);
    link = item?.['@microsoft.graph.downloadUrl'];
  }
  if (!link || !URL.canParse(link)) throw new Error('Kein Download möglich. Leseberechtigung prüfen.');
  const url = new URL(link);
  const domains = dropbox ? ['dropboxusercontent.com', 'dropbox.com']
    : ['1drv.com', 'sharepoint.com', 'storage.live.com', 'onedrive.live.com'];
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !domains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) throw new Error(invalid);
  return readPDFResponse(await request(url, signal));
}
