// Workflow entry: verify the publication approval gate or fail the job.
import {verifyPublicationGateFromGitHub} from './publication-gate-reader.mjs';
try{
  const result=await verifyPublicationGateFromGitHub({env:process.env});
  console.log(JSON.stringify({status:'PUBLICATION_GATE_VERIFIED',...result}));
}catch(e){
  console.error(JSON.stringify({status:'PUBLICATION_GATE_DENIED',code:e?.code??'GATE_CHECK_FAILED'}));
  process.exitCode=1;
}
