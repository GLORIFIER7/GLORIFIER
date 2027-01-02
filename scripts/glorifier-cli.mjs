#!/usr/bin/env node
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { existsSync, realpathSync } from 'node:fs';

const HELP = 'GLORIFIER governed mission CLI\n\nUsage:\n  glorifier status\n  glorifier missions\n  glorifier report <mission-id>\n  glorifier plan <idempotency-key> <objective>\n  glorifier cancel <mission-id> <reason>\n  glorifier code <fix|feature|refactor|test|docs|question> <what to do>\n\nCode works on the git repository you are in, with a model on this machine. It shows\nthe change and asks before it touches a file. It never commits, pushes or publishes.\n\nPlan admits an objective only. It does not start coding, approve execution,\ninvoke a provider, or publish changes. The existing server enforces authority.\nSet GLORIFIER_CLI_ORIGIN to the trusted local http://127.0.0.1:<port> server\nand GLORIFIER_CLI_TOKEN to a currently authorized owner bearer token.\nNo remote origins, implicit login, credential discovery, or automatic retries.\n';
const PREFIX = '/api/autopilot';
const LIMIT = 1024 * 1024;
// The server lists up to 50 missions and stores up to 256,000 characters of each,
// so a full page can hold 50 * 256,000 * 3 bytes of UTF-8.
const LIST_LIMIT = 40 * 1024 * 1024;
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
const boundedText = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;

const simpleCommand = (args, action) => args.length === 1 ? action : null;
function reportCommand(args) {
  const id = args[1];
  if (args.length !== 2 || !identifier(id)) return null;
  return { path: `${PREFIX}/missions/${id}/report`, missionId: id };
}
function planCommand(args) {
  const [, key, objective] = args;
  if (args.length !== 3 || !identifier(key) || key.length > 128 || !boundedText(objective, 20_000)) return null;
  return { path: `${PREFIX}/missions`, admission: true, body: { idempotencyKey: key, objective: objective.trim() } };
}
function cancelCommand(args) {
  const [, id, reason] = args;
  if (args.length !== 3 || !identifier(id) || !boundedText(reason, 1000)) return null;
  return { path: `${PREFIX}/missions/${id}/cancel`, missionId: id, body: { reason: reason.trim() } };
}
const commands = new Map([
  ['status', args => simpleCommand(args, { path: `${PREFIX}/status` })],
  ['missions', args => simpleCommand(args, { path: `${PREFIX}/missions`, limit: LIST_LIMIT })],
  ['report', reportCommand],
  ['plan', planCommand],
  ['cancel', cancelCommand],
]);
function command(args) {
  const action = commands.get(args[0])?.(args);
  if (!action) throw new Error('Unsupported command or invalid arguments. Use --help.');
  return { limit: LIMIT, ...action };
}

// Literal IPv4 loopback only: avoid DNS, proxy configuration and forwarding
// credentials to arbitrary hosts. No implicit origin or token discovery.
function loopbackPort(origin) {
  if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin)) throw new Error('An explicit loopback origin is required.');
  const port = Number(origin.slice(origin.lastIndexOf(':') + 1));
  if (port > 65535) throw new Error('Invalid loopback port.');
  return port;
}
function bearerToken(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]{16,8192}={0,2}$/.test(token)) throw new Error('An authorized bearer token is required.');
  return token;
}
function connection(env) {
  return { port: loopbackPort(env.GLORIFIER_CLI_ORIGIN), token: bearerToken(env.GLORIFIER_CLI_TOKEN) };
}

function matchesAdmission(status, result, body) {
  if (![200, 201].includes(status) || !identifier(result.mission?.id)) return false;
  const expected = { accepted: true, executionStarted: false, duplicate: status === 200 };
  return Object.entries(expected).every(([key, value]) => result[key] === value) &&
    result.mission.idempotencyKey === body.idempotencyKey && result.mission.objective === body.objective;
}
function validateReportReceipt(result, missionId) {
  if (result.report?.missionId !== missionId) throw new Error();
}
function validateAdmissionReceipt(status, result, body) {
  if (!matchesAdmission(status, result, body)) throw new Error();
}
function validateActionReceipt(status, result, { admission, body, missionId }) {
  if (result?.ok !== true) throw new Error();
  if (admission) validateAdmissionReceipt(status, result, body);
  if (missionId) validateReportReceipt(result, missionId);
}
function confirmedResponse(status, result, action, token) {
  validateActionReceipt(status, result, action);
  const output = JSON.stringify({ status, result });
  if (output.includes(token)) throw new Error();
  return output;
}

// Requests are limited to fixed existing routes. No arbitrary URL, shell,
// approval, inference or execution endpoint is exposed by this front end.
function send({ port, token }, { path, body, admission, missionId, limit }) {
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
          resolve(confirmedResponse(status, result, { admission, body, missionId }, token));
        } catch { reject(new Error('Server did not return a confirmed, safe JSON response.')); }
      });
    });
    req.on('error', () => reject(new Error('Request interrupted or unavailable. No retry was attempted.')));
    req.end(payload);
  });
}

export async function runCli(args, env, output = console.log, error = console.error) {
  if (args.length === 0 || (args.length === 1 && ['help', '--help', '-h'].includes(args[0]))) { output(HELP); return 0; }
  if (args[0] === 'code') {
    const agent = new URL('../digital-me/src/coding-agent/local.mjs', import.meta.url);
    if (!existsSync(agent)) { error('glorifier code works from a checkout of the GLORIFIER repository. The npm package does not hold the coding agent.'); return 1; }
    const { runLocal } = await import(agent.href);
    return runLocal(args.slice(1), { output, error });
  }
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
