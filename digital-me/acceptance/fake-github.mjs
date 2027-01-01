// A local stand-in for the parts of GitHub that the Digital Me dispatcher uses.
// Commits, trees, blobs and refs are real Git objects in a throwaway bare repository;
// signatures, reviews, pull requests and CI runs are simulated. It listens on
// 127.0.0.1 only and holds no credential. Nothing it reports is production evidence.
import {createServer} from 'node:http';
import {createVerify} from 'node:crypto';
import {execFileSync} from 'node:child_process';

export const REPO = 'GLORIFIER7/GLORIFIER';
export const BOT = Object.freeze({login:'glorifier-digital-me[bot]',id:359913464,type:'Bot'});
export const OWNER = Object.freeze({login:'GLORIFIER7',id:32674233,type:'User'});
export const REVIEWER = Object.freeze({login:'zernaeus',id:362188814,type:'User'});
const ROOT = '/repos/' + REPO, WEB_FLOW = Object.freeze({login:'web-flow',id:19864447});
const APP_ID = 5876036, INSTALLATION = 184709765, REPOSITORY_ID = 1377237797, RULESET = 28293483;
const CHECKS = ['Required CI','CodeQL (python, none)','CodeQL (javascript-typescript, none)','npm-security','Dependency Review','validate-and-build'];
const repoRef = Object.freeze({id:REPOSITORY_ID,full_name:REPO});
const SHA = /^[a-f0-9]{40}$/;

export function ruleset() {
  return {id:RULESET,name:'main',target:'branch',enforcement:'active',bypass_actors:[],updated_at:'2026-12-17T11:37:29.000Z',
    conditions:{ref_name:{include:['refs/heads/main'],exclude:[]}},
    rules:[{type:'deletion'},{type:'non_fast_forward'},{type:'required_signatures'},
      {type:'pull_request',parameters:{required_approving_review_count:1,dismiss_stale_reviews_on_push:true,require_last_push_approval:true,require_code_owner_review:true,required_review_thread_resolution:true}},
      {type:'required_status_checks',parameters:{strict_required_status_checks_policy:true,required_status_checks:CHECKS.map(context=>({context,integration_id:15368}))}},
      {type:'code_scanning',parameters:{code_scanning_tools:[{tool:'CodeQL',security_alerts_threshold:'high_or_higher',alerts_threshold:'errors'}]}},
      {type:'code_quality',parameters:{severity:'all'}}]};
}

export async function startFakeGithub({gitDir,publicKey}) {
  const git = (args,options={}) => execFileSync('/usr/bin/git',['--git-dir='+gitDir,...args],{maxBuffer:64*1024*1024,
    env:{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',...options.env},input:options.input,stdio:['pipe','pipe','pipe']});
  const text = (...args) => git(args).toString('utf8').trim();
  const resolve = ref => {try{return text('rev-parse','--verify','-q',ref+'^{commit}');}catch{return null;}};
  // Every outside effect that a worker caused, in order. Tests count these.
  const effects = [];
  const state = {pulls:new Map(),comments:new Map(),runs:new Map(),reviews:new Map(),checks:new Map(),authors:new Map(),
    effects,fault:null,offline:null,ciStarts:true,requests:[]};
  let nextId = 5000;
  const id = () => ++nextId;
  const refs = () => text('for-each-ref','--format=%(refname) %(objectname)','refs/heads').split('\n').filter(Boolean)
    .map(line=>line.split(' ')).map(([ref,sha])=>({ref,object:{sha,type:'commit'}}));

  function commitJson(sha) {
    if (!sha) return null;
    const [tree,parents,email,at,ct] = text('show','-s','--format=%T%n%P%n%ae%n%at%n%ct',sha).split('\n');
    const committedAt=new Date(Number(ct)*1000).toISOString();
    const list = parents ? parents.split(' ') : [];
    const files = (list.length ? text('diff-tree','-r','--no-renames','--no-commit-id',list[0],sha) : '').split('\n').filter(Boolean).map(line=>{
      const [,, ,after,kind] = line.split('\t')[0].split(' ');
      return {filename:line.split('\t')[1],status:{M:'modified',A:'added',D:'removed'}[kind],sha:after};
    });
    const author = state.authors.get(sha) ?? OWNER;
    return {sha,author,committer:WEB_FLOW,parents:list.map(parent=>({sha:parent})),files,
      commit:{tree:{sha:tree},committer:{date:committedAt},verification:{verified:true,reason:'valid',verified_at:committedAt,signature:'-----BEGIN PGP SIGNATURE-----\nstand-in\n',
        payload:`tree ${tree}\n${list.map(p=>'parent '+p+'\n').join('')}author ${author.login} <${email}> ${at} +0000\ncommitter GitHub <noreply@github.com> ${at} +0000\n\nmessage`}}};
  }
  function writeCommit({parents,treeSource,additions=[],message,author,ref,expected}) {
    const index = gitDir+'/index-'+id(), env = {GIT_INDEX_FILE:index,GIT_AUTHOR_NAME:author.login,GIT_COMMITTER_NAME:'GitHub',
      GIT_AUTHOR_EMAIL:`${author.id}+${author.login}@users.noreply.github.com`,GIT_COMMITTER_EMAIL:'noreply@github.com'};
    git(['read-tree',treeSource],{env});
    for (const {path,contents} of additions) {
      const blob = git(['hash-object','-w','--stdin'],{input:Buffer.from(contents,'base64')}).toString().trim();
      git(['update-index','--add','--cacheinfo','100644,'+blob+','+path],{env});
    }
    const tree = git(['write-tree'],{env}).toString().trim();
    const sha = git(['commit-tree',tree,...parents.flatMap(p=>['-p',p]),'-m',message],{env}).toString().trim();
    state.authors.set(sha,author);
    if (ref) git(['update-ref',ref,sha,expected ?? '']);
    return sha;
  }
  const association = pr => ({number:pr.number,base:{ref:'main',sha:pr.baseSha,repo:repoRef},head:{ref:pr.branch,sha:resolve('refs/heads/'+pr.branch)??pr.headSha,repo:repoRef}});
  function pullJson(pr) {
    const link = association(pr);
    return {number:pr.number,state:pr.state,draft:pr.draft,merged:pr.merged,merged_at:pr.mergedAt??null,merged_by:pr.mergedBy??null,merge_commit_sha:pr.mergeSha,
      user:pr.user,title:pr.title,body:pr.body,base:link.base,head:{...link.head,sha:pr.state==='closed'?pr.headSha:link.head.sha}};
  }
  function startCi(pr) {
    const run = {id:id(),check_suite_id:id(),run_attempt:1,head_branch:pr.branch,head_sha:pr.headSha,event:'pull_request',
      path:'.github/workflows/ci.yml',status:'in_progress',conclusion:null,pull_requests:[association(pr)]};
    state.runs.set(run.id,run);
  }
  const testMerge = pr => writeCommit({parents:[pr.baseSha,pr.headSha],treeSource:pr.headSha,message:'test merge',author:OWNER});

  function read(url) {
    const path = url.pathname, query = url.searchParams, rest = path.slice(ROOT.length);
    let m;
    if (path === ROOT) return {...repoRef,default_branch:'main'};
    if (rest === '/rulesets/'+RULESET) return state.ruleset ?? ruleset();
    if ((m = /^\/commits\/(main|[a-f0-9]{40})$/.exec(rest))) return commitJson(resolve(m[1]==='main'?'refs/heads/main':m[1]));
    if ((m = /^\/commits\/([a-f0-9]{40})\/check-runs$/.exec(rest))) {const list = state.checks.get(m[1]) ?? [];return {total_count:list.length,check_runs:list};}
    if ((m = /^\/contents\/(.+)$/.exec(rest))) {
      const ref = resolve(query.get('ref')), line = ref && text('ls-tree',ref,'--',decodeURIComponent(m[1]));
      if (!line) return null;
      const sha = line.split(/\s+/)[2];
      return {type:'file',path:decodeURIComponent(m[1]),sha,encoding:'base64',content:git(['cat-file','blob',sha]).toString('base64').replace(/(.{60})/g,'$1\n')};
    }
    if ((m = /^\/git\/trees\/([a-f0-9]{40})$/.exec(rest))) return {sha:m[1],truncated:false,tree:text('ls-tree',m[1]).split('\n').filter(Boolean)
      .map(line=>{const [mode,type,sha] = line.split('\t')[0].split(' ');return {mode,type,sha,path:line.split('\t')[1]};})};
    if ((m = /^\/git\/matching-refs\/heads\/(.+)$/.exec(rest))) return refs().filter(item=>item.ref.startsWith('refs/heads/'+m[1]));
    if ((m = /^\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/.exec(rest))) {
      if (!resolve(m[1]) || !resolve(m[2])) return null;
      const [behind,ahead] = text('rev-list','--left-right','--count',m[1]+'...'+m[2]).split('\t').map(Number);
      return {status:ahead&&behind?'diverged':ahead?'ahead':behind?'behind':'identical',ahead_by:ahead,behind_by:behind,
        base_commit:{sha:m[1]},merge_base_commit:{sha:text('merge-base',m[1],m[2])}};
    }
    if (rest === '/pulls') return [...state.pulls.values()].filter(pr=>'GLORIFIER7:'+pr.branch===query.get('head')).map(pullJson);
    if ((m = /^\/pulls\/(\d+)$/.exec(rest))) {
      const pr = state.pulls.get(Number(m[1]));
      return pr ? pullJson(pr) : {number:Number(m[1]),state:'closed',merged:false,user:OWNER,base:{ref:'main',repo:repoRef},head:{repo:repoRef}};
    }
    if ((m = /^\/pulls\/(\d+)\/commits$/.exec(rest))) {const pr = state.pulls.get(Number(m[1])), head = pr && pullJson(pr).head.sha;
      return pr ? text('rev-list','--reverse','--topo-order',pr.baseSha+'..'+head).split('\n').filter(Boolean).map(commitJson) : [];}
    if ((m = /^\/pulls\/(\d+)\/reviews$/.exec(rest))) return state.reviews.get(Number(m[1])) ?? [];
    if (rest === '/actions/runs') {const list = [...state.runs.values()].filter(run=>run.head_branch===query.get('branch'));return {total_count:list.length,workflow_runs:list};}
    if ((m = /^\/actions\/runs\/(\d+)\/attempts\/1\/jobs$/.exec(rest))) {const run = state.runs.get(Number(m[1]));
      return {total_count:1,jobs:[{id:run.id+100000,name:'build',run_id:run.id,run_attempt:1,head_sha:run.head_sha,status:run.status,conclusion:run.conclusion}]};}
    if ((m = /^\/check-suites\/(\d+)$/.exec(rest))) {const run = [...state.runs.values()].find(r=>r.check_suite_id===Number(m[1]));
      return {id:run.check_suite_id,app:{id:15368},head_sha:run.head_sha,head_branch:run.head_branch,pull_requests:run.pull_requests};}
    if (rest === '/issues/471') return {number:471,state:'open',url:'https://api.github.com'+ROOT+'/issues/471'};
    if ((m = /^\/issues\/comments\/(\d+)$/.exec(rest))) return state.comments.get(Number(m[1])) ?? null;
    if (rest === '/installation') return {id:INSTALLATION,app_id:APP_ID,account:{login:'GLORIFIER7'},repository_selection:'selected',permissions:{contents:'write',pull_requests:'write',metadata:'read'}};
    return undefined;
  }
  // Mutations accept only the App installation token that this stand-in issued.
  const tokens = new Set();
  function write(method,url,body,auth) {
    const path = url.pathname, conflict = message => ({status:422,body:{message}});
    if (method==='POST' && path==='/app/installations/'+INSTALLATION+'/access_tokens') {
      const [head,claims,signature] = auth.split('.');
      const valid = createVerify('RSA-SHA256').update(head+'.'+claims).verify(publicKey,Buffer.from(signature??'','base64url'));
      if (!valid || JSON.parse(Buffer.from(claims,'base64url')).iss !== String(APP_ID)) return {status:401,body:{}};
      const token = 'ghs_standin'+id();tokens.add(token);
      return {status:201,body:{token,repository_selection:'selected',repositories:[repoRef],permissions:{contents:'write',pull_requests:'write',metadata:'read'}}};
    }
    if (!tokens.has(auth)) return {status:401,body:{message:'Bad credentials'}};
    if (method==='DELETE' && path==='/installation/token') {tokens.delete(auth);return {status:204,body:null};}
    if (method==='POST' && path===ROOT+'/git/refs') {
      if (resolve(body.ref)) return conflict('Reference already exists');
      git(['update-ref',body.ref,body.sha,'0'.repeat(40)]);effects.push({kind:'branch',ref:body.ref,sha:body.sha});
      return {status:201,body:{ref:body.ref,object:{sha:body.sha,type:'commit'}}};
    }
    if (method==='POST' && path==='/graphql') {
      const input = body.variables.input, ref = 'refs/heads/'+input.branch.branchName;
      if (resolve(ref) !== input.expectedHeadOid) return {status:200,body:{data:{createCommitOnBranch:null},errors:[{type:'STALE_DATA'}]}};
      const oid = writeCommit({parents:[input.expectedHeadOid],treeSource:input.expectedHeadOid,additions:input.fileChanges.additions,message:input.message.headline,author:BOT,ref,expected:input.expectedHeadOid});
      effects.push({kind:'commit',ref,sha:oid});
      return {status:200,body:{data:{createCommitOnBranch:{commit:{oid}}}}};
    }
    if (method==='POST' && path===ROOT+'/pulls') {
      if ([...state.pulls.values()].some(pr=>pr.branch===body.head&&pr.state==='open')) return conflict('A pull request already exists');
      const pr = {number:id(),state:'open',draft:body.draft===true,merged:false,user:BOT,title:body.title,body:body.body,branch:body.head,baseSha:resolve('refs/heads/main'),headSha:resolve('refs/heads/'+body.head)};
      pr.mergeSha = testMerge(pr);state.pulls.set(pr.number,pr);
      if (state.ciStarts) startCi(pr);
      effects.push({kind:'pull',number:pr.number,branch:pr.branch});
      return {status:201,body:pullJson(pr)};
    }
    return {status:404,body:{}};
  }

  const server = createServer((request,response)=>{
    const chunks = [];
    request.on('data',chunk=>chunks.push(chunk));
    request.on('end',async()=>{
      const url = new URL(request.url,'http://127.0.0.1'), auth = (request.headers.authorization??'').replace(/^Bearer /,'');
      const send = (status,body) => {response.writeHead(status,{'content-type':'application/json'});response.end(body===null?'':JSON.stringify(body));};
      try {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined, method = request.method;
        state.requests.push(method+' '+url.pathname);
        if (state.offline?.(method,url.pathname)) return send(503,{message:'stand-in outage'});
        const fault = state.fault?.match(method,url.pathname) ? state.fault : null;
        if (fault) state.fault = null;
        // "before": the worker dies and GitHub never acted. "after": GitHub acted, the answer is lost.
        // "during": something else happens at that moment, and the worker carries on.
        if (fault?.when==='before') {fault.act();return response.destroy();}
        if (fault?.when==='during') await fault.act();
        let answer;
        if (method==='GET') {const found = read(url);answer = found===undefined||found===null ? {status:404,body:{}} : {status:200,body:found};}
        else answer = write(method,url,body,auth);
        if (fault?.when==='after') {fault.act();return response.destroy();}
        return send(answer.status,answer.body);
      } catch (error) {state.failure = error;return send(500,{message:'stand-in failure'});}
    });
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));

  return {state,effects,port:server.address().port,resolve,ruleset,
    close:()=>new Promise(done=>{server.closeAllConnections();server.close(done);}),
    comment(body,sha) {const number = id();state.comments.set(number,{id:number,body,user:OWNER,issue_url:'https://api.github.com'+ROOT+'/issues/471',created_at:'2026-12-28T00:00:00Z',updated_at:'2026-12-28T00:00:00Z'});return {id:number,sha};},
    /** A reviewer's work: CI finishes, someone approves the exact head, and someone squash-merges it into main. */
    reviewAndMerge(number,{at=Date.now(),approver=OWNER,merger=OWNER}={}) {
      const pr = state.pulls.get(number);
      pr.headSha = resolve('refs/heads/'+pr.branch);
      // Synthetic review/check times must strictly follow the final commit.
      const observedAt=Math.max(at,Date.parse(commitJson(pr.headSha).commit.verification.verified_at)+2);
      const before=new Date(observedAt-1).toISOString();
      state.checks.set(pr.headSha,CHECKS.map(name=>({id:id(),name,app:{id:15368},head_sha:pr.headSha,status:'completed',conclusion:'success',completed_at:before})));
      state.reviews.set(number,[{id:id(),user:approver,state:'APPROVED',commit_id:pr.headSha,submitted_at:before}]);
      const main = resolve('refs/heads/main');
      if (text('merge-base',main,pr.headSha)!==main) throw Error('Branch is not up to date with main');
      pr.mergeSha = writeCommit({parents:[main],treeSource:pr.headSha,message:pr.title,author:OWNER,ref:'refs/heads/main',expected:main});
      Object.assign(pr,{state:'closed',draft:false,merged:true,mergedBy:merger,mergedAt:new Date(observedAt).toISOString()});
      return pr.mergeSha;
    },
    /** Something other than Digital Me writes to a branch. */
    foreignCommit(ref) {const tip = resolve(ref);return writeCommit({parents:[tip],treeSource:tip,additions:[{path:'README.md',contents:Buffer.from('not ours\n').toString('base64')}],message:'foreign',author:OWNER,ref,expected:tip});},
    closePull(number) {const pr = state.pulls.get(number);pr.headSha = resolve('refs/heads/'+pr.branch);pr.state = 'closed';},
    /** An unrelated change lands on main. */
    moveMain(path='README.md') {const main = resolve('refs/heads/main');
      return writeCommit({parents:[main],treeSource:main,additions:[{path,contents:Buffer.from('unrelated '+id()+'\n').toString('base64')}],message:'unrelated',author:OWNER,ref:'refs/heads/main',expected:main});},
    /** GitHub's "Update branch" button: a signed merge of main into the draft's branch. */
    updateBranch(number) {const pr = state.pulls.get(number), ref = 'refs/heads/'+pr.branch, head = resolve(ref), main = resolve('refs/heads/main');
      const tree = git(['merge-tree','--write-tree',head,main]).toString().trim().split('\n')[0];
      const merged = writeCommit({parents:[head,main],treeSource:tree,message:'Merge main',author:OWNER,ref,expected:head});
      pr.headSha = merged;pr.baseSha = main;return merged;},
  };
}
