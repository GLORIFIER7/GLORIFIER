// Governed invalidation of owner missions pinned to a superseded main.
// A mission is admitted at one exact signed main SHA and its grant is bound to that
// SHA. Once main has moved past it, the mission can never run, and leaving it
// `blocked` hides that from every report. This module never rebinds a mission or a
// grant to another commit and never touches grants: it moves the stale row to
// `failed` with an appended receipt (all prior payload and provenance kept), so the
// Founder re-admits fresh work with a new `/glorifier fix` at current main.
const repo='GLORIFIER7/GLORIFIER',owner='github:32674233',root='/repos/'+repo;
const sha=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const mission=v=>typeof v==='string'&&/^mission-coding-[a-f0-9]{64}$/.test(v);
const same=(a,b)=>JSON.stringify(a??null)===JSON.stringify(b??null);
export const MAX_INVALIDATIONS_PER_TICK=10;

function staleBase(row,sourceSha){
  if(!row||!mission(row.id)||row.requester!==owner||row.title!=='GitHub fix #471'||row.status!=='blocked'||
     !Number.isSafeInteger(row.version)||row.version<1||row.leaseOwner||row.leaseExpiresAt)return null;
  const d=row.dispatcher;
  if(d!=null&&!(d.phase==='retryable'&&Number.isSafeInteger(d.attempts)&&d.attempts>=1))return null;
  if(typeof row.objective!=='string'||row.objective.length>4096)return null;
  let o;try{o=JSON.parse(row.objective);}catch{return null;}
  if(o?.repository!==repo||o.target?.kind!=='issue'||o.target.number!==471||!sha(o.sourceSnapshotSha))return null;
  // A mission at the run's own SHA is current work, not stale.
  return o.sourceSnapshotSha===sourceSha?null:o.sourceSnapshotSha;
}

// True only when GitHub proves `current` strictly descends from `base`. A mission
// admitted after this run started (a newer main) is never invalidated.
export function createAncestry(api){
  if(typeof api!=='function')throw Error('STALE_INVALIDATION_DENIED');
  return async(base,current)=>{
    if(!sha(base)||!sha(current)||base===current)return false;
    try{
      const c=await api(root+'/compare/'+base+'...'+current+'?per_page=1');
      return c?.status==='ahead'&&Number.isSafeInteger(c.ahead_by)&&c.ahead_by>0&&c.behind_by===0&&
        c.base_commit?.sha===base&&c.merge_base_commit?.sha===base;
    }catch{return false;}
  };
}

export async function invalidateStaleMissions({rows,store,now,sourceSha,workerId,isAncestor,limit=MAX_INVALIDATIONS_PER_TICK}){
  if(!Array.isArray(rows)||rows.length>100||!sha(sourceSha)||!/^github-run-\d+$/.test(workerId??'')||
     typeof store?.get!=='function'||typeof store?.save!=='function'||typeof isAncestor!=='function'||
     !Number.isSafeInteger(now)||now<=0||!Number.isSafeInteger(limit)||limit<1||limit>MAX_INVALIDATIONS_PER_TICK)
    throw Error('STALE_INVALIDATION_DENIED');
  const out={invalidated:0,unproven:0,raced:0,denied:0,deferred:0};
  let attempts=0;
  for(const observed of rows){
    const base=staleBase(observed,sourceSha);
    if(!base)continue;
    if(attempts>=limit){out.deferred++;continue;}
    attempts++;
    try{
      if(await isAncestor(base,sourceSha)!==true){out.unproven++;continue;}
      const row=await store.get(observed.id);
      // Compare-and-set on the exact observed state; any change since the read wins.
      if(!row||row.version!==observed.version||staleBase(row,sourceSha)!==base||!same(row.dispatcher,observed.dispatcher)){out.raced++;continue;}
      const at=new Date(now).toISOString();
      const prior=row.dispatcher??{};
      const event={schemaVersion:1,missionId:row.id,repository:repo,base,workerId,maximumCostMicrousd:0,
        phase:'invalidated',outcome:'SOURCE_SUPERSEDED',supersededBy:sourceSha,at};
      const next={...row,status:'failed',updatedAt:at,lastError:'SOURCE_SUPERSEDED',
        dispatcher:{...prior,phase:'invalidated',base,supersededBy:sourceSha,
          provenance:[...(Array.isArray(prior.provenance)?prior.provenance.slice(-4):[]),event]}};
      delete next.nextRunAt;delete next.leaseOwner;delete next.leaseExpiresAt;
      const saved=await store.save(next,row.version);
      if(!saved){out.raced++;continue;}
      if(saved.status!=='failed'||saved.version!==row.version+1||saved.dispatcher?.phase!=='invalidated'){out.denied++;continue;}
      out.invalidated++;
    }catch{out.denied++;}
  }
  return {...out,readmissionRequired:out.invalidated>0,readmission:out.invalidated>0?'/glorifier fix on #471 at current main':null};
}
