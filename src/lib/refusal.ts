/** Why the server refused a request, in its own words when it gave any. */
export async function refusal(res: Response): Promise<Error> {
  const body = await res.json().catch(() => null);
  return new Error(typeof body?.error === 'string' && body.error ? body.error : `The server refused the request (HTTP ${res.status}).`);
}
