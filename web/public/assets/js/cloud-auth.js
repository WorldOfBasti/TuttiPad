import { maxFileBytes } from './server-errors.js';

export const providers = { google: 'Google Drive', dropbox: 'Dropbox', onedrive: 'OneDrive' };
const googleScope = 'https://www.googleapis.com/auth/drive.readonly';
const microsoftScope = 'https://graph.microsoft.com/Files.Read';
const cancelled = 'Anmeldung abgebrochen.';
const blocked = 'Bitte Pop-ups erlauben und erneut versuchen.';
const denied = 'Keine Leseberechtigung.';
const failed = 'Anmeldung fehlgeschlagen. Bitte erneut versuchen.';

export function available() {
  return isSecureContext && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname))
    && navigator.onLine && Boolean(crypto.subtle);
}

export async function cloudClients(signal) {
  if (!available()) return {};
  try {
    const response = await fetch('/assets/vendor/cloud.json', {
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
    });
    if (response.ok) return (await response.json()) ?? {};
  } catch { /* Local files and WebDAV are still available. */ }
  return {};
}

// Load only the chosen SDK, then open its popup synchronously on the next tap.
export async function prepareCloud(provider, clientId, signal) {
  if (!available() || !clientId) throw new Error('Cloud nicht verfügbar. Bitte vom Gerät auswählen.');
  if (provider === 'onedrive') return;
  const google = provider === 'google';
  if (google ? window.google?.accounts?.oauth2 : window.Dropbox?.choose) return;
  const script = document.createElement('script');
  script.referrerPolicy = 'origin';
  script.src = google ? 'https://accounts.google.com/gsi/client' : 'https://www.dropbox.com/static/api/2/dropins.js';
  if (!google) {
    script.id = 'dropboxjs';
    script.dataset.appKey = clientId;
  }
  try {
    await callbacks(AbortSignal.any([signal, AbortSignal.timeout(15000)]), (resolve, reject) => {
      script.onload = () => resolve();
      script.onerror = () => reject(new TypeError());
      document.head.append(script);
    });
  } catch (error) {
    script.remove();
    throw error;
  }
}

function callbacks(signal, start) {
  let stop;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    start(resolve, reject);
  }).finally(() => signal.removeEventListener('abort', stop));
}

export function chooseDropbox(signal) {
  if (!window.Dropbox?.isBrowserSupported()) throw new Error('Bitte die PDF vom Gerät auswählen.');
  return callbacks(AbortSignal.any([signal, AbortSignal.timeout(300000)]), (resolve, reject) => {
    window.Dropbox.choose({
      linkType: 'direct', multiselect: false, extensions: ['.pdf'], sizeLimit: maxFileBytes,
      success: files => resolve(files[0]),
      cancel: () => reject(new Error('Auswahl abgebrochen.')),
    });
  });
}

function googleToken(clientId, signal) {
  const oauth = window.google.accounts.oauth2;
  return callbacks(signal, (resolve, reject) => {
    oauth.initTokenClient({
      client_id: clientId, scope: googleScope, include_granted_scopes: false,
      callback: result => {
        if (result.error) reject(new Error(result.error === 'access_denied' ? denied : failed));
        else if (!oauth.hasGrantedAllScopes(result, googleScope)) reject(new Error(denied));
        else resolve(result);
      },
      error_callback: error => reject(new Error(error.type === 'popup_closed' ? cancelled : blocked)),
    }).requestAccessToken();
  });
}

async function microsoftToken(clientId, signal) {
  const popup = window.open('about:blank', '_blank', 'popup,width=520,height=640');
  if (!popup) throw new Error(blocked);
  popup.opener = null;
  let channel;
  try {
    const oauth = await import('../vendor/oauth4webapi.js');
    const base = 'https://login.microsoftonline.com/common';
    const server = { issuer: base + '/v2.0', token_endpoint: base + '/oauth2/v2.0/token' };
    const client = { client_id: clientId };
    const redirect = location.origin + '/onedrive.html';
    const state = oauth.generateRandomState();
    const verifier = oauth.generateRandomCodeVerifier();
    const params = new URLSearchParams({
      ...client, redirect_uri: redirect, state, scope: microsoftScope, prompt: 'select_account',
      response_type: 'code', response_mode: 'fragment', code_challenge_method: 'S256',
      code_challenge: await oauth.calculatePKCECodeChallenge(verifier),
    });
    // Entra can sever the opener via COOP, making popup.closed unreliable.
    // The callback uses a same-origin channel. The user can cancel in the dialog.
    channel = new BroadcastChannel('tuttipad-' + state);
    const fragment = await callbacks(signal, resolve => {
      channel.onmessage = event => resolve(event.data);
      popup.location.replace(base + '/oauth2/v2.0/authorize?' + params);
    });
    const response = oauth.validateAuthResponse(server, client, new URLSearchParams(fragment), state);
    const token = await oauth.authorizationCodeGrantRequest(server, client, oauth.None(), response, redirect, verifier, {
      signal, additionalParameters: { scope: microsoftScope },
    });
    const result = await oauth.processAuthorizationCodeResponse(server, client, token);
    if (result.scope && !result.scope.split(' ').some(scope => ['Files.Read', microsoftScope].includes(scope)))
      throw new Error(denied);
    return result;
  } catch (error) {
    if (error.error === 'access_denied') throw new Error(denied);
    if (error.message === denied || error instanceof TypeError) throw error;
    throw new Error(failed);
  } finally {
    channel?.close();
    popup.close();
  }
}

export async function signIn(provider, clientId, signal) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
  const result = await (provider === 'google' ? googleToken : microsoftToken)(clientId, timeout);
  signal.throwIfAborted();
  const expires = Date.now() + Number(result.expires_in) * 1000;
  if (!result.access_token || !Number.isFinite(expires)) throw new Error(failed);
  return { token: result.access_token, expires };
}
