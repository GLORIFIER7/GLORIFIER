import { initializeRevenueLedger, getRevenueSummary, recordRevenueEvent, type RevenueEvent } from './engine';

const SALES = 'https://api.gumroad.com/v2/sales';
// Gumroad holds this money and pays the seller itself. payouts.ts refuses requests against it, because
// they would ask for the same money twice.
export const GUMROAD_BALANCE = 'gumroad: paid out by Gumroad';
// Long enough for a late refund or dispute. Every read repeats this window; the ledger drops repeats.
const WINDOW_DAYS = 180;
const MAX_PAGES = 100;

type Sale = Record<string, unknown>;

/** What one sale means for the ledger. It keeps no buyer name, email or address. */
function gumroadSaleEvents(sale: Sale): RevenueEvent[] {
  if (sale.test === true || sale.price === 0) return [];
  const { id, price, gumroad_fee: fee, created_at: createdAt } = sale;
  if (typeof id !== 'string' || !id.trim() || !Number.isSafeInteger(price) || (price as number) < 0
      || typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) {
    throw new Error('Gumroad returned a sale without a usable ID, price or time');
  }
  // The ledger never changes an entry, so a sale waits for a later read until its fee is there.
  if (!Number.isSafeInteger(fee) || (fee as number) < 0 || (fee as number) > (price as number)) {
    throw new Error('Gumroad returned a sale without a usable fee');
  }
  if (sale.currency_symbol !== '$') throw new Error('A Gumroad sale is not in US dollars and needs a manual entry');
  const base = { provider: 'gumroad', providerTransactionId: id, userReference: GUMROAD_BALANCE, currency: 'USD', amountMinor: price as number };
  const live = { environment: 'live', verified: true, evidence: 'gumroad-sales-api' };
  const events: RevenueEvent[] = [{
    ...base, eventId: `gumroad:sale:${id}`, status: 'paid', occurredAt: createdAt,
    metadata: { ...live, feeMinor: fee },
  }];
  const disputed = sale.chargedback === true || sale.disputed === true;
  if (disputed || sale.refunded === true || sale.partially_refunded === true) {
    // One reversal per sale, so a refund that turns into a dispute is not subtracted twice. Gumroad
    // doesn't say how much of a partial refund went back, so then none of the sale counts as income.
    events.push({ ...base, eventId: `gumroad:reversal:${id}`, status: disputed ? 'disputed' : 'refunded', metadata: live });
  }
  return events;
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
      for (const event of gumroadSaleEvents(sale)) if ((await recordRevenueEvent(event)).inserted) recorded += 1;
    } catch (error) {
      // One odd sale must not hide the others, but it must not go unnoticed either.
      problems.add(error instanceof Error ? error.message : 'A sale could not be recorded');
    }
  }
  if (problems.size) throw new Error([...problems].join('; '));
  return { status: 'imported' as const, sales: sales.length, recorded };
}

/** This month's verified net income in US dollars against the running cost that the owner entered. */
export async function getFundingStatus(now = new Date()) {
  const month = now.toISOString().slice(0, 7);
  const usd = (await getRevenueSummary(`${month}-01T00:00:00Z`)).find(row => row.currency === 'USD');
  const netUsd = (usd?.knownNetLowerBoundMinor ?? 0) / 100;
  const entered = Number(process.env.GLORIFIER_MONTHLY_COST_USD?.trim() || Number.NaN);
  const costUsd = Number.isFinite(entered) && entered >= 0 ? entered : null;
  return { month, netUsd, costUsd, fundsItself: costUsd === null ? null : netUsd >= costUsd };
}
