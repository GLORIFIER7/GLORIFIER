import { DurableObject } from 'cloudflare:workers';
import { createA2AJsonRpcHandler, isCompatibleA2AProtocolVersion } from '../lib/a2a-v1.ts';
import { stagingCard } from './a2a-staging-card.mjs';
import { makeIngress, makeObjectHandler } from './a2a-staging-core.mjs';

export class A2AStagingTasks extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.handle=makeObjectHandler(ctx.storage,env,isCompatibleA2AProtocolVersion,createA2AJsonRpcHandler);
  }
  fetch(request) { return this.handle(request); }
}
// Requires a separately provisioned STAGING_AGENT_CARD_SIGNING_JWK secret.
export default {fetch:makeIngress(stagingCard,isCompatibleA2AProtocolVersion,{requireSignedDiscovery:true})};
