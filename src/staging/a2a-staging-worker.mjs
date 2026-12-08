import { DurableObject } from 'cloudflare:workers';
import { buildA2AAgentCard, createA2AJsonRpcHandler, isCompatibleA2AProtocolVersion } from '../lib/a2a-v1.ts';
import { makeIngress, makeObjectHandler } from './a2a-staging-core.mjs';

// Do not import the production Worker or any provider/database runtime.
function stagingCard(origin) {
  const card=buildA2AAgentCard(origin,'0.2.5-staging',false);
  return {...card,name:'GLORIFIER A2A conformance staging',description:'Isolated synthetic task intake, listing, replay, cancellation and explicit deterministic artifact rendering and direct replies. No production data, external provider or financial access.',defaultOutputModes:['application/json','text/plain','application/octet-stream'],skills:[...card.skills.map(skill=>({...skill,description:'Record ordinary synthetic requests in isolated staging storage. Non-blocking intake remains queued; blocking intake is rejected because staging has no general execution authority. Explicit local render and direct-response operations are supported.',examples:['Submit a synthetic conformance message.']})),{id:'staging-render-artifact',name:'Render bounded staging artifacts',description:'Send a single JSON data part with operation glorifier.staging.render-artifact, format text, data, raw or file-url, and value. Text and raw accept a string; data accepts JSON. Raw is the UTF-8 bytes encoded as base64. File-url stores UTF-8 bytes locally and returns a requester-authenticated download URL; no remote URL is fetched. The explicit local operation completes without inference or external access; output is limited to 16384 bytes.',tags:['staging','deterministic','artifact'],inputModes:['application/json'],outputModes:['text/plain','application/json','application/octet-stream'],examples:['{"operation":"glorifier.staging.render-artifact","format":"text","value":"example"}']},{id:'staging-respond-message',name:'Return direct staging message',description:'Send a single JSON data part with operation glorifier.staging.respond-message and a non-empty text value up to 16384 UTF-8 bytes. Returns an agent Message without creating a Task. Returns a generated context identifier but no task identifier, provider call, or external access.',tags:['staging','deterministic','message'],inputModes:['application/json'],outputModes:['text/plain'],examples:['{"operation":"glorifier.staging.respond-message","value":"example"}']}]};
}
export class A2AStagingTasks extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.handle=makeObjectHandler(ctx.storage,env,isCompatibleA2AProtocolVersion,createA2AJsonRpcHandler);
  }
  fetch(request) { return this.handle(request); }
}
export default {fetch:makeIngress(stagingCard,isCompatibleA2AProtocolVersion)};
