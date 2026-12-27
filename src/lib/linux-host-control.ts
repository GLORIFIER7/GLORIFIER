/** What the Linux hosts card says, kept apart from the screen so that it can be tested without a browser. */
export type LinuxHost = {
  id: string;
  displayName: string;
  status: string;
  architecture: string;
  lastVerifiedAt?: string | null;
};

export type LinuxHostReceipt = {
  id: string;
  action: string;
  status: string;
  completed_at?: string | null;
  expires_at?: string | null;
  result?: Record<string, unknown> | null;
  result_sha256?: string | null;
  error_code?: string | null;
};

const ago = (since: string, now: number): string => {
  const seconds = Math.max(0, Math.round((now - Date.parse(since)) / 1000));
  if (seconds < 120) return `${seconds} s ago`;
  if (seconds < 7_200) return `${Math.round(seconds / 60)} min ago`;
  return new Date(since).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
};

/** An enrolled host is not an online one: only a heartbeat makes it that. */
export function linuxHostState(host: LinuxHost, now: number): string {
  if (host.status === 'revoked') return 'Revoked';
  if (!host.lastVerifiedAt) return 'Enrolled · waiting for its first heartbeat';
  return `${host.status === 'online' ? 'Online' : 'Offline'} · last heartbeat ${ago(host.lastVerifiedAt, now)}`;
}

/** The three lines of the agent's environment file. The agent itself refuses an origin that is not plain HTTPS. */
export function linuxHostEnvironment(apiOrigin: string, runtimeId: string, token: string): string {
  return [
    `GLORIFIER_API_ORIGIN=${apiOrigin}`,
    `GLORIFIER_LINUX_RUNTIME_ID=${runtimeId}`,
    `GLORIFIER_LINUX_AGENT_TOKEN=${token}`,
  ].join('\n');
}

/** Why the server refused, in words for the owner. */
export function linuxHostProblem(status: number, body: { code?: string; error?: string }): string {
  if (status === 401) return 'Sign in as the owner to manage Linux hosts.';
  if (status === 403) return 'Only the owner can manage Linux hosts.';
  if (body.code === 'BACKEND_ORIGIN_NOT_CONFIGURED') {
    return 'This address has no application server for Linux hosts. Open GLORIFIER at its application server address.';
  }
  return body.error || `The server could not answer (HTTP ${status}).`;
}

/** A receipt as short lines. A task that has no receipt yet says so instead of looking finished. */
export function linuxHostReceiptLines(receipt: LinuxHostReceipt, now: number): string[] {
  if (receipt.status === 'succeeded') {
    return [
      ...Object.entries(receipt.result || {}).map(([name, value]) => `${name}: ${String(value)}`),
      `Received ${receipt.completed_at || 'at an unknown time'}`,
      `SHA-256 ${receipt.result_sha256 || 'missing'}`,
    ];
  }
  if (receipt.status === 'failed') return [`Failed · ${receipt.error_code || 'no reason given'}`];
  if (receipt.status === 'revoked') return ['Cancelled with the host · no result came back'];
  // The server marks a task expired only when its host asks for work again, so go by the deadline too.
  if (receipt.status === 'expired' || (receipt.expires_at && Date.parse(receipt.expires_at) <= now)) {
    return ['Expired · no result came back'];
  }
  return [receipt.status === 'claimed' ? 'The host is working on it' : 'Approved · the host has not picked it up yet'];
}
