// Loaded with --import before the unmodified scheduler entry. It sends the entry's
// GitHub calls to the local stand-in and its Neon connection to a private local
// PostgreSQL. TLS stays on: the server presents a certificate for Neon's host name
// from a throwaway CA, so the entry's own certificate and identity checks still run.
import net from 'node:net';
import dns from 'node:dns';
const NEON = 'ep-wild-tree-b5yekavc.c-7.us-east-2.aws.neon.tech';
const github = process.env.ACCEPTANCE_GITHUB_PORT, postgres = Number(process.env.ACCEPTANCE_PG_PORT);
const kill = process.env.ACCEPTANCE_KILL_AT ?? '';
for (const name of ['ACCEPTANCE_GITHUB_PORT','ACCEPTANCE_PG_PORT','ACCEPTANCE_KILL_AT']) delete process.env[name];
if (!github || !postgres) throw Error('Acceptance ports are missing');

const realFetch = globalThis.fetch;
globalThis.fetch = (input,init) => {
  const url = new URL(input);
  if (url.origin !== 'https://api.github.com') throw Error('Acceptance run refused an outside address');
  return realFetch('http://127.0.0.1:'+github+url.pathname+url.search,init);
};
dns.lookup = () => {throw Error('Acceptance run refused a name lookup');};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  if (args[1] === NEON && Number(args[0]) === 5432) return connect.call(this,postgres,'127.0.0.1',...args.slice(2));
  const target = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof target === 'object' ? target?.host : args[1];
  if (host && !['127.0.0.1','localhost'].includes(host)) throw Error('Acceptance run refused an outside connection');
  return connect.apply(this,args);
};
// ACCEPTANCE_KILL_AT=<phase>:<before|after>: die exactly around the ledger write that records a phase.
if (kill) {
  const [phase,when] = kill.split(':');
  const {default:pg} = await import('pg');
  const query = pg.Client.prototype.query;
  let armed = false;
  pg.Client.prototype.query = async function (sql,values) {
    const payload = typeof sql === 'string' && /^\s*UPDATE /.test(sql) && Array.isArray(values) ? values[3] : null;
    if (payload && JSON.parse(payload).dispatcher?.phase === phase) {
      if (when === 'before') process.kill(process.pid,'SIGKILL');
      armed = true;
    }
    const result = await query.call(this,sql,values);
    if (armed && sql === 'COMMIT') process.kill(process.pid,'SIGKILL');
    return result;
  };
}
