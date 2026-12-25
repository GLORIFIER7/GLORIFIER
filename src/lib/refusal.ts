/** Why the server refused a request, in its own words when it gave any. */
export async function refusal(res: Response): Promise<Error> {
  const body = await res.json().catch(() => null);
  const message = [body?.error, body?.detail, body?.title].find(value => typeof value === 'string' && value.trim());
  return new Error(message ?? `The server refused the request (HTTP ${res.status}).`);
}
