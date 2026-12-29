// Runs the unmodified Digital Me scheduler entry as a separate process against a
// private PostgreSQL 16 ledger and a local GitHub stand-in, and can kill it at an exact
// point. No network, no real credential, no real signature: local evidence only.
import {execFileSync,spawn} from 'node:child_process';
import {createHash,generateKeyPairSync,randomBytes} from 'node:crypto';
import {cpSync,chmodSync,chownSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import {startFakeGithub,ruleset,OWNER} from './fake-github.mjs';
import {makeRulesetAttestation} from '../src/dispatcher-ruleset-attestation.mjs';
import {parseReviewedPatch,readReviewedPatch} from '../src/dispatcher-patch-recipe.mjs';
import {runAdmission} from '../src/coding-admission-actions.mjs';
import {verifyCodingTarget} from '../src/coding-target.mjs';
import {WorkerAutopilotMissionStore} from '../../src/lib/autopilot-worker-store.ts';

export const root = fileURLToPath(new URL('../../',import.meta.url));
const NEON = 'ep-wild-tree-b5yekavc.c-7.us-east-2.aws.neon.tech';
export const pgBin = [process.env.ACCEPTANCE_PG_BIN,'/usr/lib/postgresql/16/bin','/usr/lib/postgresql/18/bin'].find(dir=>dir&&existsSync(join(dir,'initdb')));
const quiet = {stdio:['ignore','pipe','pipe']};
const run = (file,args,options={}) => execFileSync(file,args,{...quiet,maxBuffer:64*1024*1024,...options})?.toString('utf8').trim() ?? '';
const gitEnv = {PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_AUTHOR_NAME:'acceptance',GIT_COMMITTER_NAME:'acceptance',GIT_AUTHOR_EMAIL:'acceptance@localhost',GIT_COMMITTER_EMAIL:'acceptance@localhost'};
const git = (cwd,args,env={}) => run('/usr/bin/git',args,{cwd,env:{...gitEnv,...env}});
// PostgreSQL refuses to run as root, so a root caller hands the server to its own account.
const asRoot = process.getuid?.() === 0;
function giveToPostgres(path) {
  if (asRoot) chownSync(path,Number(run('/usr/bin/id',['-u','postgres'])),Number(run('/usr/bin/id',['-g','postgres'])));
}
function roleUrl(host,role,password,sslmode) {
  const url = new URL('postgresql://'+host+'/glorifier');
  url.username=role;
  url.password=password;
  url.searchParams.set('sslmode',sslmode);
  return url.href;
}
const pgRun = (tool,args,options) => asRoot ? run('/usr/sbin/runuser',['-u','postgres','--',join(pgBin,tool),...args],options) : run(join(pgBin,tool),args,options);
const freePort = () => new Promise(done=>{const s = createServer().listen(0,'127.0.0.1',()=>{const {port} = s.address();s.close(()=>done(port));});});

/** Work shared by all scenarios: certificates, a ledger template and one source commit. */
export async function prepareSuite({repair}) {
  const dir = mkdtempSync(join(tmpdir(),'dm-acceptance-'));chmodSync(dir,0o755);
  const tls = join(dir,'tls');mkdirSync(tls);
  const ssl = (...args) => run('/usr/bin/openssl',args,{cwd:tls});
  ssl('req','-x509','-newkey','rsa:2048','-nodes','-days','2','-subj','/CN=Digital Me acceptance CA','-keyout','ca.key','-out','ca.crt');
  ssl('req','-newkey','rsa:2048','-nodes','-subj','/CN='+NEON,'-keyout','server.key','-out','server.csr');
  writeFileSync(join(tls,'san.cnf'),'subjectAltName=DNS:'+NEON+'\n');
  ssl('x509','-req','-days','2','-in','server.csr','-CA','ca.crt','-CAkey','ca.key','-CAcreateserial','-extfile','san.cnf','-out','server.crt');
  const template = join(dir,'template');mkdirSync(template);
  giveToPostgres(template);
  // Separate credentials per role and per throwaway suite. The scheduler never receives
  // the administrator credential, and initdb gets only a private file path in its argv.
  const credentials = {admin:randomBytes(32).toString('hex'),dispatcher:randomBytes(32).toString('hex'),admission:randomBytes(32).toString('hex')};
  const passwordFile = join(dir,'pw');
  try {
    writeFileSync(passwordFile,credentials.admin+'\n',{flag:'wx',mode:0o600});
    giveToPostgres(passwordFile);
    pgRun('initdb',['-D',template,'-U','postgres','-A','scram-sha-256','--pwfile='+passwordFile,'--no-sync','-E','UTF8','--locale=C']);
  } finally {rmSync(passwordFile,{force:true});}
  for (const name of ['server.crt','server.key']) {
    cpSync(join(tls,name),join(template,name));chmodSync(join(template,name),0o600);
    giveToPostgres(join(template,name));
  }
  const port = await freePort();
  startServer(template,port,dir);
  const psql = (database,...args) => run(join(pgBin,'psql'),['-X','-q','-v','ON_ERROR_STOP=1','-h','127.0.0.1','-p',String(port),'-U','postgres','-d',database,...args],{
    env:{PGPASSWORD:credentials.admin,DM_DISPATCHER_PASSWORD:credentials.dispatcher,DM_ADMISSION_PASSWORD:credentials.admission}});
  try {
    psql('postgres','-c','CREATE DATABASE glorifier');
    psql('glorifier','-f',fileURLToPath(new URL('./dispatcher-roles.sql',import.meta.url)));
  } finally {stopServer(template);}

  // The code under test is the working tree as it stands, committed only inside this directory.
  const index = join(dir,'index');
  git(root,['read-tree','HEAD'],{GIT_INDEX_FILE:index});
  git(root,['add','-A','--','.'],{GIT_INDEX_FILE:index});
  for (const {path,hunks} of parseReviewedPatch(readReviewedPatch(repair.recipeId))) {
    let text = readFileSync(join(root,path),'utf8');
    for (const {before,after} of hunks) if (text.includes(after)) text = text.replace(after,()=>before);
    const file = join(dir,'source');writeFileSync(file,text);
    const blob = git(root,['hash-object','-w','--no-filters',file]);
    git(root,['update-index','--add','--cacheinfo','100644,'+blob+','+path],{GIT_INDEX_FILE:index});
  }
  const source = git(root,['commit-tree',git(root,['write-tree'],{GIT_INDEX_FILE:index}),'-m','acceptance source']);
  const origin = join(dir,'origin.git');
  git(dir,['init','-q','--bare',origin]);
  git(root,['push','-q',origin,source+':refs/heads/main']);
  const {privateKey,publicKey} = generateKeyPairSync('rsa',{modulusLength:2048});
  return {dir,tls,template,origin,source,publicKey,credentials,pem:privateKey.export({type:'pkcs1',format:'pem'}),close:()=>rmSync(dir,{recursive:true,force:true})};
}
function startServer(data,port,logDir) {
  const log = join(logDir,'pg-'+port+'.log');writeFileSync(log,'',{mode:0o600});giveToPostgres(log);
  pgRun('pg_ctl',['-D',data,'-w','-t','30','-l',log,'-o',`-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c ssl=on -c fsync=off -c max_connections=40`,'start'],{stdio:'ignore'});
}
const stopServer = data => pgRun('pg_ctl',['-D',data,'-w','-m','immediate','stop'],{stdio:'ignore'});

/** One isolated world: its own ledger, GitHub stand-in and worker checkout. */
export async function createWorld(suite) {
  const dir = mkdtempSync(join(suite.dir,'world-'));chmodSync(dir,0o755);
  const data = join(dir,'data'), port = await freePort();
  run('/usr/bin/cp',['-a',suite.template,data]);
  startServer(data,port,dir);
  const connection = {host:'127.0.0.1',port,database:'glorifier',user:'postgres',password:suite.credentials.admin};
  const admin = new pg.Pool({...connection,max:2});admin.on('error',()=>{});
  const gitDir = join(dir,'origin.git'), work = join(dir,'work');
  git(dir,['clone','-q','--bare',suite.origin,gitDir]);
  const github = await startFakeGithub({gitDir,publicKey:suite.publicKey});
  git(dir,['clone','-q',gitDir,work]);
  symlinkSync(join(root,'node_modules'),join(work,'node_modules'));
  const main = () => github.resolve('refs/heads/main');
  let runs = 1000;
  const workers = new Set();

  function startWorker(mode,{killAt,sha=main(),recoveryApproved=true}={}) {
    git(work,['fetch','-q','origin','main']);
    const tree = join(dir,'run-'+(++runs));
    // Each GitHub job has its own clean checkout.
    git(work,['worktree','add','-q','--detach',tree,sha]);
    symlinkSync(join(root,'node_modules'),join(tree,'node_modules'));
    const output = join(dir,'output-'+runs);writeFileSync(output,'');
    const attestation = makeRulesetAttestation({ruleset:github.state.ruleset??ruleset(),sourceSha:sha,runId:String(runs)});
    const env = {PATH:process.env.PATH,HOME:dir,TMPDIR:dir,NODE_EXTRA_CA_CERTS:join(suite.tls,'ca.crt'),
      GITHUB_REPOSITORY:'GLORIFIER7/GLORIFIER',GITHUB_REF:'refs/heads/main',GITHUB_SHA:sha,GITHUB_RUN_ID:String(runs),GITHUB_RUN_ATTEMPT:'1',
      GITHUB_EVENT_NAME:'push',GITHUB_TOKEN:'local-read-token',GITHUB_OUTPUT:output,DIGITAL_ME_DISPATCHER_ENABLED:'true',DIGITAL_ME_DISPATCHER_FREE_TIER_CONFIRMED:'true',
      DIGITAL_ME_DISPATCHER_MODE:mode,DIGITAL_ME_DISPATCHER_DATABASE_URL:roleUrl(NEON,'digital_me_dispatcher_login',suite.credentials.dispatcher,'require'),
      DIGITAL_ME_RULESET_ATTESTATION:Buffer.from(JSON.stringify(attestation)).toString('base64'),
      ...(recoveryApproved?{DIGITAL_ME_INTERRUPTION_RECOVERY_APPROVED_SOURCE_SHA:sha}:{}),
      ...(mode==='publish'?{DIGITAL_ME_APP_PRIVATE_KEY:suite.pem}:{}),
      ACCEPTANCE_GITHUB_PORT:String(github.port),ACCEPTANCE_PG_PORT:String(port),...(killAt?{ACCEPTANCE_KILL_AT:killAt}:{})};
    const child = spawn(process.execPath,['--import','tsx/esm','--import',fileURLToPath(new URL('./worker-preload.mjs',import.meta.url)),'digital-me/src/dispatcher-scheduler-entry.mjs'],{cwd:tree,env,detached:true,stdio:['ignore','pipe','pipe']});
    workers.add(child);
    let log = '';for (const stream of [child.stdout,child.stderr]) stream.on('data',chunk=>{log += chunk;});
    // A lost runner takes its whole process group with it.
    child.kill9 = () => {try{process.kill(-child.pid,'SIGKILL');}catch{/* already gone */}};
    child.done = new Promise(done=>child.on('close',(code,signal)=>{
      child.kill9();workers.delete(child);
      const line = log.split('\n').find(text=>text.startsWith('{"sourceSha"'));
      done({code,signal,log,report:line?JSON.parse(line):null,publicationRequired:readFileSync(output,'utf8').includes('publication_required=true')});
    }));
    return child;
  }
  const world = {admin,github,main,startWorker,
    work:(mode,options) => startWorker(mode,options).done,
    /** One scheduler run as the workflow wires it: a keyless tick, then publication only if it asks for it. */
    async tick(options = {}) {
      const routine = await world.work('routine');
      const publish = routine.publicationRequired ? await world.work('publish',options) : null;
      return {routine,publish};
    },
    async admit() {
      const sha = main(), {id} = github.comment('/glorifier fix',sha);
      const env = {DIGITAL_ME_ADMISSION_ENABLED:'true',GITHUB_REPOSITORY:'GLORIFIER7/GLORIFIER',GITHUB_EVENT_NAME:'issue_comment',GITHUB_REF:'refs/heads/main',GITHUB_ACTOR_ID:String(OWNER.id),GITHUB_TRIGGERING_ACTOR:OWNER.login,GITHUB_SHA:sha,GITHUB_TOKEN:'local-read-token',
        DIGITAL_ME_ADMISSION_DATABASE_URL:roleUrl('localhost','digital_me_admission',suite.credentials.admission,'verify-full')};
      const event = {action:'created',repository:{full_name:'GLORIFIER7/GLORIFIER'},sender:OWNER,comment:{id,user:OWNER,body:'/glorifier fix'},issue:{number:471,state:'open'}};
      return runAdmission({env,event},{verifyTarget:context=>verifyCodingTarget({...context,fetcher:(url,init)=>{const u = new URL(url);return fetch('http://127.0.0.1:'+github.port+u.pathname+u.search,init);}}),
        openStore:async()=>new WorkerAutopilotMissionStore({connectionString:'postgresql://local/glorifier'},{requester:'github:32674233',allowAll:false},()=>new pg.Client({...connection,user:'digital_me_admission',password:suite.credentials.admission}))});
    },
    /** The owner's own one-time grant template, with only the values it tells the owner to edit. */
    async grant(edit = sql=>sql.replaceAll('PASTE_MAIN_SHA_HERE',main()),file = 'DIGITAL-ME-REVIEWED-REPAIR-owner-grant.sql') {
      const results = await admin.query(edit(readFileSync(join(root,'docs/operations',file),'utf8')));
      return results.find(result=>result.command==='INSERT').rows;
    },
    async mission(id) {const {rows:[row]} = await admin.query('SELECT status,version::int,lease_owner,lease_expires_at,payload FROM public.glorifier_autopilot_missions WHERE id=$1',[id]);return row;},
    /** Stands in for waiting: moves every stored time of the mission back. */
    async age(id,minutes = 30) {
      const row = await world.mission(id), back = value => typeof value==='string' ? new Date(Date.parse(value)-minutes*60000).toISOString() : value;
      const p = row.payload, d = p.dispatcher;
      const payload = {...p,createdAt:back(p.createdAt),updatedAt:back(p.updatedAt),...(p.leaseExpiresAt?{leaseExpiresAt:back(p.leaseExpiresAt)}:{}),
        ...(d?{dispatcher:{...d,provenance:d.provenance?.map(event=>({...event,at:back(event.at)}))}}:{})};
      await admin.query('UPDATE public.glorifier_autopilot_missions SET payload=$2,lease_expires_at=lease_expires_at-$3::interval,updated_at=updated_at-$3::interval,created_at=created_at-$3::interval WHERE id=$1',[id,payload,minutes+' minutes']);
    },
    async revoke(id) {await admin.query('UPDATE public.digital_me_dispatcher_grants SET revoked_at=statement_timestamp() WHERE mission_id=$1 AND revoked_at IS NULL',[id]);},
    /** The other autopilot on the same table quarantines every expired lease it sees. */
    async genericLeaseRecovery() {
      return new WorkerAutopilotMissionStore({connectionString:'postgresql://local/glorifier'},{requester:'github:32674233',allowAll:true},()=>new pg.Client(connection)).recoverExpired(new Date().toISOString());
    },
    crashLedger() {stopServer(data);},
    restartLedger() {startServer(data,port,dir);},
    async close() {
      for (const child of workers) child.kill9();
      await admin.end().catch(()=>{});await github.close();
      try{stopServer(data);}catch{/* a scenario may have stopped it already */}
      rmSync(dir,{recursive:true,force:true});
    }};
  return world;
}
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
