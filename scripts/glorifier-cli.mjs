#!/usr/bin/env node
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

const HELP = 'GLORIFIER governed mission CLI\n\nUsage:\n  glorifier status\n  glorifier missions\n  glorifier report <mission-id>\n  glorifier plan <idempotency-key> <objective>\n  glorifier cancel <mission-id> <reason>\n\nPlan admits an objective only. It does not start coding, approve execution,\ninvoke a provider, or publish changes. The existing server enforces authority.\nSet GLORIFIER_CLI_ORIGIN to the trusted local http://127.0.0.1:<port> server\nand GLORIFIER_CLI_TOKEN to a currently authorized owner bearer token.\nNo remote origins, implicit login, credential discovery, or automatic retries.\n';
const PREFIX = '/api/autopilot';
const LIMIT = 1024 * 1024;
// The server lists up to 50 missions and stores up to 256,000 characters of each,
// so a full page can hold 50 * 256,000 * 3 bytes of UTF-8.
const LIST_LIMIT = 40 * 1024 * 1024;
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
const boundedText = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;

function command(args) {
  const [name, first, second] = args;
  if (args.length === 1 && name === 'status') return { path: `${PREFIX}/status` };
  if (args.length === 1 && name === 'missions') return { path: `${PREFIX}/missions`, limit: LIST_LIMIT };
  if (name === 'report' && args.length === 2 && identifier(first)) return { path: `${PREFIX}/missions/${first}/report`, missionId: first };
  if (name === 'plan' && args.length === 3 && identifier(first) && first.length <= 128 && boundedText(second, 20_000)) {
    return { path: `${PREFIX}/missions`, admission: true, body: { idempotencyKey: first, objective: second.trim() } };
  }
  if (name === 'cancel' && args.length === 3 && identifier(first) && boundedText(second, 1000)) {
    return { path: `${PREFIX}/missions/${first}/cancel`, missionId: first, body: { reason: second.trim() } };
  }
  throw new Error('Unsupported command or invalid arguments. Use --help.');
}

function connection(env) {
  const origin = env.GLORIFIER_CLI_ORIGIN;
  const token = env.GLORIFIER_CLI_TOKEN;
  // Literal IPv4 loopback only: avoid DNS, proxy configuration and forwarding
  // credentials to arbitrary hosts. No implicit origin or token discovery.
  if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) throw new Error('An explicit loopback origin is required.');
  const port = Number(origin.slice(origin.lastIndexOf(':') + 1));
  if (port > 65535) throw new Error('Invalid loopback port.');
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]{16,8192}={0,2}$/.test(token)) throw new Error('An authorized bearer token is required.');
  return { port, token };
}

// Requests are limited to fixed existing routes. No arbitrary URL, shell,
// approval, inference or execution endpoint is exposed by this front end.
function send({ port, token }, { path, body, admission, missionId, limit = LIMIT }) {
  return new Promise((resolve, reject) => {
    const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    const req = request({ hostname: '127.0.0.1', port, path, method: payload === undefined ? 'GET' : 'POST', headers, agent: false, signal: AbortSignal.timeout(15_000) }, res => {
      const status = res.statusCode;
      // No redirects and no display of error bodies or network detail.
      if (status < 200 || status >= 300 || !/^application\/json(?:;|$)/i.test(String(res.headers['content-type']))) {
        res.destroy();
        reject(new Error(`Request not confirmed (HTTP ${status}).`));
        return;
      }
      let size = 0;
      const chunks = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > limit) { reject(new Error('Response exceeded the size limit.')); res.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('error', () => reject(new Error('Response interrupted.')));
      res.on('aborted', () => reject(new Error('Response interrupted.')));
      res.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (result?.ok !== true) throw new Error();
          if (admission && (![200, 201].includes(status) || result.accepted !== true || result.executionStarted !== false ||
            result.duplicate !== (status === 200) || !identifier(result.mission?.id) ||
            result.mission.idempotencyKey !== body.idempotencyKey || result.mission.objective !== body.objective)) throw new Error();
          if (missionId && result.report?.missionId !== missionId) throw new Error();
          const output = JSON.stringify({ status, result });
          if (output.includes(token)) throw new Error();
          resolve(output);
        } catch { reject(new Error('Server did not return a confirmed, safe JSON response.')); }
      });
    });
    req.on('error', () => reject(new Error('Request interrupted or unavailable. No retry was attempted.')));
    req.end(payload);
  });
}

export async function runCli(args, env, output = console.log, error = console.error) {
  if (args.length === 0 || (args.length === 1 && ['help', '--help', '-h'].includes(args[0]))) { output(HELP); return 0; }
  try {
    const action = command(args);
    output(await send(connection(env), action));
    return 0;
  } catch (cause) {
    error(JSON.stringify({ ok: false, error: cause.message }));
    return 1;
  }
}

function invokedDirectly() {
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (invokedDirectly()) {
  process.exitCode = await runCli(process.argv.slice(2), process.env);
}
