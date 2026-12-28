import { get } from 'node:http';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../server/src/server.mjs';

const gateway = '192.168.8.1';

// Bind only to the Mango network, even when other interfaces are active.
export function mangoHost(interfaces = networkInterfaces()) {
  const candidates = Object.values(interfaces).flat().filter(({ family, internal, address, netmask }) => {
    const last = Number(address.split('.').at(-1));
    return family === 'IPv4' && !internal && netmask === '255.255.255.0' &&
      address.startsWith('192.168.8.') && last >= 2 && last <= 254;
  });
  if (candidates.length === 0) throw new Error('Connect to the Mango network (192.168.8.0/24) first.');
  if (candidates.length > 1) throw new Error('Multiple Mango addresses found. Use either Wi-Fi or Ethernet.');
  return candidates[0].address;
}

function checkRouter(host) {
  // Only test the admin landing page. No login, redirects or access to the settings.
  const request = get({ hostname: gateway, localAddress: host, signal: AbortSignal.timeout(3000) }, response => {
    response.resume();
    console.log(`Router responded via ${host} (HTTP ${response.statusCode}).`);
  });
  request.on('error', () => {
    console.warn('No response from 192.168.8.1. Check Wi-Fi and try joining from another device before rehearsal.');
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const host = mangoHost();
    const port = 4173;
    const app = await startServer({ host, port, appUrl: `http://${host}:${port}/` });
    console.log(`Open the rehearsal on the Mango network at ${app.url}/`);
    console.log('Open the invitation and scan the QR code on the same Wi-Fi network. Use only test scores over unencrypted HTTP.');
    console.log('Keep this computer awake. Press Ctrl+C to stop the server.');
    checkRouter(host);
  } catch (error) {
    console.error(error.code === 'EADDRINUSE' ? 'Port 4173 is in use. Stop the other server first.' : error.message);
    process.exitCode = 1;
  }
}
