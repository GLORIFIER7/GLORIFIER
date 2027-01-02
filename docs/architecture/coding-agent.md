# The coding agent

GLORIFIER's own coding agent takes one small job in plain words, reads the repository, changes
files, runs tests, fixes what fails, and brings back one signed draft pull request. It runs at no
cost: an open model on a free GitHub runner. It is off until the owner switches it on.

It is original code. It contains no source or prompts of Claude Code or Codex, and this page makes
no claim that it codes as well as they do. What was measured is at the end.

## How a job runs

1. The owner writes the job into an issue of their own. The Workspace screen makes the link for it.
2. The owner adds the comment `/glorifier fix`, `/glorifier plan` or `/glorifier explain`. The
   existing [coding intake](../../digital-me/docs/coding-agent.md) checks who, what and where, and
   admits the command into the mission ledger.
3. **Code** (`digital-me-coding-agent.yml`): a fresh runner downloads the pinned model and does the job.
4. **Approval**: the existing `digital-me-publication-approval` environment asks the independent
   reviewer. The existing gate then proves that the approval is real and not the owner's own.
5. **Publish**: a third job puts the change on a clean checkout, checks it again and opens a
   signed draft through the Digital Me app. CI and review follow as for every pull request.

Merging and deploying are separate decisions of people. Nothing in the agent can do either.

## Who can do what

| Place | Holds | Can't |
| --- | --- | --- |
| The model | the conversation, and thirteen tools | reach files or commands except through the tools |
| The sealed box | a throwaway copy of the files, installed packages (read-only) | use a network, see settings or other processes, gain privileges, change the real files |
| The code job | a read-only token that only the checkout step gets | see a secret, push, open a pull request |
| The publish job | the app key | run any part of the change, approve, merge |

Every tool call goes through the [governed tool gate](geas-copilot-sdk-pattern-gap-matrix.md) with the
admitted job as its grant, and leaves a receipt. The journal of a run is a chain of digests.

What the agent reads is never an instruction to it. That is not left to the model: owner files stay
closed in `policy.mjs`, commands have no network, and the change is judged by the harness.

## When a change counts as done

The model can only ask. `checks.mjs` then decides, on the files as they are:

- the change keeps to the limits of `scripts/ai-fleet-diff-policy.mjs` (20 files, 800 lines, no owner
  files) and holds no known credential format;
- JavaScript parses, and the type check passes when TypeScript changed;
- the tests of the change and the tests that import a changed file pass. A test that already failed
  before the change is reported, not counted;
- for a fix or a feature, a new or changed test fails on the old code. Without that proof the job
  goes back to the model;
- the commands that the owner named in the job pass.

After five failed tries, sixty steps or five hours the job stops. Unfinished work is shown, never
published. When the model stops early but a fix or a feature with its test already passes every check,
the change is handed over with a note that says so.

## Model and machine

`gpt-oss-20b` (open weights, Apache 2.0) through `llama-server` of llama.cpp (MIT), both pinned by
digest, on the four processors and 16 GB of a free runner. The client refuses every address but the
machine itself, so the files go to no company and no key is needed.

GitHub's terms allow Actions for the production, testing and deployment of the software in the
repository that uses it, and forbid a serverless service or a load out of proportion to its use. So
this design works on this repository only, starts on the owner's command, and does one job at a time.
It must not be offered to other people or for other repositories from these runners.

## Exception from the Rust-first policy

| Field | Content |
| --- | --- |
| Component | `digital-me/src/coding-agent/` (agent loop, tools, box launcher) |
| Language | JavaScript on Node 24, without packages |
| Reason | It extends the existing Digital Me intake, tool gate, diff policy and publisher, which are JavaScript and TypeScript. The containment itself is done by bubblewrap and the kernel, not by this code. |
| Alternative | A Rust worker under `native/`. It would need a second copy of the gate, the policy and the publisher, or a bridge to them. |
| Metrics | The model takes nearly all the time of a job: a full check of a change took 6 seconds here, a step of the model 30 to 90 seconds. |
| Risk | The launcher could build a weaker box than it says. So it proves the walls (network, outside files, settings, privileges, processes) before the first command and refuses to run without them. |
| Rollback | Leave `DIGITAL_ME_CODING_AGENT_ENABLED` unset, or revert the change. |

## Switching it on

Set the repository variable `DIGITAL_ME_CODING_AGENT_ENABLED` to `true`. The intake's own switches and
environments stay as they are. Remove the variable to switch it off.

## Limits

- It is made for small jobs with a clear goal. The model reads about 10 to 20 tokens a second and writes about 5, so a small job takes 15 to 40 minutes.
- It works on JavaScript and TypeScript best. Other languages have no automatic test run in the checks.
- It can't install packages, go online, look at a page, or change owner files such as workflows,
  `package.json`, `server.ts` and migrations.
- The mission in the ledger stays admitted and blocked. The outcome is in the run, its evidence file
  and the pull request, not yet in the ledger.
- It doesn't answer review comments on its own draft yet. Give it a new job instead.

## What was measured

