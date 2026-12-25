import { getPostgresPool } from '../db/postgres';
import { initializeRevenueLedger, getRevenueSummary, recordRevenueEvent, type RevenueEvent } from './engine';

const SALES = 'https://api.gumroad.com/v2/sales';
// Gumroad holds this money and pays the seller itself. payouts.ts refuses requests against it, because
// they would ask for the same money twice.
export const GUMROAD_BALANCE = 'gumroad: paid out by Gumroad';
// Long enough for a late refund or dispute. Every read repeats this window; the ledger drops repeats.
const WINDOW_DAYS = 180;
const MAX_PAGES = 100;

type Sale = Record<string, unknown>;

/** The affiliate's share in cents. Gumroad sends it as text, such as "$5.70". */
function affiliateShare(affiliate: unknown): number {
  if (affiliate == null) return 0;
  const [, dollars, cents = '0'] = /^\$(\d[\d,]*)(?:\.(\d\d))?$/.exec(String((affiliate as Sale).amount)) ?? [];
  if (!dollars) throw new Error('A Gumroad sale has an affiliate share that needs a manual entry');
  return Number(dollars.replaceAll(',', '')) * 100 + Number(cents);
}

/** What the ledger needs from one sale. It keeps no buyer or affiliate name, email or address. */
function readSale(sale: Sale) {
  const { id, price, gumroad_fee: fee, created_at: createdAt } = sale;
  if (typeof id !== 'string' || !id.trim() || !Number.isSafeInteger(price) || (price as number) < 0
      || typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) {
    throw new Error('Gumroad returned a sale without a usable ID, price or time');
  }
  if (sale.currency_symbol !== '$') throw new Error('A Gumroad sale is not in US dollars and needs a manual entry');
  const share = affiliateShare(sale.affiliate);
  // The ledger never changes an entry, so a sale waits for a later read until its fee is there.
  if (!Number.isSafeInteger(fee) || (fee as number) < 0 || (fee as number) + share > (price as number)) {
    throw new Error('Gumroad returned a sale without a usable fee');
  }
  // Gumroad gives the money back when the seller wins a dispute. It doesn't say how much of a partial
  // refund went back, so then none of the sale counts as income.
  const disputed = (sale.chargedback === true || sale.disputed === true) && sale.dispute_won !== true;
  const refunded = sale.refunded === true || sale.partially_refunded === true;
  let status: RevenueEvent['status'] = 'paid';
  if (refunded) status = 'refunded';
  if (disputed) status = 'disputed';
  return { id, price: price as number, fee: fee as number, share, createdAt, status };
}

/** Adds what the ledger does not have yet about one sale, and says how many entries that took. */
async function recordSale(sale: Sale): Promise<number> {
  if (sale.test === true || sale.price === 0) return 0;
  const { id, price, fee, share, createdAt, status } = readSale(sale);
  // Every entry carries the time of the sale. Gumroad doesn't say when a refund happened, and the time of
  // this read would take it off a month that the sale never belonged to.
  const entry = (feeMinor: number) => ({
    provider: 'gumroad', providerTransactionId: id, userReference: GUMROAD_BALANCE, currency: 'USD', amountMinor: price,
    occurredAt: createdAt, metadata: { environment: 'live', verified: true, evidence: 'gumroad-sales-api', feeMinor },
  });
  const paid = await recordRevenueEvent({ ...entry(fee + share), eventId: `gumroad:sale:${id}`, status: 'paid' });
  const { rows: [past] } = await getPostgresPool().query(`
    SELECT COUNT(CASE WHEN status = 'paid' THEN 1 END) AS payments, COUNT(CASE WHEN status <> 'paid' THEN 1 END) AS debits
      FROM revenue_ledger WHERE provider = 'gumroad' AND provider_transaction_id = $1`, [id]);
  const [payments, debits] = [Number(past.payments), Number(past.debits)];
  // Payments and debits take turns, so a refund that turns into a dispute is not subtracted twice.
  const counts = payments > debits;
  if (counts === (status === 'paid')) return Number(paid.inserted);
  // On a refund Gumroad keeps its fee, and the affiliate gives the share back.
  const change = await recordRevenueEvent({ ...entry(share), eventId: `gumroad:sale:${id}:change:${payments + debits}`, status });
  return Number(paid.inserted) + Number(change.inserted);
}

async function readSales(token: string, after: string): Promise<Sale[]> {
  const sales: Sale[] = [];
  let pageKey = '';
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = new URLSearchParams({ after, ...(pageKey ? { page_key: pageKey } : {}) });
    const response = await fetch(`${SALES}?${query}`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Gumroad answered HTTP ${response.status}`);
    const body = await response.json();
    if (body?.success !== true || !Array.isArray(body.sales)) throw new Error('Gumroad did not return a list of sales');
    sales.push(...body.sales);
    if (!body.next_page_key) return sales;
    pageKey = String(body.next_page_key);
  }
  throw new Error(`Gumroad returned more than ${MAX_PAGES} pages of sales`);
}

/** Copies sales, refunds and disputes into the ledger. It only reads from Gumroad and moves no money. */
export async function importGumroadSales() {
  const token = process.env.GUMROAD_ACCESS_TOKEN?.trim();
  if (!token) return { status: 'not-enabled' as const };
  const after = new Date(Date.now() - WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
  const sales = await readSales(token, after);
  await initializeRevenueLedger();
  let recorded = 0;
  const problems = new Set<string>();
  for (const sale of sales) {
    try {
      recorded += await recordSale(sale);
    } catch (error) {
      // One odd sale must not hide the others, but it must not go unnoticed either.
      problems.add(error instanceof Error ? error.message : 'A sale could not be recorded');
    }
  }
  if (problems.size) throw new Error([...problems].join('; '));
  return { status: 'imported' as const, sales: sales.length, recorded };
}

/** This month's verified net income so far, in US dollars, against the running cost that the owner entered. */
export async function getFundingStatus(now = new Date()) {
  const month = now.toISOString().slice(0, 7);
  // The upper limit keeps out an entry with a later date, which is not income yet.
  const usd = (await getRevenueSummary(`${month}-01T00:00:00Z`, now.toISOString())).find(row => row.currency === 'USD');
  const netUsd = (usd?.knownNetLowerBoundMinor ?? 0) / 100;
  const entered = Number(process.env.GLORIFIER_MONTHLY_COST_USD?.trim() || Number.NaN);
  const costUsd = Number.isFinite(entered) && entered >= 0 ? entered : null;
  return { month, netUsd, costUsd, fundsItself: costUsd === null ? null : netUsd >= costUsd };
}
