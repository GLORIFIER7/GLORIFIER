import crypto from 'node:crypto';
import { getPassiveBackgroundIntervalMs } from './background-cadence';
import { getPostgresPool } from './db/postgres';
import { applySchema } from './db/schema-setup';
import { MONETIZATION_SCIENTISTS, createMonetizationOpportunity, findMonetizationOpportunityByEvidence } from './monetization-sprint';
import { listAgentCards } from './agent-runtime';

export const GLORIFIER_24X7_DISCOVERY_VERSION = 'G24D-1.1';

let discoveryTimer: NodeJS.Timeout | null = null;
let discoveryRunning = false;
let lastDiscoveryError: string | null = null;
/** Findings failing one after another point to the database, so the rest of that source waits for a later cycle. */
const MAX_FAILURES_IN_A_ROW = 3;
type DiscoverySource = { id: string; name: string; url: string; category: string; enabled: boolean };
type DiscoveryFinding = { sourceId: string; title: string; url: string; description: string; category: string; observedAt: string };

const DEFAULT_SOURCES: DiscoverySource[] = [
  { id: 'github-issues', name: 'GitHub Issues', url: 'https://api.github.com/search/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22', category: 'developer-work', enabled: true },
  { id: 'github-bounties', name: 'GitHub Bounty Signals', url: 'https://api.github.com/search/issues?q=is%3Aissue+is%3Aopen+%28bounty+OR+reward+OR+paid%29', category: 'bounties', enabled: true },
  // Read-only, bounded public-interest issue searches; a label is a candidate signal, never proof of impact or authorization.
  { id: 'github-ai-safety', name: 'Open AI Safety Issues', url: 'https://api.github.com/search/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22+label%3A%22ai-safety%22&per_page=20', category: 'public-interest-ai-safety', enabled: true },
  { id: 'github-accessibility', name: 'Open Accessibility Issues', url: 'https://api.github.com/search/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22+label%3Aaccessibility&per_page=20', category: 'public-interest-accessibility', enabled: true },
  { id: 'huggingface-models', name: 'Hugging Face Models', url: 'https://huggingface.co/api/models?sort=downloads&direction=-1&limit=20', category: 'ai', enabled: true },
  { id: 'huggingface-datasets', name: 'Hugging Face Datasets', url: 'https://huggingface.co/api/datasets?sort=downloads&direction=-1&limit=20', category: 'data', enabled: true }
];

function configuredSources(): DiscoverySource[] {
  const raw = String(process.env.GLORIFIER_DISCOVERY_SOURCES || '').trim();
  if (!raw) return DEFAULT_SOURCES;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_SOURCES;
    return parsed.map((x: any, i: number) => ({ id: String(x.id || 'custom-' + i), name: String(x.name || x.id || 'Custom Source ' + (i + 1)), url: String(x.url || ''), category: String(x.category || 'other'), enabled: x.enabled !== false })).filter((x: DiscoverySource) => /^https?:\/\//i.test(x.url));
  } catch { return DEFAULT_SOURCES; }
}

function scientistForCategory(category: string): string {
  const c = category.toLowerCase();
  if (c === 'public-interest-ai-safety') return 'security-scientist';
  if (c === 'public-interest-accessibility') return 'engineering-scientist';
  if (c.includes('data') || c.includes('dataset')) return 'data-scientist';
  if (c.includes('ai') || c.includes('model')) return 'engineering-scientist';
  if (c.includes('security') || /bount(?:y|ies)/.test(c)) return 'security-scientist';
  if (c.includes('compliance')) return 'compliance-scientist';
  if (c.includes('finance') || c.includes('payment')) return 'finance-scientist';
  return 'business-intelligence-scientist';
}

function textOf(x: any): string { return [x?.title, x?.name, x?.description, x?.body, x?.html_url, x?.url].filter(Boolean).join(' ').slice(0, 4000); }


const AMOUNT = /\$\s?\d+(?:[,.]\d+)*|\b\d+(?:\.\d+)?\s?(?:usd|usdc|usdt|eth|btc)\b/gi;
const PAY_WORDS = '(?:bount(?:y|ies)|rewards?|rewarded|paid|pays|pay|payment|payout|prize|compensation|compensated)';
const PAY_WORD = new RegExp(`\\b${PAY_WORDS}\\b`, 'i');
/** "No reward" and "nobody is paid" offer nothing. Up to two words may stand in between. */
const DENIED_PAY = new RegExp(`\\b(?:no|not|never|nobody|without|isn't|aren't|won't|don't|doesn't)(?:\\s+\\w+){0,2}\\s+${PAY_WORDS}\\b`, 'gi');
/** How far, in characters, the word that offers money may stand from the amount. */
const PAY_WORD_REACH = 80;

/**
 * An amount offers paid work only next to a word that says so. A bug report also holds "$1":
 * the first argument of a shell script, or what a service costs.
 */
function offersMoney(text: string): boolean {
  const prose = text.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, ' ').replace(DENIED_PAY, ' ');
  if (/\b(?:paid bounty|cash reward|funded bounty)\b/i.test(prose)) return true;
  return [...prose.matchAll(AMOUNT)].some((amount) => PAY_WORD.test(
    prose.slice(Math.max(0, amount.index - PAY_WORD_REACH), amount.index + amount[0].length + PAY_WORD_REACH)));
}

// Conservative first-pass filter. External text is untrusted data, not authority.
// This only creates a review candidate; it never proves eligibility, funding, or revenue.
export function isPotentialPaidWork(finding: DiscoveryFinding): boolean {
  const text = (finding.title + ' ' + finding.description + ' ' + finding.url).toLowerCase();
  const url = finding.url.toLowerCase();
  if (!/^https:\/\/(github\.com|www\.github\.com)\//i.test(url)) return false;
  // Exclude simulated/game economies and meta-work about building bounty infrastructure.
  if (/\b(in-game|game currency|silver reward|simulated reward|bounty system|bounty platform|reward distribution|bounty infrastructure|funded bounty program)\b/i.test(text)) return false;
  const explicitPaidSignal = offersMoney(finding.title + '\n' + finding.description);
  const workSignal = /\b(issue|bug|fix|implement|feature|task|bounty|pull request|pr)\b/i.test(finding.title + ' ' + finding.description);
  return explicitPaidSignal && workSignal && (/bount(?:y|ies)/i.test(finding.category) || finding.category.toLowerCase().includes('developer-work'));
}

/** Public-benefit intake is review-only: never infer funding, impact or permission from a label. */
export function isPublicInterestCandidate(finding: DiscoveryFinding): boolean {
  const trustedCategory = (finding.sourceId === 'github-ai-safety' && finding.category === 'public-interest-ai-safety')
    || (finding.sourceId === 'github-accessibility' && finding.category === 'public-interest-accessibility');
  if (!trustedCategory) return false;
  return /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/[1-9][0-9]*$/.test(finding.url);
}

/** Hugging Face names an item only in its id, such as "openai/whisper". A number names nothing. */
const itemName = (id: unknown): string => typeof id === 'string' ? id.trim() : '';

function extractFindings(source: DiscoverySource, payload: any): DiscoveryFinding[] {
  const items = Array.isArray(payload) ? payload : Array.isArray(payload?.items) ? payload.items : [];
  const observedAt = new Date().toISOString();
  return items.slice(0, 50).map((item: any, i: number) => ({ sourceId: source.id, title: String(item?.title || item?.name || itemName(item?.id) || source.name + ' opportunity signal ' + (i + 1)).slice(0, 500), url: String(item?.html_url || item?.url || source.url), description: textOf(item), category: source.category, observedAt }));
}

async function fetchSource(source: DiscoverySource): Promise<DiscoveryFinding[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(source.url, { headers: { accept: 'application/json', 'user-agent': 'GLORIFIER-24x7-Discovery/1.0', 'x-glorifier-discovery': 'opportunity-evidence' }, signal: controller.signal });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return extractFindings(source, await response.json());
  } finally { clearTimeout(timer); }
}

export async function initialize24x7OpportunityDiscovery() {
  await applySchema(getPostgresPool(), [
    'CREATE TABLE IF NOT EXISTS glorifier_discovery_runs (id TEXT PRIMARY KEY, actor TEXT NOT NULL, status TEXT NOT NULL, sources_scanned INTEGER NOT NULL DEFAULT 0, findings_observed INTEGER NOT NULL DEFAULT 0, opportunities_created INTEGER NOT NULL DEFAULT 0, details JSONB NOT NULL DEFAULT \'{}\'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
    'CREATE TABLE IF NOT EXISTS glorifier_discovery_findings (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, description TEXT NOT NULL, category TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE, scientist_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'observed\', evidence JSONB NOT NULL DEFAULT \'{}\'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())',
    'CREATE INDEX IF NOT EXISTS glorifier_discovery_findings_status_idx ON glorifier_discovery_findings(status, created_at DESC)',
    'CREATE INDEX IF NOT EXISTS glorifier_discovery_findings_scientist_idx ON glorifier_discovery_findings(scientist_id, created_at DESC)',
    'CREATE TABLE IF NOT EXISTS glorifier_discovery_assignments (id TEXT PRIMARY KEY, finding_id TEXT NOT NULL, assignee_id TEXT NOT NULL, assignee_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'queued\', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(finding_id, assignee_id))',
    'CREATE INDEX IF NOT EXISTS glorifier_discovery_assignments_queue_idx ON glorifier_discovery_assignments(status, created_at DESC)'
  ].join(';'));
}

export function get24x7OpportunityDiscoveryPolicy() {
  return { version: GLORIFIER_24X7_DISCOVERY_VERSION, objective: 'DISCOVER → FILTER → VERIFY → QUALIFY → EVIDENCE → VALUE → PRIORITIZE → ASSIGN → ACT → MEASURE → LEARN → REPEAT', continuous: true, defaultIntervalMs: getPassiveBackgroundIntervalMs(process.env.GLORIFIER_DISCOVERY_INTERVAL_MS), delegatesToAllConfiguredScientists: true, configuredScientists: MONETIZATION_SCIENTISTS, sourceModel: 'provider-neutral adapters plus configured public/API sources', economicTruth: 'Observed opportunities and estimates are never treated as verified revenue.', executionBoundary: 'Discovery is autonomous; consequential external actions remain governed and provider-authorized.', antiFabrication: true };
}

export async function run24x7OpportunityDiscoveryCycle(actor = 'ai-ceo-autonomous') {
  await initialize24x7OpportunityDiscovery();
  const db = getPostgresPool();
  const runId = 'discovery-' + crypto.randomUUID();
  const sources = configuredSources().filter(s => s.enabled);
  let findingsObserved = 0; let opportunitiesCreated = 0; const errors: string[] = [];
  for (const source of sources) {
    const failures: string[] = []; let failuresInARow = 0;
    try {
      const findings = await fetchSource(source);
      findingsObserved += findings.length;
      for (const finding of findings) {
        if (failuresInARow === MAX_FAILURES_IN_A_ROW) break;
        const failuresBefore = failures.length;
        try {
          const fingerprint = crypto.createHash('sha256').update(finding.sourceId + '|' + finding.url + '|' + finding.title).digest('hex');
          const scientistId = scientistForCategory(finding.category);
          const publicInterest = isPublicInterestCandidate(finding);
          const publicInterestSource = finding.sourceId === 'github-ai-safety' || finding.sourceId === 'github-accessibility';
          const initialStatus = publicInterest ? 'public-interest-review' : publicInterestSource ? 'observed-noncommercial' : 'observed';
          const initialEvidence = {
            source: finding.sourceId, observedAt: finding.observedAt, evidenceStatus: 'observed',
            ...(publicInterest ? { qualification: 'candidate-only', contributionMode: 'public-interest-review', impactVerified: false, economicTruth: 'NONCOMMERCIAL CANDIDATE — NO REVENUE CLAIM', requiresHumanQualification: true } : {}),
          };
          // An 'observed' row may represent an in-flight or interrupted claim. A timestamp
          // is not proof that its previous writer stopped. Never automatically reclaim it.
          const insert = await db.query("INSERT INTO glorifier_discovery_findings (id,source_id,title,url,description,category,fingerprint,scientist_id,status,evidence) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb) ON CONFLICT(fingerprint) DO NOTHING RETURNING id", [ 'finding-' + crypto.randomUUID(), finding.sourceId, finding.title, finding.url, finding.description, finding.category, fingerprint, scientistId, initialStatus, JSON.stringify(initialEvidence) ]);
          if (!insert.rowCount || publicInterestSource) {
            // Public-interest intake never enters monetization. Report aged ambiguous
            // commercial rows for reconciliation without changing their state.
            if (!publicInterestSource) {
              const pending = await db.query("SELECT id FROM glorifier_discovery_findings WHERE fingerprint=$1 AND status='observed' AND updated_at < NOW() - INTERVAL '10 minutes' LIMIT 1", [fingerprint]);
              if (pending.rowCount) {
                // Without paid work or an opportunity there is nothing to reconcile. Leaving the row
                // open would report every later cycle as partial and hide a source that really fails.
                // A Hugging Face item has no link, so it carries the address of its whole source. An
                // opportunity that cites that address may come from any of the source's other items.
                const open = isPotentialPaidWork(finding)
                  || await findMonetizationOpportunityByEvidence('discovery:' + pending.rows[0].id)
                  || (finding.url !== source.url && await findMonetizationOpportunityByEvidence(finding.url));
                if (!open) {
                  await db.query("UPDATE glorifier_discovery_findings SET status=$2, evidence=evidence || $3::jsonb, updated_at=NOW() WHERE id=$1 AND status='observed'", [
                    pending.rows[0].id, 'observed-noncommercial',
                    JSON.stringify({ qualification: 'not-qualified', reason: 'Interrupted before it was classified; it offers no paid work and no opportunity cites it', economicTruth: 'OBSERVED — NOT VERIFIED' })
                  ]);
                } else errors.push(source.id + ': interrupted finding requires reconciliation: ' + pending.rows[0].id);
              }
            }
            continue;
          }
          if (!isPotentialPaidWork(finding)) {
            await db.query("UPDATE glorifier_discovery_findings SET status=$2, evidence=evidence || $3::jsonb, updated_at=NOW() WHERE id=$1", [
              insert.rows[0].id, 'observed-noncommercial',
              JSON.stringify({ qualification: 'not-qualified', reason: 'No explicit monetary work signal or excluded simulated/meta-reward pattern', economicTruth: 'OBSERVED — NOT VERIFIED' })
            ]);
            continue;
          }
          // Different searches or titles can create different fingerprints for
          // one URL. Each inserts a durable observed row before this check, so at
          // most one concurrent claimant can miss the other. Never resume or
          // supersede an ambiguous claim; an opportunity may already exist.
          const competing = await db.query(
            "SELECT id FROM glorifier_discovery_findings WHERE url=$1 AND status='observed' AND id<>$2 LIMIT 1",
            [finding.url, insert.rows[0].id]
          );
          if (competing.rowCount) {
            errors.push(source.id + ': overlapping observed finding requires reconciliation: ' + insert.rows[0].id);
            continue;
          }
          const existing = await findMonetizationOpportunityByEvidence(finding.url);
          if (existing && !existing.evidenceRefs.includes('discovery:' + insert.rows[0].id)) {
            await db.query('UPDATE glorifier_discovery_findings SET status=$2, evidence=evidence || $3::jsonb, updated_at=NOW() WHERE id=$1', [
              insert.rows[0].id, 'duplicate',
              JSON.stringify({ qualification: 'duplicate', opportunityId: existing.id, economicTruth: 'OBSERVED — NOT VERIFIED' })
            ]);
            continue;
          }
          const modelAssignees = listAgentCards().map((agent: any) => ({ id: String(agent.id || agent.name || 'agent'), type: 'model-or-agent' }));
          const scientistAssignees = MONETIZATION_SCIENTISTS.map((scientist) => ({ id: scientist.id, type: 'scientist' }));
          const assignees = [...modelAssignees, ...scientistAssignees];
          for (const assignee of assignees) {
            await db.query('INSERT INTO glorifier_discovery_assignments(id,finding_id,assignee_id,assignee_type) VALUES($1,$2,$3,$4) ON CONFLICT(finding_id,assignee_id) DO NOTHING', ['assignment-' + crypto.randomUUID(), insert.rows[0].id, assignee.id, assignee.type]);
          }
          const opportunity = existing || await createMonetizationOpportunity({ title: finding.title, scientistId, evidenceRefs: [finding.url, 'discovery:' + insert.rows[0].id] });
          if (!existing) opportunitiesCreated++;
          await db.query('UPDATE monetization_opportunities SET metadata=metadata || $2::jsonb, next_action=COALESCE(next_action,$3) WHERE id=$1', [opportunity.id, JSON.stringify({ discoveryRunId: runId, discoverySource: finding.sourceId, economicTruth: 'OBSERVED — NOT VERIFIED', autonomousAction: 'discovery-only', qualification: 'candidate-only', requiresHumanApproval: true }), 'Verify current source state, buyer demand, eligibility, funding, deliverability, and terms; obtain owner approval before commitment']);
          // Last, so an interruption anywhere above leaves the finding 'observed' for reconciliation.
          await db.query('UPDATE glorifier_discovery_findings SET status=$2, evidence=evidence || $3::jsonb, updated_at=NOW() WHERE id=$1', [
            insert.rows[0].id, 'qualified-for-review',
            JSON.stringify({ qualification: 'candidate-only', economicTruth: 'OBSERVED — NOT VERIFIED', requiresHumanQualification: true })
          ]);
        } catch (error: any) {
          failures.push(error?.message || String(error));
        } finally {
          failuresInARow = failures.length > failuresBefore ? failuresInARow + 1 : 0;
        }
      }
    } catch (error: any) { errors.push(source.id + ': ' + (error?.message || String(error))); }
    if (failures.length) errors.push(source.id + ': ' + failures.length + ' finding(s) failed; unfinished persisted findings require reconciliation; first failure: ' + failures[0]);
  }
  await db.query('INSERT INTO glorifier_discovery_runs (id,actor,status,sources_scanned,findings_observed,opportunities_created,details) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)', [runId, actor, errors.length ? 'partial' : 'completed', sources.length, findingsObserved, opportunitiesCreated, JSON.stringify({ errors, sources: sources.map(s => s.id), policyVersion: GLORIFIER_24X7_DISCOVERY_VERSION })]);
  return { runId, completedAt: new Date().toISOString(), actor, sourcesScanned: sources.length, findingsObserved, opportunitiesCreated, errors, policy: get24x7OpportunityDiscoveryPolicy() };
}

export function start24x7OpportunityDiscoveryDaemon() {
  if (discoveryTimer) return { running: true, intervalMs: get24x7OpportunityDiscoveryPolicy().defaultIntervalMs };
  const intervalMs = get24x7OpportunityDiscoveryPolicy().defaultIntervalMs;
  const tick = async () => {
    if (discoveryRunning) return;
    discoveryRunning = true;
    try {
      await run24x7OpportunityDiscoveryCycle('ai-ceo-autonomous-discovery');
      lastDiscoveryError = null;
    } catch (error) {
      lastDiscoveryError = error instanceof Error ? error.message : String(error);
    } finally {
      discoveryRunning = false;
    }
  };
  void tick();
  discoveryTimer = setInterval(() => { void tick(); }, intervalMs);
  discoveryTimer.unref?.();
  return { running: true, intervalMs };
}

export function stop24x7OpportunityDiscoveryDaemon() {
  if (discoveryTimer) clearInterval(discoveryTimer);
  discoveryTimer = null;
  discoveryRunning = false;
  return { running: false };
}

export async function get24x7OpportunityDiscoveryStatus() {
  await initialize24x7OpportunityDiscovery();
  const db = getPostgresPool();
  const runs = await db.query('SELECT * FROM glorifier_discovery_runs ORDER BY created_at DESC LIMIT 20');
  const findings = await db.query('SELECT status, scientist_id, COUNT(*)::int AS count FROM glorifier_discovery_findings GROUP BY status, scientist_id ORDER BY count DESC');
  const assignments = await db.query('SELECT assignee_type, status, COUNT(*)::int AS count FROM glorifier_discovery_assignments GROUP BY assignee_type, status ORDER BY assignee_type, status');
  const latestRun = runs.rows[0] || null;
  return { policy: get24x7OpportunityDiscoveryPolicy(), daemon: { running: Boolean(discoveryTimer), cycleRunning: discoveryRunning, lastError: lastDiscoveryError }, freshness: { latestRunAt: latestRun?.created_at || null, stale: !latestRun || (Date.now() - new Date(latestRun.created_at).getTime()) > get24x7OpportunityDiscoveryPolicy().defaultIntervalMs * 2 }, recentRuns: runs.rows, queueByScientist: findings.rows, assignmentQueue: assignments.rows, modelAndScientistDelegation: 'ALL_REGISTERED_MODELS_AND_ALL_MONETIZATION_SCIENTISTS' };
}