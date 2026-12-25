const WITHHELD = 'Details withheld from this public status; an authorized run returns them.';

/** Entries read "stage: message"; keep the stage. An entry in any other form is withheld whole. */
const stageOf = (entry: unknown): string => {
  const text = String(entry);
  const end = text.indexOf(': ');
  return end === -1 ? WITHHELD : text.slice(0, end);
};

/**
 * JSON copy of a status snapshot for the reads that anyone can make. Raw error text can name
 * internal hosts, database users or the server's own address, so this keeps that something failed
 * and which stage it was, and withholds the text. An endpoint can be a private server of the owner,
 * so its address is left out, and the reason for its state stays only if it is a code. The snapshot
 * itself is not changed.
 */
export function publicStatusView<T>(snapshot: T): T {
  return JSON.parse(JSON.stringify(snapshot, function (this: Record<string, unknown>, key, value: unknown) {
    if ((key === 'error' || key === 'lastError') && typeof value === 'string') return WITHHELD;
    if ((key === 'errors' || key === 'lastErrors') && Array.isArray(value)) return value.map(stageOf);
    if (typeof this.endpoint === 'string') {
      if (key === 'endpoint') return undefined;
      if (key === 'reason' && typeof value === 'string' && !/^\w+$/.test(value)) return WITHHELD;
    }
    return value;
  })) as T;
}
