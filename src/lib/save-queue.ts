type State = Record<string, unknown>;

/**
 * Sends one save at a time. A slider makes many saves within a second, each with the whole value: sent side
 * by side, an older one can reach the database last and win. What is asked for meanwhile waits, and only its
 * newest value is sent.
 *
 * `report` gets the reason while anything is unsaved, and null once all of it was saved.
 */
export function createSaveQueue(send: (state: State) => Promise<void>, report: (problem: Error | null) => void) {
  const unsaved = new Set<string>();
  let waiting: State | null = null;
  let running = false;

  const run = async () => {
    running = true;
    while (waiting) {
      const state: State = waiting;
      waiting = null;
      try {
        await send(state);
        for (const key of Object.keys(state)) unsaved.delete(key);
        // A save of one thing says nothing about another one that failed.
        if (unsaved.size === 0) report(null);
      } catch (error) {
        for (const key of Object.keys(state)) unsaved.add(key);
        report(error instanceof Error ? error : new Error(String(error)));
      }
    }
    running = false;
  };

  return (state: State): void => {
    waiting = { ...waiting, ...state };
    if (!running) void run();
  };
}
