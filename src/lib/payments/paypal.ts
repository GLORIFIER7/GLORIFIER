import crypto from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

/**
 * Node waits five minutes for an answer that never comes. A capture that is given up on has an
 * unknown outcome: its checkout stays pending, and a retry refers to the same PayPal operation.
 */
const timeLimit = () => AbortSignal.timeout(30_000);

/** A refusal whose text is written for the customer. The text of any other failure is for the log. */
export class PaymentRefusedError extends Error {}

export function paypalEnvironment() {
  return process.env.PAYPAL_ENV === 'live' ? 'live' : 'sandbox';
}

// Read per call: server.ts loads .env only after its imports have been evaluated.
function paypalBaseUrl() {
  return paypalEnvironment() === 'live'
    ? 'https://api-m.paypal.com'
    : 'https://api-m.sandbox.paypal.com';
}

function credentials() {
  const clientId = process.env.PAYPAL_CLIENT_ID;
  const clientSecret = process.env.PAYPAL_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error('PayPal credentials are not configured');
  return { clientId, clientSecret };
}

export async function getPayPalAccessToken(): Promise<string> {
  const { clientId, clientSecret } = credentials();
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const response = await fetch(`${paypalBaseUrl()}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    signal: timeLimit(),
  });
  if (!response.ok) throw new Error(`PayPal OAuth failed: ${response.status}`);
  const data = await response.json() as { access_token?: string };
  if (!data.access_token) throw new Error('PayPal did not return an access token');
  return data.access_token;
}

export async function createPayPalOrder(amount: string, currency = 'USD', referenceId?: string, custom?: { planId?: string; customerReference?: string }) {
  if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) {
    throw new Error('Invalid PayPal amount');
  }
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Invalid currency');

  const token = await getPayPalAccessToken();
  const response = await fetch(`${paypalBaseUrl()}/v2/checkout/orders`, {
    method: 'POST',
    signal: timeLimit(),
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'PayPal-Request-Id': referenceId || crypto.randomUUID(),
    },
    body: JSON.stringify({
      intent: 'CAPTURE',
      purchase_units: [{
        custom_id: custom?.planId,
        invoice_id: referenceId,
        description: custom?.planId ? `GLORIFIER ${custom.planId} subscription` : 'GLORIFIER purchase',
        amount: { currency_code: currency, value: amount },
      }],
      application_context: {
        brand_name: 'GLORIFIER AI',
        user_action: 'PAY_NOW',
        return_url: `${process.env.APP_URL || 'http://localhost:3000'}/?payment=success`,
        cancel_url: `${process.env.APP_URL || 'http://localhost:3000'}/?payment=cancelled`,
      },
    }),
  });
  if (!response.ok) throw new Error(`PayPal order creation failed: ${response.status}`);
  return response.json();
}

export async function capturePayPalOrder(orderId: string) {
  if (!/^[A-Z0-9-]+$/i.test(orderId)) throw new PaymentRefusedError('Invalid PayPal order ID');
  const token = await getPayPalAccessToken();
  const orderUrl = `${paypalBaseUrl()}/v2/checkout/orders/${encodeURIComponent(orderId)}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  // Request the complete capture receipt. Retrying after a network or local
  // persistence failure must refer to the same provider operation.
  const requestId = 'glr-capture-' + crypto.createHash('sha256').update(orderId).digest('hex');
  const response = await fetch(`${orderUrl}/capture`, {
    method: 'POST',
    headers: { ...headers, Prefer: 'return=representation', 'PayPal-Request-Id': requestId },
    signal: timeLimit(),
  });
  if (response.ok) return response.json();

  // A throttled or unavailable provider is an indeterminate payment outcome,
  // not a buyer refusal. Keep local checkout pending; never retry it here.
  if (response.status === 429 || response.status >= 500) {
    throw new Error(`PayPal capture unavailable: HTTP ${response.status}; outcome requires reconciliation`);
  }
  // The buyer may already have paid in an earlier attempt whose result was never saved here.
  // PayPal refuses a second capture, and the order itself still shows the first one.
  // Headers can arrive before a timeout. An unreadable body may hide ORDER_ALREADY_CAPTURED.
  const failure = await response.json().catch(() => {
    throw new Error(`PayPal capture response incomplete: HTTP ${response.status}; outcome requires reconciliation`);
  }) as { details?: Array<{ issue?: string }> } | null;
  const alreadyCaptured = Array.isArray(failure?.details)
    && failure.details.some((detail) => detail?.issue === 'ORDER_ALREADY_CAPTURED');
  if (!alreadyCaptured) throw new PaymentRefusedError(`PayPal capture failed: ${response.status}`);
  const order = await fetch(orderUrl, { headers, signal: timeLimit() });
  if (!order.ok) throw new Error(`PayPal order lookup failed: ${order.status}`);
  return order.json();
}

/** Parse two-decimal plan amounts without rounding, coercion or unsafe integer conversion. */
export function paypalMinorUnits(money: { currency_code?: unknown; value?: unknown } | undefined, currency: string): number | undefined {
  const value = money?.value;
  if (money?.currency_code !== currency || !/^[A-Z]{3}$/.test(currency) ||
      typeof value !== 'string' || !/^\d+(\.\d{1,2})?$/.test(value)) return undefined;
  const [whole, fraction = ''] = value.split('.');
  const minor = Number(whole + fraction.padEnd(2, '0'));
  return Number.isSafeInteger(minor) ? minor : undefined;
}

/**
 * Asks PayPal whether it sent this webhook message. Its signature covers the exact text, so the
 * text is passed on unchanged. Parsing first proves that the text is one JSON value: it cannot
 * close its field and add others to this request.
 */
export async function isPayPalMessage(headers: IncomingHttpHeaders, message: string): Promise<boolean> {
  JSON.parse(message);
  const webhookId = process.env.PAYPAL_WEBHOOK_ID?.trim();
  if (!webhookId) throw new Error('PAYPAL_WEBHOOK_ID is not configured');
  // Required signature metadata from PayPal's official verification endpoint contract.
  // A malformed or missing header must never trigger an OAuth token request.
  const header = (name: string): string | null => {
    const value = headers[name];
    return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\r\n]/.test(value) ? value : null;
  };
  const algorithm = header('paypal-auth-algo');
  const certificate = header('paypal-cert-url');
  const transmissionId = header('paypal-transmission-id');
  const transmissionSignature = header('paypal-transmission-sig');
  const transmissionTime = header('paypal-transmission-time');
  if (algorithm !== 'SHA256withRSA' || !certificate || !transmissionId || !transmissionSignature || !transmissionTime || !Number.isFinite(Date.parse(transmissionTime))) return false;
  let certUrl: URL;
  try { certUrl = new URL(certificate); } catch { return false; }
  if (certUrl.protocol !== 'https:' || certUrl.username || certUrl.password || certUrl.port ||
      !['api.paypal.com', 'api-m.paypal.com', 'api.sandbox.paypal.com', 'api-m.sandbox.paypal.com'].includes(certUrl.hostname)) return false;
  const signature = JSON.stringify({
    auth_algo: algorithm, cert_url: certificate, transmission_id: transmissionId,
    transmission_sig: transmissionSignature, transmission_time: transmissionTime, webhook_id: webhookId,
  });
  const token = await getPayPalAccessToken();
  const response = await fetch(`${paypalBaseUrl()}/v1/notifications/verify-webhook-signature`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: `${signature.slice(0, -1)},"webhook_event":${message}}`,
    signal: timeLimit(),
  });
  if (!response.ok) throw new Error(`PayPal signature check failed: ${response.status}`);
  const result = await response.json() as { verification_status?: string };
  return result.verification_status === 'SUCCESS';
}
