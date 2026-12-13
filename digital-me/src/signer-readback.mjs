import { pathToFileURL } from 'node:url';
import { appJwt } from './operator.mjs';

const repo='GLORIFIER7/GLORIFIER',root='/repos/'+repo;
const sha=s=>typeof s==='string'&&/^[a-f0-9]{40}$/.test(s);
const check=(ok,reason)=>{if(!ok)throw Error(reason);};

// Administrative cutover probe, not a publication or mission. The only
// mutations are issuing and revoking a single short-lived read token.
export async function verifyPublishingSigner(env=process.env,{fetcher=fetch,sign=appJwt,now=Date.now}={}){
  check(env.GITHUB_REPOSITORY===repo&&env.GITHUB_REF==='refs/heads/main'&&
    env.GITHUB_EVENT_NAME==='workflow_dispatch'&&env.GITHUB_ACTOR_ID==='32674233'&&
    env.GITHUB_TRIGGERING_ACTOR==='GLORIFIER7'&&env.GITHUB_RUN_ATTEMPT==='1'&&
    env.DIGITAL_ME_CONFIRM_SIGNER_READBACK==='true'&&sha(env.GITHUB_SHA),'SIGNER_READBACK_CONTEXT_DENIED');
  const jwt=sign('5876036',env.DIGITAL_ME_APP_PRIVATE_KEY);
  async function request(path,token,method='GET',body){
    const response=await fetcher('https://api.github.com'+path,{method,redirect:'error',
      signal:AbortSignal.timeout(10000),headers:{Authorization:'Bearer '+token,
        Accept:'application/vnd.github+json','Content-Type':'application/json','X-GitHub-Api-Version':'2022-11-28'},
      ...(body?{body:JSON.stringify(body)}:{})});
    check(response.ok,'SIGNER_READBACK_REQUEST_DENIED');
    return response.status===204?null:response.json();
  }
  const installation=await request(root+'/installation',jwt);
  check(installation?.id===184709765&&installation.app_id===5876036&&
    installation.account?.login==='GLORIFIER7'&&installation.repository_selection==='selected'&&
    installation.suspended_at==null,'SIGNER_READBACK_INSTALLATION_DENIED');
  const issued=await request('/app/installations/184709765/access_tokens',jwt,'POST',{
    repositories:['GLORIFIER'],permissions:{contents:'read'},
  });
  const token=issued?.token;
  check(typeof token==='string'&&token.length>0,'SIGNER_READBACK_TOKEN_MISSING');
  try{
    const expires=Date.parse(issued.expires_at),clock=now();
    check(Number.isFinite(expires)&&expires>clock&&expires-clock<=3605000&&
      issued.permissions?.contents==='read'&&
      Object.entries(issued.permissions).every(([k,v])=>['contents','metadata'].includes(k)&&v==='read')&&
      Array.isArray(issued.repositories)&&issued.repositories.length===1&&
      issued.repositories[0]?.full_name===repo,'SIGNER_READBACK_SCOPE_DENIED');
    const current=await request(root+'/commits/main',token);
    check(current?.sha===env.GITHUB_SHA&&current.commit?.verification?.verified===true&&
      current.commit?.verification?.reason==='valid','SIGNER_READBACK_MAIN_DENIED');
  }finally{
    check(await request('/installation/token',token,'DELETE')===null,'SIGNER_READBACK_REVOKE_UNCONFIRMED');
  }
  return Object.freeze({status:'PUBLISHING_SIGNER_READBACK_VERIFIED',appId:5876036,
    installationId:184709765,sourceSha:env.GITHUB_SHA,published:false,missionDispatched:false});
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  verifyPublishingSigner().then(x=>console.log(JSON.stringify(x))).catch(()=>{
    console.error('SIGNER_READBACK_FAILED_CLOSED');process.exitCode=1;
  });
}
