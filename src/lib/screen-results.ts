/** Why a list could not be read, in words for the person who looks at the screen. */
export function listReadProblem(status: number, list: string): string {
  if (status === 401) return `Sign in to see ${list}.`;
  if (status === 403) return `This account may not see ${list}.`;
  return `The server could not return ${list} (HTTP ${status}).`;
}

/** A list may be called empty only after it was read: not while it loads, and not after the read failed. */
export function isKnownEmpty(state: { loading: boolean; problem: string; count: number }): boolean {
  return !state.loading && !state.problem && state.count === 0;
}

type SearchableAgent = { name: string; provider: string; role: string; protocol: string; capabilities?: string[] };

/** The agents that match both boxes of the Agent Network screen. An empty box matches every agent. */
export function filterAgents<T extends SearchableAgent>(agents: T[], query: string, capability: string): T[] {
  const words = query.trim().toLowerCase();
  const wanted = capability.trim().toLowerCase();
  return agents.filter((agent) => {
    const capabilities = (agent.capabilities || []).map((item) => item.toLowerCase());
    const textParts = [agent.name, agent.provider, agent.role, agent.protocol, ...capabilities];
    const text = textParts.join(' ').toLowerCase();
    const capabilityMatch = !wanted || capabilities.some((item) => item.includes(wanted));
    if (!words) return capabilityMatch;
    const wordList = words.split(/\s+/);
    const allWordsMatch = wordList.every((word) => text.includes(word));
    return capabilityMatch && allWordsMatch;
  });
}

/** The summary inside a model's structured answer; an answer that has none is shown as the model wrote it. */
export function readableAnalysis(output: string): string {
  try {
    const summary = (JSON.parse(output) as { executiveSummary?: unknown } | null)?.executiveSummary;
    return typeof summary === 'string' && summary.trim() ? summary : output;
  } catch {
    return output;
  }
}

type DataStatusSummary = {
  total: number;
  verified: number;
  notVerified: number;
  needsConfiguration: number;
  notObservable?: number;
};

/** The figures of the data status. One that the server did not send has no place on the screen, blank or zero. */
export function dataStatusFigures(summary: DataStatusSummary): Array<[label: string, value: number]> {
  const figures: Array<[string, number | undefined]> = [
    ['Total', summary.total],
    ['Verified', summary.verified],
    ['Not verified', summary.notVerified],
    ['Needs configuration', summary.needsConfiguration],
    ['Not observable', summary.notObservable],
  ];
  return figures.filter((figure): figure is [string, number] => typeof figure[1] === 'number');
}

type DecisionAnswer = { error?: string; executionStarted?: boolean; task?: { status?: string; error?: string } };

/** What an approval decision led to. A task that was approved but failed is never shown as done. */
export function approvalOutcome(decision: 'approved' | 'rejected', ok: boolean, answer: DecisionAnswer): string {
  const problem = answer.error || 'The decision could not be completed.';
  if (decision === 'rejected') return ok ? 'Rejected. Nothing was run.' : problem;
  if (answer.task?.status === 'completed') return 'Approved. The task ran and finished; its result is on the task.';
  if (answer.task?.status === 'failed') return `Approved, but the task failed: ${answer.task.error || 'no reason was given'}`;
  if (answer.task?.status === 'blocked') return `Approved, but it is not known whether the task finished, so it will not run again: ${answer.task.error || 'no reason was given'}`;
  if (ok && answer.executionStarted === false) return 'Approved and recorded. Nothing was run.';
  return problem;
}
