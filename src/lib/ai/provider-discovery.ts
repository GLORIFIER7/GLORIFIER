import { MIMO_BASE, mimoProvider } from './providers/mimo.ts';
import { stripTrailingSlashes } from '../linear-string.js';
import { createHash, randomUUID } from 'node:crypto';
import { recordConnectionEvent, registerConnection, registerConnectionWithEventAtomically, withdrawConnectionAuthorizationOutsideGeneration } from '../connection-registry.ts';
import { redactUrlCredentials } from '../credential-redaction.ts';
import { ollamaModelNames, ollamaServerUrl } from './ollama-endpoint.ts';
import { parseProviderEndpoint } from './provider-endpoint.ts';
import { servedModelEvidence } from './completion.ts';

export type ProviderAvailability = 'available' | 'unconfigured' | 'quota_exhausted' | 'rate_limited' | 'auth_failure' | 'capability_mismatch' | 'unreachable' | 'error';
export interface DiscoveredProvider { id:string; name:string; kind:'native'|'openai-compatible'|'router'|'self-hosted'; endpoint:string; configured:boolean; authenticated:boolean; availability:ProviderAvailability; capabilities:string[]; models:string[]; latencyMs:number|null; lastCheckedAt:string|null; cooldownUntil:string|null; reason:string|null; authorization:'configured'|'pending'|'not-configured'; inferenceVerifiedAt?:string|null; }
interface ProviderDefinition { id:string; name:string; kind:DiscoveredProvider['kind']; endpoint:string; keyEnv?:string; baseUrlEnv?:string; modelEnv?:string; workspaceIdEnv?:string; defaultModel?:string; capabilities:string[]; }

const definitions: ProviderDefinition[] = [
 {id:'openai',name:'OpenAI',kind:'openai-compatible',endpoint:'https://api.openai.com/v1',keyEnv:'OPENAI_API_KEY',baseUrlEnv:'OPENAI_BASE_URL',modelEnv:'OPENAI_MODEL',defaultModel:'gpt-4o',capabilities:['chat','reasoning','code']},
 {id:'gemini',name:'Google Gemini',kind:'native',endpoint:'https://generativelanguage.googleapis.com/v1beta',keyEnv:'GEMINI_API_KEY',modelEnv:'GEMINI_MODEL',defaultModel:'gemini-3.1-flash-lite',capabilities:['chat','reasoning','multimodal','code']},
 {id:'anthropic',name:'Anthropic Claude',kind:'native',endpoint:'https://api.anthropic.com/v1',keyEnv:'ANTHROPIC_API_KEY',modelEnv:'ANTHROPIC_MODEL',workspaceIdEnv:'ANTHROPIC_WORKSPACE_ID',defaultModel:'claude-opus-5',capabilities:['chat','reasoning','code']},
 {id:'meta',name:'Meta / Llama',kind:'openai-compatible',endpoint:'',keyEnv:'META_API_KEY',baseUrlEnv:'META_BASE_URL',modelEnv:'META_MODEL',capabilities:['chat','reasoning','code']},
 {id:'qwen',name:'Alibaba Qwen',kind:'openai-compatible',endpoint:'',keyEnv:'QWEN_API_KEY',baseUrlEnv:'QWEN_BASE_URL',modelEnv:'QWEN_MODEL',capabilities:['chat','reasoning','code']},
 {id:'xai',name:'xAI',kind:'openai-compatible',endpoint:'https://api.x.ai/v1',keyEnv:'XAI_API_KEY',baseUrlEnv:'XAI_BASE_URL',modelEnv:'XAI_MODEL',defaultModel:'grok-4',capabilities:['chat','reasoning','code']},
 {id:'mistral',name:'Mistral AI',kind:'openai-compatible',endpoint:'https://api.mistral.ai/v1',keyEnv:'MISTRAL_API_KEY',baseUrlEnv:'MISTRAL_BASE_URL',modelEnv:'MISTRAL_MODEL',defaultModel:'mistral-large-latest',capabilities:['chat','reasoning','code']},
 {id:'deepseek',name:'DeepSeek',kind:'openai-compatible',endpoint:'https://api.deepseek.com/v1',keyEnv:'DEEPSEEK_API_KEY',baseUrlEnv:'DEEPSEEK_BASE_URL',modelEnv:'DEEPSEEK_MODEL',capabilities:['chat','reasoning','code']},
 {id:'groq',name:'Groq',kind:'openai-compatible',endpoint:'https://api.groq.com/openai/v1',keyEnv:'GROQ_API_KEY',baseUrlEnv:'GROQ_BASE_URL',modelEnv:'GROQ_MODEL',defaultModel:'llama-4-scout',capabilities:['chat','reasoning','code']},
 {id:'together',name:'Together AI',kind:'openai-compatible',endpoint:'',keyEnv:'TOGETHER_API_KEY',baseUrlEnv:'TOGETHER_BASE_URL',modelEnv:'TOGETHER_MODEL',capabilities:['chat','reasoning','code']},
 {id:'fireworks',name:'Fireworks AI',kind:'openai-compatible',endpoint:'',keyEnv:'FIREWORKS_API_KEY',baseUrlEnv:'FIREWORKS_BASE_URL',modelEnv:'FIREWORKS_MODEL',capabilities:['chat','reasoning','code']},
 {id:'openrouter',name:'OpenRouter',kind:'router',endpoint:'https://openrouter.ai/api/v1',keyEnv:'OPENROUTER_API_KEY',baseUrlEnv:'OPENROUTER_BASE_URL',modelEnv:'OPENROUTER_MODEL',capabilities:['chat','reasoning','code','multimodal','provider-failover']},
 {id:'huggingface',name:'Hugging Face Inference Providers',kind:'router',endpoint:'https://router.huggingface.co/v1',keyEnv:'HF_TOKEN',baseUrlEnv:'HF_BASE_URL',modelEnv:'HF_MODEL',capabilities:['chat','reasoning','code']},
 {id:'llmsrelay',name:'LLMsRelay',kind:'router',endpoint:'https://api.llmsrelay.com/v1',keyEnv:'LLMSRELAY_API_KEY',baseUrlEnv:'LLMSRELAY_BASE_URL',modelEnv:'LLMSRELAY_MODEL',defaultModel:'claude-sonnet-4.6',capabilities:['chat','reasoning','code','provider-gateway']},
 {id:'nvidia',name:'NVIDIA NIM / Nemotron',kind:'openai-compatible',endpoint:'https://integrate.api.nvidia.com/v1',keyEnv:'NVIDIA_API_KEY',baseUrlEnv:'NVIDIA_BASE_URL',modelEnv:'NVIDIA_MODEL',defaultModel:'nvidia/nemotron-3.5-super-vl-120b-a12b',capabilities:['chat','reasoning','code','agent','tool-calling','long-context']},
 {id:'ollama',name:'Ollama / self-hosted',kind:'self-hosted',endpoint:'http://localhost:11434',keyEnv:'OLLAMA_AUTH_TOKEN',baseUrlEnv:'OLLAMA_BASE_URL',modelEnv:'OLLAMA_MODELS',capabilities:['chat','reasoning','code','self-hosted']}
];
const snapshot = new Map<string, DiscoveredProvider>();
// Bind successful discovery to the exact server-side configuration, never expose these hashes.
const snapshotConfiguration = new Map<string, string>();
// Inference proof is bound to the configuration generation, so a disable and re-enable that was
// observed in between requires fresh inference even when the settings are identical.
const inferenceVerifiedGeneration = new Map<string, string>();
const inferenceVerifiedAt = new Map<string, number>();
const AUTOMATIC_TELEMETRY_INTERVAL_MS = 60 * 60 * 1000;
const lastPersistedProbe = new Map<string, { fingerprint: string; modelIds: ReadonlySet<string>; lastAutomaticAt?: number }>();
const probeWrites = new Map<string, Promise<void>>();

async function recordProviderProbe(provider: DiscoveredProvider, actor: string, automatic: boolean) {
 const connectionId = 'provider-' + provider.id;
 const details = {
  availability: provider.availability, authenticated: provider.authenticated, latencyMs: provider.latencyMs, models: provider.models,
 };
 // The availability class retains meaningful failure transitions. Timing and
 // free-form diagnostics are not event identity; diagnostics remain in the registry.
 const fingerprint = JSON.stringify([
  provider.endpoint, provider.configured, provider.authorization, provider.availability,
  provider.authenticated,
 ]);
 const modelIds = new Set(provider.models);
 const previous = probeWrites.get(provider.id);
 const write = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
  const last = lastPersistedProbe.get(provider.id);
  if (automatic && last?.fingerprint === fingerprint && last.lastAutomaticAt !== undefined &&
      performance.now() - last.lastAutomaticAt < AUTOMATIC_TELEMETRY_INTERVAL_MS &&
      modelIds.size === last.modelIds.size && provider.models.every((id) => last.modelIds.has(id))) return;
  await recordConnectionEvent(connectionId, 'provider_discovery_probe', actor, details);
  lastPersistedProbe.set(provider.id, {
   fingerprint,
   modelIds,
   lastAutomaticAt: automatic ? performance.now() : last?.lastAutomaticAt,
  });
 });
 probeWrites.set(provider.id, write);
 try {
  await write;
 } finally {
  if (probeWrites.get(provider.id) === write) probeWrites.delete(provider.id);
 }
}

const NVIDIA_INFERENCE_VERIFICATION_TTL_MS = 15 * 60 * 1000;
const env = (name?:string) => name ? process.env[name]?.trim() || '' : '';
const endpointFor = (d:ProviderDefinition) => env(d.baseUrlEnv) || d.endpoint;

/** Build a model-list URL only after validating the entire configured address. */
function providerRequestUrl(endpoint: string, route: string, query: Record<string, string> = {}): string {
 const parsed = parseProviderEndpoint(endpoint);
 parsed.pathname = stripTrailingSlashes(parsed.pathname) + route;
 for (const [key, value] of Object.entries(query)) parsed.searchParams.set(key, value);
 return parsed.toString();
}

function modelListUrl(endpoint: string): string {
 return providerRequestUrl(endpoint, '/models');
}

/** Expose endpoint identity without leaking userinfo, query credentials, or fragments. */
function safeEndpointForDiagnostics(endpoint: string): string {
 if (!endpoint.trim()) return '';
 try {
  const parsed = parseProviderEndpoint(endpoint);
  return parsed.toString().replace(/\/$/, '');
 } catch {
  return '[invalid provider endpoint]';
 }
}

/** Scrub configured credentials and common credential-shaped values from provider diagnostics. */
function redactProviderDiagnostic(value: string): string {
 let safe = value;
 for (const definition of definitions) {
  const secret = env(definition.keyEnv);
  if (secret) safe = safe.split(secret).join('[REDACTED]');
 }
 safe = safe
  .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
  .replace(/(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]*/gi, '$1?[REDACTED]')
  .replace(/([?&](?:key|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|credential|signature|token|secret|password)=)[^&#\s]+/gi, '$1[REDACTED]')
  .replace(/((?:api[_-]?key|access[_-]?token|token|secret|password)\s*[:=]\s*["']?)[^"'&,\s}]+/gi, '$1[REDACTED]')
  .replace(/((?:authorization\s*:\s*bearer\s+|bearer\s+))[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]');
 return safe.slice(0, 300);
}
/** Keep registry failures diagnosable without logging the database URL or any URL credentials. */
function redactRegistryDiagnostic(error: unknown): string {
 let message = error instanceof Error ? error.message : String(error);
 const databaseUrl = process.env.DATABASE_URL?.trim();
 if (databaseUrl) message = message.split(databaseUrl).join('[REDACTED]');
 return redactProviderDiagnostic(redactUrlCredentials(message));
}
function providerConfigurationFingerprint(d: ProviderDefinition): string {
 const material = [endpointFor(d), d.keyEnv ? env(d.keyEnv) : '', env((d.id === 'huggingface' ? 'HF' : d.id.toUpperCase()) + '_AUTHORIZED'), env(d.workspaceIdEnv), env(d.modelEnv)];
 // The NVIDIA adapter consumes raw configuration values; do not normalize away a change.
 if (d.id === 'nvidia') material.push(...['NVIDIA_API_KEY', 'NVIDIA_BASE_URL', 'NVIDIA_MODEL', 'NVIDIA_AUTHORIZED'].map(key => process.env[key] ?? ''));
 return createHash('sha256').update(material.join('\u0000')).digest('hex');
}
// The configuration fingerprint covers the raw API key, so it is never persisted. Registry
// rows carry a random generation instead. A new generation is minted whenever a changed
// configuration is observed, including a return to an earlier one, so evidence captured
// before a change is never accepted after it, and a superseded row never matches.
const observedConfigurations = new Map<string, { fingerprint: string; generation: string }>();
function observeConfigurationGeneration(d: ProviderDefinition): string {
 const fingerprint = providerConfigurationFingerprint(d);
 let observed = observedConfigurations.get(d.id);
 if (observed?.fingerprint !== fingerprint) {
  observed = { fingerprint, generation: randomUUID() };
  observedConfigurations.set(d.id, observed);
 }
 return observed.generation;
}
// Withdraw a persisted authorization that is outside the current configuration generation
// (superseded, or written before generations existed); a row verified for the current
// configuration stays. Failures are logged, not thrown, so discovery still completes, and
// the next discovery for the current configuration rewrites the row.
const SUPERSEDED_WITHDRAWAL_ATTEMPTS = 3;
async function withdrawSupersededAuthorization(definition: ProviderDefinition): Promise<void> {
 try {
  // A rollback because the configuration changed again is retried against the newer generation,
  // so an even older authorization is not left in place. Bounded for continuous rotation.
  for (let attempt = 0; attempt < SUPERSEDED_WITHDRAWAL_ATTEMPTS; attempt++) {
   const generation = observeConfigurationGeneration(definition);
   const outcome = await withdrawConnectionAuthorizationOutsideGeneration('provider-' + definition.id, generation, {
    authorization: 'pending',
    availability: 'unreachable',
    inferenceVerified: false,
    reason: 'Provider configuration changed; authorization recorded for a superseded configuration was withdrawn.',
   }, () => observeConfigurationGeneration(definition) === generation);
   if (outcome !== 'superseded') return;
  }
  console.warn('[ProviderDiscovery] NVIDIA configuration kept changing; withdrawing superseded authorization is left to the next discovery.');
 } catch (error) {
  console.warn('[ProviderDiscovery] Could not withdraw superseded NVIDIA authorization from the connection registry:', redactRegistryDiagnostic(error));
 }
}
function isNvidiaInferenceVerificationFresh(definition: ProviderDefinition): boolean {
 const verifiedAt = inferenceVerifiedAt.get(definition.id);
 const now = Date.now();
 return typeof verifiedAt === 'number'
  && Number.isFinite(verifiedAt)
  && now >= verifiedAt
  && now - verifiedAt <= NVIDIA_INFERENCE_VERIFICATION_TTL_MS
  && inferenceVerifiedGeneration.get(definition.id) === observeConfigurationGeneration(definition);
}

function classify(status: number, body: string): ProviderAvailability {
  if (status === 401 || status === 403) {
    return 'auth_failure';
  }
  if (status === 402 || (status === 400 && /spend|billing|credit|quota/i.test(body))) {
    return 'quota_exhausted';
  }
  if (status === 429) {
    return /quota|credit|exhaust/i.test(body) ? 'quota_exhausted' : 'rate_limited';
  }
  if (status >= 500) {
    return 'unreachable';
  }
  return status >= 400 ? 'error' : 'available';
}
function reasonFor(
  status: number,
  body: string,
  availability: ProviderAvailability,
): string | null {
  if (availability === 'available') {
    return null;
  }
  if (status === 401) {
    return 'invalid_or_expired_api_key';
  }
  if (status === 403) {
    return 'api_key_forbidden_or_access_denied';
  }
  if (status === 402 || (status >= 400 && status < 500 && /spend|billing|credit|quota/i.test(body))) {
    return 'quota_or_billing_limit';
  }
  if (status === 429) {
    return /quota|credit|exhaust/i.test(body) ? 'quota_exhausted' : 'rate_limited';
  }
  if (status >= 500) {
    return 'provider_service_error';
  }
  return redactProviderDiagnostic(body);
}
const MAX_PROVIDER_CATALOG_BYTES = 2 * 1024 * 1024;
async function fetchJson(url: string, headers: Record<string, string>, init: RequestInit = {}) {
 // Credentials are bound to the configured origin; don't follow an upstream redirect.
 const response = await fetch(url, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
 if (Number(response.headers.get('content-length') || 0) > MAX_PROVIDER_CATALOG_BYTES) {
  await response.body?.cancel().catch(() => undefined);
  throw new Error('provider_catalog_response_too_large');
 }
 const reader = response.body?.getReader();
 const chunks: Uint8Array[] = [];
 let size = 0;
 if (reader) {
  try {
   for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_PROVIDER_CATALOG_BYTES) throw new Error('provider_catalog_response_too_large');
    chunks.push(value);
   }
  } catch (error) {
   await reader.cancel().catch(() => undefined);
   throw error;
  } finally { reader.releaseLock(); }
 }
 let text: string;
 try {
  text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
 } catch {
  // Malformed bytes cannot prove a model catalog or provide diagnostic text.
  // Keep the HTTP status so authentication and quota failures remain visible.
  return { response, text: '', body: null };
 }
 let body: any = null;
 try { body = JSON.parse(text); } catch { /* unsupported response */ }
 return { response, text, body };
}
async function probe(d:ProviderDefinition):Promise<DiscoveredProvider> {
 const requestEndpoint=endpointFor(d), endpoint=safeEndpointForDiagnostics(requestEndpoint), checked=new Date().toISOString();
 const credentialConfigured=Boolean(d.keyEnv ? env(d.keyEnv) : true);
 const endpointConfigured=Boolean(requestEndpoint);
 const configured=credentialConfigured && endpointConfigured;
 if(!configured)return {id:d.id,name:d.name,kind:d.kind,endpoint,configured:false,authenticated:false,availability:'unconfigured',capabilities:d.capabilities,models:[],latencyMs:null,lastCheckedAt:checked,cooldownUntil:null,reason:!credentialConfigured?'No server-side credential configured.':d.baseUrlEnv?`Provider base URL is missing; configure ${d.baseUrlEnv} before probing.`:'Provider endpoint is missing; configure a provider endpoint before probing.',authorization:'not-configured'};
 const started=Date.now();
 try {
  // Validate before native Ollama normalization, which strips query/fragment.
  parseProviderEndpoint(requestEndpoint);
  let result:{response:Response;text:string;body:any};
  if(d.id==='gemini') result=await fetchJson(providerRequestUrl(requestEndpoint, '/models'),{accept:'application/json','x-goog-api-key':env(d.keyEnv)});
  else if(d.id==='anthropic') result=await fetchJson(providerRequestUrl(requestEndpoint, '/models'),{accept:'application/json','x-api-key':env(d.keyEnv),'anthropic-version':'2023-06-01',...(env(d.workspaceIdEnv)?{'anthropic-workspace-id':env(d.workspaceIdEnv)}:{})});
  else if(d.id==='ollama') result=await fetchJson(providerRequestUrl(ollamaServerUrl(requestEndpoint), '/api/tags'),{accept:'application/json',...(env(d.keyEnv)?{authorization:'Bearer '+env(d.keyEnv)}:{})});
  else result=await fetchJson(modelListUrl(requestEndpoint),{accept:'application/json',authorization:'Bearer '+env(d.keyEnv)});
  let availability=classify(result.response.status,result.text);
  const hasSupportedModelList = Array.isArray(result.body?.data) || Array.isArray(result.body?.models);
  const protocolError = result.response.ok && !hasSupportedModelList;
  if (protocolError) availability = 'error';
  const diagnosticReason = protocolError ? 'invalid_model_list_response' : reasonFor(result.response.status,result.text,availability);
  const rawModels=Array.isArray(result.body?.data)?result.body.data.map((m:any)=>String(m.id||m.name||'')).filter(Boolean):Array.isArray(result.body?.models)?result.body.models.map((m:any)=>String(m.name||m.model||'')).filter(Boolean):[];
  const models=d.id==='gemini'
    ? rawModels.map((model:string)=>model.replace(/^models\//,''))
    : d.id==='ollama' ? ollamaModelNames(rawModels) : rawModels;

  // NVIDIA model-list access only proves endpoint reachability, not credential validity
  // for inference. The explicit authorization flag remains separate; the first actual
  // inference is attempted only as part of a separately authorized user request.
  if(d.id==='nvidia') {
   return {id:d.id,name:d.name,kind:d.kind,endpoint,configured:true,authenticated:false,availability,capabilities:d.capabilities,models,latencyMs:Date.now()-started,lastCheckedAt:checked,cooldownUntil:null,reason:availability==='available'?'NVIDIA credential not verified by read-only model discovery; inference verification requires a separately authorized user request.':diagnosticReason,authorization:'pending'};
  }
  return {id:d.id,name:d.name,kind:d.kind,endpoint,configured:true,authenticated:result.response.ok && hasSupportedModelList,availability,capabilities:d.capabilities,models,latencyMs:Date.now()-started,lastCheckedAt:checked,cooldownUntil:null,reason:diagnosticReason,authorization:process.env[(d.id==='huggingface'?'HF':d.id.toUpperCase())+'_AUTHORIZED']==='true'?'configured':'pending'};
 } catch(error) { return {id:d.id,name:d.name,kind:d.kind,endpoint,configured:true,authenticated:false,availability:'unreachable',capabilities:d.capabilities,models:[],latencyMs:Date.now()-started,lastCheckedAt:checked,cooldownUntil:null,reason:redactProviderDiagnostic(error instanceof Error?error.message:String(error)),authorization:'pending'}; }
}
export function captureProviderInferenceVerification(providerId: string): ((requestedModel?: string, servedModel?: string) => Promise<void>) | undefined {
 if (providerId !== 'nvidia' || process.env.NVIDIA_AUTHORIZED !== 'true') return;
 const definition = definitions.find((candidate) => candidate.id === providerId);
 if (!definition || !env(definition.keyEnv) || !endpointFor(definition)) return;
 const fingerprint = providerConfigurationFingerprint(definition);
 const generation = observeConfigurationGeneration(definition);
 let used = false;
 return async (requestedModel, servedModel) => {
  if (used) return;
  used = true;
  await recordProviderInferenceVerification(definition, fingerprint, generation, requestedModel, servedModel);
 };
}

async function recordProviderInferenceVerification(definition: ProviderDefinition, fingerprint: string, generation: string, requestedModel?: string, servedModel?: string): Promise<void> {
 const providerId = definition.id;
 const isCurrent = () => process.env.NVIDIA_AUTHORIZED === 'true' &&
  observeConfigurationGeneration(definition) === generation;
 if (!isCurrent()) return;
 const current = (snapshotConfiguration.get(providerId) === fingerprint ? snapshot.get(providerId) : undefined) ?? {
  id: definition.id,
  name: definition.name,
  kind: definition.kind,
  endpoint: safeEndpointForDiagnostics(endpointFor(definition)),
  configured: true,
  authenticated: false,
  availability: 'unreachable' as const,
  capabilities: definition.capabilities,
  models: [],
  latencyMs: null,
  lastCheckedAt: null,
  cooldownUntil: null,
  reason: 'Inference has not yet been verified.',
  authorization: 'pending' as const,
 };
 const verifiedAt = new Date().toISOString();
 inferenceVerifiedAt.set(providerId, Date.parse(verifiedAt));
 inferenceVerifiedGeneration.set(providerId, generation);
 snapshotConfiguration.set(providerId, fingerprint);
 // A reported snapshot is evidence, not a newly discovered routing candidate.
 const normalizedModel = typeof requestedModel === 'string' ? requestedModel.trim() : '';
 const models = normalizedModel
  ? [...new Set([...current.models, normalizedModel])]
  : current.models;
 snapshot.set(providerId, {
  ...current,
  configured: true,
  authenticated: true,
  availability: 'available',
  authorization: 'configured',
  models,
  reason: null,
  lastCheckedAt: verifiedAt,
  inferenceVerifiedAt: verifiedAt,
 });

 // Keep the persistent connection registry consistent with the successful,
 // explicitly authorized NVIDIA inference evidence. Registry write failures
 // must not erase or misreport the successful provider response. The authorized
 // row and its verification event commit together, and only while this exact
 // configuration is still current; otherwise neither is published.
 if (!process.env.DATABASE_URL) return;
 try {
  const evidence = servedModelEvidence(normalizedModel, servedModel);
  const verificationExpiresAt = new Date(Date.parse(verifiedAt) + NVIDIA_INFERENCE_VERIFICATION_TTL_MS).toISOString();
  const committed = await registerConnectionWithEventAtomically({
   id: 'provider-nvidia',
   provider: providerId,
   displayName: definition.name,
   authType: 'api_key',
   status: 'authorized',
   scopes: definition.capabilities,
   risk: 'high',
   accountRef: null,
   expiresAt: null,
   lastVerifiedAt: verifiedAt,
   requiresHumanApproval: true,
   metadata: {
    registryType: 'global-provider',
    kind: definition.kind,
    endpoint: safeEndpointForDiagnostics(endpointFor(definition)),
    availability: 'available',
    models,
    lastInferenceModel: evidence.servedModel,
    lastInferenceRequestedModel: normalizedModel || null,
    lastInferenceModelVerification: evidence.servedModelVerification,
    inferenceVerified: true,
    inferenceVerifiedAt: verifiedAt,
    inferenceVerificationExpiresAt: verificationExpiresAt,
    authorization: 'configured',
    configurationGeneration: generation,
   },
  }, {
   eventType: 'provider_inference_verified',
   actor: 'provider-registry',
   details: {
    modelId: evidence.servedModel,
    requestedModel: normalizedModel || null,
    servedModel: evidence.servedModel,
    servedModelVerification: evidence.servedModelVerification,
    verifiedAt,
    verificationExpiresAt,
    evidence: 'successful inference response after explicit NVIDIA_AUTHORIZED=true configuration',
   },
  }, isCurrent);
  // A change that lands while COMMIT is in flight cannot roll it back; withdraw the row instead.
  if (committed && !isCurrent()) await withdrawSupersededAuthorization(definition);
 } catch (error) {
  console.warn('[ProviderDiscovery] Could not persist NVIDIA inference verification to the connection registry:', redactRegistryDiagnostic(error));
 }
}
// Keep MiMo out of probe definitions, environment reads, connection writes and telemetry.
const disabledMiMo = (): DiscoveredProvider => {
  return {
    id: mimoProvider.id, name: mimoProvider.name, kind: 'native', endpoint: MIMO_BASE,
    configured: false, authenticated: false, authorization: 'not-configured',
    availability: 'unconfigured', capabilities: [], models: [], latencyMs: null,
    lastCheckedAt: null, cooldownUntil: null, reason: 'Disabled pending verified zero-cost access.',
  };
};

export function getGlobalProviderDiscoverySnapshot():DiscoveredProvider[] {
 return definitions.map<DiscoveredProvider>(d => {
  // Reading the snapshot observes the configuration, so a change is noticed even if it is
  // reverted before the next discovery or verification.
  observeConfigurationGeneration(d);
  const endpoint = safeEndpointForDiagnostics(endpointFor(d));
  const configured = Boolean((d.keyEnv ? env(d.keyEnv) : true) && endpointFor(d));
  const stored = snapshot.get(d.id);
  if (!stored) {
   return {
    id:d.id,name:d.name,kind:d.kind,endpoint,configured,authenticated:false,
    availability:configured?'unreachable':'unconfigured',capabilities:d.capabilities,
    models:[],latencyMs:null,lastCheckedAt:null,cooldownUntil:null,
    reason:'Not probed yet.',authorization:configured?'pending':'not-configured',
    ...(d.id === 'nvidia' ? { inferenceVerifiedAt: null } : {}),
   };
  }
  if (!configured || snapshotConfiguration.get(d.id) !== providerConfigurationFingerprint(d)) {
   return {
    ...stored, endpoint, configured, authenticated:false,
    availability:configured?'unreachable':'unconfigured',
    authorization:configured?'pending':'not-configured', models:[],
    reason:'Provider configuration changed; fresh discovery required.',
    ...(d.id === 'nvidia' ? { inferenceVerifiedAt: null } : {}),
   };
  }
  if (d.id === 'nvidia' && stored.authenticated && stored.authorization === 'configured'
    && !isNvidiaInferenceVerificationFresh(d)) {
   const verifiedAt = inferenceVerifiedAt.get(d.id);
   return {
    ...stored,
    endpoint,
    configured,
    authenticated:false,
    availability:configured ? stored.availability : 'unconfigured',
    authorization:configured ? 'pending' : 'not-configured',
    inferenceVerifiedAt: typeof verifiedAt === 'number' ? new Date(verifiedAt).toISOString() : null,
    reason:configured
      ? 'NVIDIA inference verification expired or no longer matches the current provider configuration; a fresh authorized inference is required.'
      : 'NVIDIA provider credential or endpoint is not configured.',
   };
  }
  return stored;
 }).concat(disabledMiMo());
}
export function getEligibleGlobalProviders(capability?:string) { return getGlobalProviderDiscoverySnapshot().filter(p=>p.configured&&p.authenticated&&p.authorization==='configured'&&p.availability==='available'&&(!capability||p.capabilities.includes(capability))); }
export async function discoverGlobalProviders(
  actor = 'provider-discovery',
  options: { persistConnections?: boolean; telemetry?: 'automatic' | 'full' } = {},
) {
  const probeConfigurations = new Map(definitions.map(d => [d.id, providerConfigurationFingerprint(d)]));
  const probeGenerations = new Map(definitions.map(d => [d.id, observeConfigurationGeneration(d)]));
  const results = await Promise.all(definitions.map(probe));
  const reconciledResults: DiscoveredProvider[] = [];
  for (const discoveredProvider of results) {
    const definition = definitions.find((candidate) => candidate.id === discoveredProvider.id);
    const previous = snapshot.get(discoveredProvider.id);
    const sameVerifiedNvidiaConfiguration = discoveredProvider.id === 'nvidia' &&
      Boolean(definition) &&
      previous?.authenticated === true &&
      previous.authorization === 'configured' &&
      snapshotConfiguration.get(discoveredProvider.id) === probeConfigurations.get(discoveredProvider.id) &&
      discoveredProvider.availability !== 'auth_failure' &&
      isNvidiaInferenceVerificationFresh(definition!);
    const configurationChanged = !definition || probeGenerations.get(discoveredProvider.id) !== observeConfigurationGeneration(definition);
    const provider: DiscoveredProvider = configurationChanged ? {
      ...discoveredProvider, authenticated:false, availability:'unreachable', authorization:'pending', models:[],
      reason:'Provider configuration changed during discovery; fresh discovery required.',
    } : sameVerifiedNvidiaConfiguration && previous
      ? {
          ...discoveredProvider,
          authenticated: true,
          authorization: 'configured',
          inferenceVerifiedAt: new Date(inferenceVerifiedAt.get(discoveredProvider.id)!).toISOString(),
          models: [...new Set([...discoveredProvider.models, ...previous.models])],
          reason: discoveredProvider.availability === 'available' ? null : discoveredProvider.reason,
        }
      : discoveredProvider;
    // An older NVIDIA probe must not overwrite or persist evidence for a newer configuration.
    if (configurationChanged && provider.id === 'nvidia') {
      // Withdraw any authorization outside the current configuration (however many changes
      // happened during the probe); a row already verified for it stays.
      if (options.persistConnections !== false && definition) await withdrawSupersededAuthorization(definition);
      // Report the current configuration's view (a newer verified snapshot, or the
      // fresh-discovery-required fallback), never the discarded probe's outage.
      reconciledResults.push(getGlobalProviderDiscoverySnapshot().find((entry) => entry.id === provider.id) ?? provider);
      continue;
    }
    snapshot.set(provider.id, provider);
    snapshotConfiguration.set(provider.id, probeConfigurations.get(provider.id)!);
    reconciledResults.push(provider);
    if (options.persistConnections === false) continue;
    const connectionId = 'provider-' + provider.id;
    await registerConnection({
      id: connectionId,
      provider: provider.id,
      displayName: provider.name,
      authType: 'api_key',
      status: provider.configured && provider.authenticated && provider.authorization === 'configured' ? 'authorized' : 'discovered',
      scopes: provider.capabilities,
      risk: provider.id === 'ollama' ? 'medium' : 'high',
      accountRef: null,
      expiresAt: null,
      lastVerifiedAt: provider.lastCheckedAt,
      requiresHumanApproval: true,
      metadata: { registryType: 'global-provider', kind: provider.kind, endpoint: provider.endpoint, availability: provider.availability, models: provider.models, latencyMs: provider.latencyMs, reason: provider.reason, authorization: provider.authorization, configurationGeneration: probeGenerations.get(provider.id) },
    });
    // A change that lands while the row is being written is withdrawn rather than published.
    if (provider.id === 'nvidia' && definition && probeGenerations.get(provider.id) !== observeConfigurationGeneration(definition)) {
      await withdrawSupersededAuthorization(definition);
      reconciledResults[reconciledResults.length - 1] = getGlobalProviderDiscoverySnapshot().find((entry) => entry.id === provider.id) ?? provider;
      continue;
    }
    await recordProviderProbe(provider, actor, options.telemetry === 'automatic');
  }
  return reconciledResults.concat(disabledMiMo());
}
export function getGlobalProviderDiscoveryPolicy(){ return {architecture:'GLOBAL_PROVIDER_DISCOVERY_FAILOVER_FABRIC',authenticatedRegistrationRequired:true,authorizationSeparateFromAuthentication:true,nvidiaInferenceVerificationRequired:true,nvidiaInferenceVerificationMaxAgeMs:NVIDIA_INFERENCE_VERIFICATION_TTL_MS,noSyntheticSuccess:true,quotaExhaustionIsNotHidden:true,internetDiscoveryBoundary:'documented/configured provider endpoints only; no quota, authentication, paywall, regional or access-control bypass',fallbackOrder:['configured-provider','router-provider','self-hosted-compute'],truthStates:['available','unconfigured','quota_exhausted','rate_limited','auth_failure','capability_mismatch','unreachable','error']} as const; }