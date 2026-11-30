import { DurableObject } from 'cloudflare:workers';
import { buildA2AAgentCard, createA2AJsonRpcHandler, isCompatibleA2AProtocolVersion } from '../lib/a2a-v1.ts';
import { makeIngress, makeObjectHandler } from './a2a-staging-core.mjs';

// Do not import the production Worker or any provider/database runtime.
function stagingCard(origin) {
  const card=buildA2AAgentCard(origin,'0.2.1-staging',false);
  return {...card,name:'GLORIFIER A2A conformance staging',description:'Isolated synthetic task intake, listing, replay and cancellation. No task execution, production data, external provider or financial access.',skills:card.skills.map(skill=>({...skill,description:'Record synthetic conformance tasks in isolated staging storage. Tasks never execute.',examples:['Submit a synthetic conformance message.']}))};
}
export class A2AStagingTasks extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.handle=makeObjectHandler(ctx.storage,env,isCompatibleA2AProtocolVersion,createA2AJsonRpcHandler);
  }
  fetch(request) { return this.handle(request); }
}
export default {fetch:makeIngress(stagingCard,isCompatibleA2AProtocolVersion)};
