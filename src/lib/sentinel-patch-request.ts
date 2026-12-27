import { refusal } from './refusal';

export type SentinelPatchRequest = { accepted: boolean; executed: boolean; details: string };

/** Asks the server for a patch. It records the request and changes no code, so the words here say that. */
export async function requestSentinelPatch(errorId: string, send: typeof fetch = fetch): Promise<SentinelPatchRequest> {
  try {
    const response = await send('/api/sentinel/crud', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'autofix', errorId, assignedBot: 'Dual-Consensus-Healer' }),
    });
    if (!response.ok) throw await refusal(response);
    const answer = await response.json() as { executed?: unknown } | null;
    if (answer?.executed === true) {
      return { accepted: true, executed: true, details: `The server reports that it ran the patch for [${errorId}].` };
    }
    return {
      accepted: true,
      executed: false,
      details: `The server recorded the patch request for [${errorId}]. No code was changed; that needs an authorized change through CI.`,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { accepted: false, executed: false, details: `The patch request for [${errorId}] was not accepted: ${reason.replace(/[.!?]?$/, ".")} No code was changed.` };
  }
}
