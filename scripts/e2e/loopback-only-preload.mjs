// Loaded before server.ts by scripts/e2e/mission-lifecycle.mjs. It closes every socket that does not
// go to this machine, and sends requests for api.github.com to the local fixture instead. The server
// code itself is unchanged and keeps its own checks on the real GitHub address.
import { appendFileSync } from 'node:fs';
import net from 'node:net';

const fixture = process.env.MISSION_E2E_FIXTURE_URL;
const blockedLog = process.env.MISSION_E2E_BLOCKED_LOG;
if (!fixture || !blockedLog) throw new Error('The end-to-end preload needs its fixture settings.');

const isLoopback = host => ['127.0.0.1', '::1', 'localhost'].includes(String(host).replace(/^\[|\]$/g, '').toLowerCase());
const refuse = host => {
  appendFileSync(blockedLog, `${host}\n`);
  return Object.assign(new Error(`Outside network is closed in this test: ${host}`), { code: 'ENETUNREACH' });
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function loopbackOnlyConnect(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = first !== null && typeof first === 'object' ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
  if (!options.path && !isLoopback(options.host ?? 'localhost')) {
    process.nextTick(() => this.destroy(refuse(options.host)));
    return this;
  }
  return connect.apply(this, args);
};

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.origin === 'https://api.github.com') {
    return realFetch(new URL('/github' + url.pathname + url.search, fixture), init);
  }
  if (!isLoopback(url.hostname)) throw new TypeError('fetch failed', { cause: refuse(url.hostname) });
  return realFetch(input, init);
};
