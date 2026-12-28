import crypto from 'node:crypto';
import { getPostgresPool } from './db/postgres';
import { applySchema } from './db/schema-setup';

export type BountyStage =
  | 'DISCOVERED' | 'FUNDING_UNVERIFIED' | 'FUNDING_VERIFIED'
  | 'ELIGIBILITY_VERIFIED' | 'CLAIMED' | 'IN_PROGRESS'
  | 'PR_SUBMITTED' | 'ACCEPTED' | 'PAYMENT_PENDING' | 'SETTLED'
  | 'REJECTED' | 'EXPIRED';

export async function initializeGithubBountyPipeline() {
  await applySchema(getPostgresPool(), `
    CREATE TABLE IF NOT EXISTS github_bounty_opportunities (
      id TEXT PRIMARY KEY,
      source_url TEXT NOT NULL UNIQUE,
      repository TEXT NOT NULL,
      issue_number INTEGER NOT NULL,
      title TEXT NOT NULL,
      advertised_amount NUMERIC,
      currency TEXT,
      funding_status TEXT NOT NULL DEFAULT 'unverified',
      eligibility_status TEXT NOT NULL DEFAULT 'unknown',
      stage TEXT NOT NULL DEFAULT 'DISCOVERED',
      canonical_source TEXT,
      acceptance_criteria JSONB NOT NULL DEFAULT '[]'::jsonb,
      evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
      discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_verified_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS github_bounty_stage_idx ON github_bounty_opportunities(stage, discovered_at DESC);
  `);
}

function amountOf(text: string) {
  const m = text.match(/(?:\$|USD\s*)([0-9][0-9,]*(?:\.\d{1,2})?)/i);
  if (!m) return { amount: null, currency: null };
  const amount = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(amount) ? { amount, currency: 'USD' } : { amount: null, currency: null };
}

function acceptance(body: string) {
  return body.split(/\r?\n/).map(x => x.trim())
    .filter(x => /^[-*]\s*\[[ xX]\]/.test(x)).slice(0, 40);
}

export async function discoverGithubBounties(limit = 30) {
  await initializeGithubBountyPipeline();
  const q = encodeURIComponent('is:issue is:open (bounty OR reward OR paid OR funded) -label:spam');
  const response = await fetch('https://api.github.com/search/issues?q=' + q + '&per_page=' + Math.min(Math.max(limit, 1), 100), {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'GLORIFIER-Bounty-Pipeline/1.0' },
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) throw new Error('GitHub bounty discovery failed: HTTP ' + response.status);
  const payload = await response.json() as any;
  const db = getPostgresPool();
  const rows = [];
  for (const issue of Array.isArray(payload.items) ? payload.items : []) {
    const sourceUrl = String(issue.html_url || '');
    const repository = String(issue.repository_url || '').split('/repos/')[1] || '';
    if (!sourceUrl || !repository) continue;
    const parsed = amountOf(String(issue.title || '') + '\n' + String(issue.body || ''));
    const body = String(issue.body || '');
    const evidence = [{
      type: 'issue-text',
      url: sourceUrl,
      note: /funded|escrow|payment|payout/i.test(body)
        ? 'Issue describes funding/payment terms; this is not independent proof of funds.'
        : 'Advertised work signal only.'
    }];
    const id = 'gh-bounty-' + crypto.createHash('sha256').update(sourceUrl).digest('hex').slice(0, 24);
    const result = await db.query(`
      INSERT INTO github_bounty_opportunities
      (id,source_url,repository,issue_number,title,advertised_amount,currency,funding_status,eligibility_status,stage,canonical_source,acceptance_criteria,evidence)
      VALUES($1,$2,$3,$4,$5,$6,$7,'unverified','unknown','FUNDING_UNVERIFIED',$8,$9::jsonb,$10::jsonb)
      ON CONFLICT(source_url) DO UPDATE SET title=EXCLUDED.title, advertised_amount=EXCLUDED.advertised_amount,
      currency=EXCLUDED.currency, acceptance_criteria=EXCLUDED.acceptance_criteria,
      -- Later entries are the evidence of its stages and its payment, which the issue text cannot replace.
      evidence=CASE WHEN jsonb_array_length(github_bounty_opportunities.evidence) > 1 THEN github_bounty_opportunities.evidence ELSE EXCLUDED.evidence END
      RETURNING *
    `, [id,sourceUrl,repository,Number(issue.number),String(issue.title || '').slice(0,500),
      parsed.amount,parsed.currency,sourceUrl,JSON.stringify(acceptance(body)),JSON.stringify(evidence)]);
    rows.push(bountyEvidenceView(result.rows[0]));
  }
  return rows;
}

export async function listGithubBountyOpportunities(stage?: BountyStage, limit = 100) {
  await initializeGithubBountyPipeline();
  const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
  // Filter the effective public stage, not the superseded stored settlement label.
  if (stage === 'SETTLED') return [];
  const r = stage === 'PAYMENT_PENDING'
    ? await getPostgresPool().query("SELECT * FROM github_bounty_opportunities WHERE stage IN ('PAYMENT_PENDING','SETTLED') ORDER BY discovered_at DESC LIMIT $1",[n])
    : stage
    ? await getPostgresPool().query('SELECT * FROM github_bounty_opportunities WHERE stage=$1 ORDER BY discovered_at DESC LIMIT $2',[stage,n])
    : await getPostgresPool().query('SELECT * FROM github_bounty_opportunities ORDER BY discovered_at DESC LIMIT $1',[n]);
  return r.rows.map(bountyEvidenceView);
}

/** Preserve a legacy settlement for audit but withhold its unbound verification claim. */
function bountyEvidenceView(row: Record<string, any>) {
  return row.stage === 'SETTLED'
    ? { ...row, recorded_stage: row.stage, stage: 'PAYMENT_PENDING', economicTruth: 'NOT_VERIFIED' }
    : row;
}

export async function advanceGithubBountyStage(input: { id: string; stage: BountyStage; actor: string; evidenceRefs: string[] }) {
  await initializeGithubBountyPipeline();
  const allowed: Record<BountyStage,BountyStage[]> = {
    DISCOVERED:['FUNDING_UNVERIFIED','REJECTED','EXPIRED'],
    FUNDING_UNVERIFIED:['FUNDING_VERIFIED','REJECTED','EXPIRED'],
    FUNDING_VERIFIED:['ELIGIBILITY_VERIFIED','REJECTED','EXPIRED'],
    ELIGIBILITY_VERIFIED:['CLAIMED','REJECTED','EXPIRED'],
    CLAIMED:['IN_PROGRESS','REJECTED','EXPIRED'],
    IN_PROGRESS:['PR_SUBMITTED','REJECTED'],
    PR_SUBMITTED:['ACCEPTED','REJECTED'],
    // No provider-bound receipt verifier exists yet, so settlement is unavailable.
    ACCEPTED:['PAYMENT_PENDING'],
    PAYMENT_PENDING:['REJECTED'],
    SETTLED:[], REJECTED:[], EXPIRED:[]
  };
  const db = getPostgresPool();
  const current = await db.query('SELECT * FROM github_bounty_opportunities WHERE id=$1',[input.id]);
  if (!current.rows[0]) throw new Error('Bounty opportunity not found');
  const from = current.rows[0].stage as BountyStage;
  if (!allowed[from].includes(input.stage)) throw new Error('Invalid bounty stage transition: ' + from + ' -> ' + input.stage);
  if ((input.stage === 'FUNDING_VERIFIED' || input.stage === 'ELIGIBILITY_VERIFIED') && !input.evidenceRefs.length) {
    throw new Error('Canonical evidence is required for verification.');
  }
  const evidence = input.evidenceRefs.length ? [{ type:'stage', stage:input.stage, actor:input.actor, refs:input.evidenceRefs }] : [];
  const updated = await db.query(`UPDATE github_bounty_opportunities SET stage=$2,last_verified_at=NOW(),evidence=evidence || $3::jsonb,
      funding_status=CASE WHEN $2='FUNDING_VERIFIED' THEN 'verified' ELSE funding_status END,
      eligibility_status=CASE WHEN $2='ELIGIBILITY_VERIFIED' THEN 'verified' ELSE eligibility_status END
    WHERE id=$1 AND stage=$4 RETURNING id`,[input.id,input.stage,JSON.stringify(evidence),from]);
  if (!updated.rows[0]) throw new Error('Bounty stage changed in the meantime; nothing was saved.');
  return { id:input.id, previousStage:from, stage:input.stage, actor:input.actor, evidenceRefs:input.evidenceRefs, updatedAt:new Date().toISOString() };
}

/**
 * Historical API name retained for compatibility. A caller-submitted payment reference
 * is a claim, not an authoritative receipt. Never book revenue or advance settlement here.
 */
export async function recordVerifiedBountyPayout(input: { id:string; userReference:string; amount:number; currency:string; paymentReference:string; evidenceUrl:string; actor:string }) {
  if (!Number.isFinite(input.amount) || input.amount <= 0 || !Number.isSafeInteger(Math.round(input.amount * 100))) throw new Error('Claimed payout amount must be positive and bounded.');
  const userReference = input.userReference.trim();
  const paymentReference = input.paymentReference.trim();
  const evidenceUrl = input.evidenceUrl.trim();
  if (!userReference || !paymentReference || !evidenceUrl) throw new Error('User reference, payment reference and evidence URL are required.');
  const currency=input.currency.toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Currency must be an ISO 4217 uppercase code');
  await initializeGithubBountyPipeline();
  const client = await getPostgresPool().connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM github_bounty_opportunities WHERE id=$1 FOR UPDATE',[input.id]);
    if (!r.rows[0] || !['ACCEPTED','PAYMENT_PENDING'].includes(r.rows[0].stage)) throw new Error('Payout requires accepted work.');
    const claim={type:'settlement-claim', paymentReference, evidenceUrl,
      userReference, amount:input.amount, currency, actor:input.actor, verification:'not-provider-bound'};
    const evidence=Array.isArray(r.rows[0].evidence)?r.rows[0].evidence:[];
    // Compare the same canonical strings against historical claims without rewriting their audit bytes.
    const normalizedFields = new Set(['paymentReference','evidenceUrl','userReference']);
    const duplicate = evidence.some((entry: Record<string, unknown> | null) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      return Object.entries(claim).every(([key,value]) => {
        const existing = entry[key];
        return (normalizedFields.has(key) && typeof existing === 'string' ? existing.trim() : existing) === value;
      });
    });
    if (!duplicate) await client.query('UPDATE github_bounty_opportunities SET evidence=evidence || $2::jsonb WHERE id=$1',[input.id,JSON.stringify([claim])]);
    await client.query('COMMIT');
    return { status:r.rows[0].stage as BountyStage, economicTruth:'NOT_VERIFIED', verificationHold:'An authoritative receipt must bind the payout to this bounty and earner',
      amount:input.amount,currency,userReference,paymentReference,evidenceUrl,actor:input.actor,revenueLedgerEventId:null,ledgerInserted:false };
  } catch(error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

export function getGithubBountyPipelinePolicy() {
  return {
    pipeline:'DISCOVER → VERIFY FUNDING → VERIFY ELIGIBILITY → CLAIM → SOLVE → PR/REPORT → ACCEPTANCE → VERIFY PAYOUT → SETTLE',
    antiFabricationRule:'Advertised rewards, estimates, labels, mirrors, wallet balances and promises are never verified revenue.',
    payoutRule:'Caller payout claims are held as NOT_VERIFIED; authoritative receipt binding is required before settlement.',
    securityRule:'Security bounty work is restricted to explicitly authorized, in-scope targets and program rules.',
    externalExecution:'No automatic claims, external PRs, payment acceptance or irreversible actions without authorization.',
    humanAuthority:true
  };
}
