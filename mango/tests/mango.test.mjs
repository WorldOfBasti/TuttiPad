import assert from 'node:assert/strict';
import test from 'node:test';
import { mangoHost } from '../scripts/start.mjs';

const ipv4 = address => ({ family: 'IPv4', netmask: '255.255.255.0', internal: false, address });

test('only the Mango address is advertised when Ethernet is also active', () => {
  const interfaces = { en12: [ipv4('192.168.178.20')], en0: [ipv4('192.168.8.25')] };
  assert.equal(mangoHost(interfaces), '192.168.8.25');
  interfaces.en0[0].address = '192.168.8.203';
  assert.equal(mangoHost(interfaces), '192.168.8.203');
});

test('rejects other networks, the router address and ambiguous interfaces', () => {
  assert.throws(() => mangoHost({ en12: [ipv4('192.168.178.20')] }), /Connect/);
  assert.throws(() => mangoHost({ en0: [ipv4('192.168.8.1')] }), /Connect/);
  assert.throws(() => mangoHost({ en0: [ipv4('192.168.8.3')], en1: [ipv4('192.168.8.4')] }), /Multiple/);
});
