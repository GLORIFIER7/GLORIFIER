import crypto from 'node:crypto';
import { getPostgresPool } from './db/postgres';
import { applySchema } from './db/schema-setup';
import { createMemoizedAsyncInitializer } from './connection-approval';
import { registerConnection } from './connection-registry';

export const WINDSOR_SOCIAL_CONNECTORS = { facebook: 'facebook', linkedin: 'linkedin_organic', tiktok: 'tiktok_organic' } as const;
type SocialPlatform = keyof typeof WINDSOR_SOCIAL_CONNECTORS;

const initializeSocialGatewayEvents = createMemoizedAsyncInitializer(async () => {
  const db = getPostgresPool();
  await applySchema(db, `CREATE TABLE IF NOT EXISTS social_gateway_events (
    id TEXT PRIMARY KEY, platform TEXT NOT NULL, connector TEXT NOT NULL,
    event_type TEXT NOT NULL, status TEXT NOT NULL, evidence_ref TEXT,
    metadata JSONB NOT NULL DEFAULT '{}', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await applySchema(db, `CREATE INDEX IF NOT EXISTS idx_social_gateway_events_platform ON social_gateway_events(platform, created_at DESC)`);
});

export async function initializeWindsorSocialGateway() {
  await initializeSocialGatewayEvents();
  await registerConnection({
    id: 'conn-windsor-social', provider: 'windsor.ai', displayName: 'Windsor.ai Social Gateway',
    authType: 'api_key', status: process.env.WINDSOR_API_KEY ? 'authorized' : 'discovered',
    scopes: ['social-read','social-performance'], risk: 'high', requiresHumanApproval: true,
    metadata: { platforms: Object.keys(WINDSOR_SOCIAL_CONNECTORS), credentialsStoredInRegistry: false,
      secretsReturnedToClients: false, autonomousPostingEnabled: false, autonomousMessagingEnabled: false,
      autonomousAdSpendEnabled: false, humanApprovalForConsequentialActions: true, evidenceRequired: true }
  });
}

export function getWindsorSocialGatewayStatus() {
  return { provider:'windsor.ai', connectionId:'conn-windsor-social',
    configured:Boolean(process.env.WINDSOR_API_KEY),
    platforms:Object.entries(WINDSOR_SOCIAL_CONNECTORS).map(([platform,connector])=>({platform,connector,configured:Boolean(process.env.WINDSOR_API_KEY)})),
    autonomousPostingEnabled:false, autonomousMessagingEnabled:false, autonomousAdSpendEnabled:false,
    humanApprovalRequired:true, evidenceRequired:true,
    economicTruth:'social performance data is source evidence; it is not verified revenue by itself' };
}

function assertPlatform(value:string):SocialPlatform {
  if (!Object.hasOwn(WINDSOR_SOCIAL_CONNECTORS, value)) throw new Error('Unsupported Windsor social platform');
  return value as SocialPlatform;
}

export async function getWindsorSocialData(platformInput:string, fields:string[], datePreset='last_30d') {
  const platform=assertPlatform(platformInput);
  const apiKey=process.env.WINDSOR_API_KEY;
  if(!apiKey) throw new Error('WINDSOR_API_KEY is not configured');
  await initializeSocialGatewayEvents(); // Before the request, so collected data is never lost to a missing table.
  const connector=WINDSOR_SOCIAL_CONNECTORS[platform];
  const url=new URL(`https://connectors.windsor.ai/${connector}`);
  url.searchParams.set('api_key',apiKey); url.searchParams.set('fields',fields.join(',')); url.searchParams.set('date_preset',datePreset);
  const response=await fetch(url,{headers:{'User-Agent':'Windsor/1.0'},signal:AbortSignal.timeout(15_000)});
  if(!response.ok) throw new Error(`Windsor data request failed: HTTP ${response.status}`);
  const data=await response.json();
  await getPostgresPool().query(`INSERT INTO social_gateway_events(id,platform,connector,event_type,status,metadata) VALUES($1,$2,$3,'data-sync','success',$4)`,
    [crypto.randomUUID(),platform,connector,JSON.stringify({fields,datePreset})]);
  return {platform,connector,datePreset,source:'windsor.ai',observedAt:new Date().toISOString(),data};
}

/** Collects one governance cycle's Windsor observations; a failed request is reported but is no evidence. */
export async function collectWindsorEvidence() {
  const observations = [];
  let collected = false;
  for (const platform of Object.keys(WINDSOR_SOCIAL_CONNECTORS) as SocialPlatform[]) {
    try {
      observations.push(await getWindsorSocialData(platform, ['date', 'source'], 'last_30d'));
      collected = true;
    } catch (error: any) {
      observations.push({ platform, status: 'unavailable', error: error?.message || String(error) });
    }
  }
  return {
    evidence: { source: 'windsor.ai', observations, economicTruth: 'NOT VERIFIED; source observations are not revenue evidence' },
    references: collected ? ['windsor.ai:social-observations'] : [],
  };
}

export async function governValueAction(input: { objective: string; actionType?: string; evidenceRefs?: string[]; actor?: string }) {
  const { governRevenueAction } = await import('./revenue-control-plane');
  return governRevenueAction({ machine: 'social-intelligence', actionType: (input.actionType || 'propose') as any, objective: input.objective, evidenceRefs: input.evidenceRefs || [], actor: input.actor || 'human-owner' });
}
