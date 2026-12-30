import { getPostgresPool } from '../db/postgres';
import { initializeRevenueLedger, getRevenueSummary, recordRevenueEvent, type RevenueEvent } from './engine';

const SALES = 'https://api.gumroad.com/v2/sales';
// Gumroad holds this money and pays the seller itself. payouts.ts refuses requests against it, because
// they would ask for the same money twice.
export const GUMROAD_BALANCE = 'gumroad: paid out by Gumroad';
// Long enough for a late refund or dispute. Every read repeats this window; the ledger drops repeats.
const WINDOW_DAYS = 180;
const DAY = 86_400_000;
const MAX_PAGES = 100;

type Sale = Record<string, unknown>;

/** Gumroad's fee and the affiliate's share in cents, or null while one of them cannot be read. */
function readCosts({ price, gumroad_fee: fee, affiliate }: Sale) {
  let share = 0;
  if (affiliate != null) {
    // Gumroad sends the share as text, such as "$5.70".
    const [, dollars, cents = '0'] = /^\$(\d[\d,]*)(?:\.(\d\d))?$/.exec(String((affiliate as Sale).amount)) ?? [];
    if (!dollars) return null;
    share = Number(dollars.replaceAll(',', '')) * 100 + Number(cents);
  }
  return Number.isSafeInteger(fee) && (fee as number) >= 0 && (fee as number) + share <= (price as number)
    ? { fee: fee as number, share } : null;
}

/** Where the money of a sale is now. */
function saleStatus(sale: Sale): RevenueEvent['status'] {
  // Gumroad gives the money back when the seller wins a dispute.
  if ((sale.chargedback === true || sale.disputed === true) && sale.dispute_won !== true) return 'disputed';
  // Gumroad doesn't say how much of a partial refund went back, so then none of the sale counts as income.
  return sale.refunded === true || sale.partially_refunded === true ? 'refunded' : 'paid';
}

/**
 * Adds what the ledger does not have yet about one sale, and says how many entries that took. It keeps
 * no buyer or affiliate name, email or address.
 */
async function recordSale(sale: Sale): Promise<number> {
  const { id, price, created_at: createdAt } = sale;
  if (sale.test === true) return 0;
  // A clock may differ a little. A sale from tomorrow or later has not happened.
  const time = typeof createdAt === 'string' ? Date.parse(createdAt) : Number.NaN;
  if (typeof id !== 'string' || !id.trim() || !Number.isSafeInteger(price) || (price as number) < 0 || !(time < Date.now() + DAY)) {
    throw new Error('Gumroad returned a sale without a usable ID, price or time');
  }
  if (sale.currency_symbol !== '$') throw new Error('A Gumroad sale is not in US dollars and needs a manual entry');

  // Every entry carries the time of the sale. Gumroad doesn't say when a refund happened, and the time of
  // this read would take it off a month that the sale never belonged to.
  const record = (eventId: string, status: RevenueEvent['status'], costs: { feeMinor: number; affiliateMinor: number }, amountMinor = price as number, occurredAt = createdAt as string) => recordRevenueEvent({
    eventId, provider: 'gumroad', providerTransactionId: id, userReference: GUMROAD_BALANCE, currency: 'USD', amountMinor,
    status, occurredAt, metadata: { environment: 'live', verified: true, evidence: 'gumroad-sales-api', ...costs },
  });
  const saleEvent = `gumroad:sale:${id}`;
  const costs = readCosts(sale);
  let recorded = 0;
  if (costs && price !== 0) {
    recorded += Number((await record(saleEvent, 'paid', { feeMinor: costs.fee + costs.share, affiliateMinor: costs.share })).inserted);
  }
  const { rows } = await getPostgresPool().query(
    "SELECT event_id, status, metadata, amount_minor, occurred_at FROM revenue_ledger WHERE provider = 'gumroad' AND provider_transaction_id = $1", [id]);
  // The ledger never changes an entry, so a new sale waits for a later read until its costs are known.
  const sold = rows.find(row => row.event_id === saleEvent);
  if (!sold) {
    if (price === 0) return 0; // An actual free sale has no ledger credit.
    throw new Error('A Gumroad sale is not counted, because its fee or affiliate share cannot be read');
  }
  const originalAmount = Number(sold.amount_minor);
  const originalDate = sold.occurred_at instanceof Date ? sold.occurred_at.toISOString() : sold.occurred_at;
  if (!Number.isSafeInteger(originalAmount) || originalAmount <= 0 || typeof originalDate !== 'string' || !Number.isFinite(Date.parse(originalDate))) {
    throw new Error('Recorded Gumroad sale has invalid immutable amount or date');
  }
  const changedTerms = originalAmount !== price || Date.parse(originalDate) !== time;

  // Payments and debits take turns, so a refund that turns into a dispute is not subtracted twice.
  const debits = rows.filter(row => row.status !== 'paid').length;
  const status = saleStatus(sale);
  if ((rows.length > 2 * debits) !== (status === 'paid')) {
    // On a refund Gumroad keeps its fee, and the affiliate gives the share back. The share comes from the
    // first entry, so a later read with other costs can't change what the sale earned.
    const { affiliateMinor } = sold.metadata;
    // Debit the originally booked sale even when the current amount or date disagrees.
    // Never restore positive revenue from a contradictory sale observation.
    if (status === 'paid' && changedTerms) throw new Error('Gumroad sale amount or date changed; reconcile before restoring revenue');
    recorded += Number((await record(`${saleEvent}:change:${rows.length}`, status, { feeMinor: affiliateMinor, affiliateMinor }, originalAmount, originalDate)).inserted);
  }
  if (changedTerms) throw new Error('Gumroad sale amount or date changed; reconciliation required');
  return recorded;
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
  const after = new Date(Date.now() - WINDOW_DAYS * DAY).toISOString().slice(0, 10);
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

/**
 * This month's verified net sales so far, in US dollars, against the running cost that the owner entered.
 *
 * A sale is not money received: Gumroad holds it until it pays the seller, and nothing here verifies that
 * a payout arrived. So the received amount, and whether the enterprise funds itself, stay unknown.
 */
export async function getFundingStatus(now = new Date()) {
  const month = now.toISOString().slice(0, 7);
  // The upper limit keeps out an entry with a later date, which is not income yet.
  const usd = (await getRevenueSummary(`${month}-01T00:00:00Z`, now.toISOString())).find(row => row.currency === 'USD');
  const netSalesUsd = (usd?.knownNetLowerBoundMinor ?? 0) / 100;
  const entered = Number(process.env.GLORIFIER_MONTHLY_COST_USD?.trim() || Number.NaN);
  const costUsd = Number.isFinite(entered) && entered >= 0 ? entered : null;
  const covered = costUsd === null ? null : netSalesUsd >= costUsd;
  // A payment whose fee is unknown is left out of the sales. It could still cover the rest, so that is not a "no".
  const salesCoverCost = covered === false && usd?.unknownPaidFeesMinor ? null : covered;
  return { month, netSalesUsd, costUsd, salesCoverCost, receivedUsd: null, fundsItself: null };
}
