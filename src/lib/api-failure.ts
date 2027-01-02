import type { NextFunction, Request, Response } from 'express';

const UNAVAILABLE = 'A service this request needs is unavailable. Try again shortly.';
const UNSTORABLE = 'The request holds a value that cannot be stored.';

const CONNECTION_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);
/** What the PostgreSQL client and our pool say without giving a code. */
const CONNECTION_MESSAGE =
  /^(?:DATABASE_URL is not configured|Connection terminated|timeout exceeded when trying to connect|Query read timeout|Client has encountered a connection error)/;
const SQLSTATE = /^(?:\d\d|F0|HV|P0|XX)[0-9A-Z]{3}$/;
/** PostgreSQL's classes for a value, a constraint and a rule raised by a trigger: the request met them, not an outage. */
const REQUEST_SQLSTATE = /^(?:22|23|P0)/;
/** A value that does not fit its column: too long, out of range, not a date, not a number, or text with a NUL character. */
const UNSTORABLE_SQLSTATE = new Set(['22001', '22003', '22007', '22008', '22021', '22P02', '22P05']);

type Failure = { code: string; message: string; name: string };

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The error and everything that caused it, outermost first. */
function chain(error: unknown, depth = 4): Failure[] {
  if (depth === 0 || Object(error) !== error) return [];
  const { code, message, name, cause, errors } = error as Record<string, unknown>;
  const inner: unknown[] = [cause, ...(Array.isArray(errors) ? errors : [])];
  return [{ code: text(code), message: text(message), name: text(name) }, ...inner.flatMap(each => chain(each, depth - 1))];
}

const isOutage = ({ code, message, name }: Failure): boolean =>
  CONNECTION_CODES.has(code)
  || (SQLSTATE.test(code) && !REQUEST_SQLSTATE.test(code))
  || name === 'TimeoutError'
  || CONNECTION_MESSAGE.test(message);

const hasOutage = (cause: unknown): boolean => chain(cause).some(isOutage);

/** Corrects a status that blames the wrong side: an outage is not a refusal, and a bad value is not an outage. */
function answerFor(status: number, error: string, cause: unknown): { status: number; error: string } {
  if (chain(cause).some(({ code }) => UNSTORABLE_SQLSTATE.has(code))) return { status: 400, error: UNSTORABLE };
  if (status > 500 || !hasOutage(cause)) return { status, error };
  return { status: 503, error: status < 500 ? UNAVAILABLE : error };
}

function answerFailure(res: Response, status: number, error: string, cause?: unknown, details?: unknown) {
  const answer = answerFor(status, error, cause);
  const corrected = answer.status !== status;
  if (cause !== undefined && (corrected || status >= 500)) console.error('[API] %s:', error, cause);
  return res.status(answer.status).json({ ok: false, error: answer.error, ...(details ? { details } : {}) });
}

/** Answers a failed request. Its cause goes to the log unless the request was refused, and to the client only outside production. */
export function apiError(res: Response, status: number, error: string, cause?: unknown) {
  const details = process.env.NODE_ENV === 'production' ? undefined : cause;
  return answerFailure(res, status, error, cause, details instanceof Error ? details.message : details);
}

/** For a failure whose text can name hosts, database users or code: only the log gets it. */
export const unexpectedError = (res: Response, status: number, error: string, cause: unknown) =>
  answerFailure(res, status, error, cause);

/** For a refusal that our own code explains in words the caller can act on, such as a minimum amount. */
export function callerError(res: Response, status: number, fallback: string, cause: unknown) {
  const explained = cause instanceof Error && cause.constructor === Error && !('code' in cause) && !hasOutage(cause);
  return explained ? answerFailure(res, status, cause.message) : answerFailure(res, status, fallback, cause);
}

/** A whole number from 1 to `maximum`, or `fallback` when `value` is not a number. */
export function boundedInteger(value: unknown, fallback: number, maximum: number): number {
  const parsed = Number.parseFloat(String(value));
  return Number.isFinite(parsed) ? Math.min(Math.max(Math.trunc(parsed), 1), maximum) : fallback;
}

/** Refuses a request that lacks an object its route cannot do without. A list is not one. */
export const requireObject = (field: string) => (req: Request, res: Response, next: NextFunction) => {
  const value: unknown = req.body?.[field];
  return value instanceof Object && !Array.isArray(value) ? next() : apiError(res, 400, `${field} is required`);
};

/** Express leaves `req.body` undefined when a request has no body, and the handlers read fields from it. */
export function defaultApiBody(req: Request, _res: Response, next: NextFunction) {
  req.body ??= {};
  next();
}

const UNREADABLE = new Map([[413, 'The request is too large.'], [415, 'The request uses an encoding that is not supported.']]);

/** The status that Express or its body parser gives a request it cannot read. A provider's error can carry a status of its own. */
function unreadableStatus(error: unknown): number | undefined {
  const { status, expose } = (error ?? {}) as { status?: number; expose?: boolean };
  return expose === true || error instanceof URIError ? status : undefined;
}

/** The last error handler of the API: whatever a route did not catch is answered as JSON, like everything else here. */
export function answerUnhandledError(error: unknown, _req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) return next(error);
  const status = unreadableStatus(error);
  if (status) return answerFailure(res, status, UNREADABLE.get(status) ?? 'The request could not be read.');
  return unexpectedError(res, 500, 'The request could not be completed.', error);
}
