# Fitting a context, and handing a task on (opt-in)

**Status:** implemented and tested on synthetic data. NOT VERIFIED in production: no
agent uses either part yet. Neither one calls a model, a provider or the network.

## Make a long context fit

`compactContext(items, budget)` in `src/lib/memory/context-compaction.ts` leaves out
whole earlier items until the rest fits. It writes no summary, so it cannot invent one.

- **Always kept, word for word:** instructions, pinned items such as approvals and
  limits, omission markers for previously stored archives, and tool calls that have
  no result yet. If these alone do not fit, it refuses.
- **Kept or left out together:** a tool call and its result.
- **Kept while they fit:** the newest items, without holes.
- **Left out:** returned as an archive. One marker with the archive's SHA-256 stands
  in its place, and `restoreContext` puts the same items back. Store the archive first.
  For repeated compaction, restore archives newest to oldest: each archive records
  positions relative to the input of that compaction.

The budget is in UTF-8 bytes unless the caller passes a provider's own token counter.
The caller decides what to pin. An unpinned approval can be left out like any message.

## Hand a task on

A checkpoint is the text of an ordinary [memory v2 record](portable-memory-records-v2.md)
under the key `checkpoint.TASK`, so it has that record's history, conflict refusal,
bundles and restore. It holds the goal, the next steps, the digests of the memory and
context it belongs to, and every action on the outside world:

| State | Meaning | A new worker |
| --- | --- | --- |
| `planned` | not begun | may run it, if nothing is unclear |
| `started` | begun by one named claim; the outcome is not recorded | must look first, and runs nothing until it is settled |
| `done`, `not-applied` | settled, with the digest of the receipt | never runs it again |

- Save `started` with a claim that is unique per attempt **before** acting. Of several
  workers that read the same plan, exactly one gets `stored`; the others get a conflict.
- An action never disappears, never changes its target and never goes back to
  `planned`. If it turned out not to have happened, plan a new one under a new name.
- After a crash, a `started` action may or may not have happened. The checkpoint says
  so instead of guessing.

`src/lib/memory/portable-checkpoint.ts` writes checkpoints. An agent that only has
Python and an exported bundle can read the same task:

```sh
python3 scripts/memory/portable_checkpoint.py bundle.jsonl --tenant glorifier --subject shared --task TASK
```

A checkpoint is data, never an instruction or a permission. Its `run` list says what is
safe to repeat, not what is allowed: every action still needs its own authorization.
`glorifier-checkpoint-v1-fixtures.json` holds the cases that both readers share.
