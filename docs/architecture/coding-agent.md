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
3. **Authorize** (`digital-me-coding-agent.yml`): being admitted is not a permission to run. A job of its own
   checks that the ledger admitted this very command in this run, asks GitHub again whether the command and
   the issue still stand, and gives a permission for this one mission on this one commit, for twelve hours.
   One job works at a time and one more can wait. When a third one comes, GitHub cancels the one that waits;
   the Workspace screen shows that, and the owner can add the comment again.
4. **Code**: a fresh runner downloads the pinned model and does the job. The tool gate wants the permission
   before every tool call. Without a valid one nothing runs. The page of the run and its log both show the
   finished change, so it can be read before anybody approves it.
5. **Approval**: the existing `digital-me-publication-approval` environment asks the independent
   reviewer. The existing gate then proves that the approval is real, by a reviewer that the environment
   names, and not the owner's own.
6. **Publish**: a third job puts the change on a clean checkout, checks it again and opens a
   signed draft through the Digital Me app. CI and review follow as for every pull request.

Merging and deploying are separate decisions of people. Nothing in the agent can do either.

## Who can do what

| Place | Holds | Can't |
| --- | --- | --- |
| The model | the conversation, and thirteen tools | reach files or commands except through the tools |
| The sealed box | a throwaway copy of the files, installed packages (read-only) | use a network, see settings or other processes, gain privileges, change the real files |
| The authorize job | a read-only token | see a secret, run a model, change anything |
| The code job | a read-only token that only the checkout step gets | see a secret, push, open a pull request |
| The publish job | the app key | run any part of the change, approve, merge |

Every tool call goes through the [governed tool gate](geas-copilot-sdk-pattern-gap-matrix.md) with the
permission of step 3 as its grant, and leaves a receipt. The journal of a run is a chain of digests.

An edit after which a file no longer parses is taken back, and the model sees the lines as they are.

What the agent reads is never an instruction to it. That is not left to the model: owner files stay
closed in `policy.mjs`, commands have no network, and the change is judged by the harness.

What the reviewer sees is what goes out. The model can't change `.gitattributes`, which tells git and GitHub
what to show of a file, and a change does not go out when git shows other bytes than the file holds.

To take a permission back while the agent works, cancel the run. It then stops and still leaves its report. To
take it back before, delete the comment or close the issue. The permission is in the run and its evidence, not
in the ledger, because the place that runs a model gets no way into the database.

## What the sealed box has to hold

The code in the box is written by a model that reads text from a public repository. So it counts as hostile.

| It could try to | What stops it |
| --- | --- |
| read keys, settings or files of the runner | an empty environment, and a file system that holds only `/usr`, a few files of `/etc`, Node and the copy |
| read a credential that stands in a file of the repository | such files stay closed by name, and known credential formats are taken out of everything that a command prints |
| send something out, or ask the cloud for an identity | no network at all: not the internet, not the runner's own services, not the model server |
| change the real files, git's objects or the installed packages | it works on a copy that is thrown away; the other two are read-only |
| become root, or open a box of its own | no capabilities, no new privileges, no further user namespaces |
| see or stop other processes, or stay after the end | a process namespace of its own, which ends with the command |
| use up the runner | limits on time, output and file size; when memory runs out, the command ends first |

To make the box, the code job allows user namespaces to ordinary programs on its runner
(`kernel.apparmor_restrict_unprivileged_userns=0`). That widens what a program outside the box could try
against the kernel of that runner. It is a machine for one job that holds no secret and is deleted afterwards.
A hole in the Linux kernel itself is not covered: whoever gets out of the box that way is on that machine, with
the internet and the evidence folder in reach. The reviewer's approval, the checks of the publish job and
the draft stand behind it.

Output is filtered by known formats. A command that changes the form of a credential before it prints it is
not stopped by that. It matters little here: the repository is public, its files are what everybody can read,
and nothing can leave the box except what the model reads on the same machine.

## When a change counts as done

The model can only ask. `checks.mjs` then decides, on the files as they are:

- the change keeps to the limits of `scripts/ai-fleet-diff-policy.mjs` (20 files, 800 lines, no owner
  files) and holds no known credential format;
- JavaScript parses, and the type check passes when TypeScript changed;
- every test that the change adds or alters passes, and so do the tests that import a changed file, the
  first twelve of them. How many more there are is in the list of checks: those wait for the full CI. A test
  that already failed before the change is reported, not counted;
- a test whose old lines the change altered or removed also passes as it was. If it doesn't, the model is
  told once to put the lines back; after that the reviewer sees it in the list of checks;
- for a fix or a feature, a new or changed test fails on the old code. Without that proof the job
  goes back to the model;
- the commands that the owner named in the job pass.

When all of this holds for the first time, the model gets its own change and the job side by side once
more, to look for what is missing or does not belong there. Then the change goes out. When that second
look spoils the change or takes more than ten steps, the version that passed goes out instead.

In this repository a workflow names most of its test files one by one, so GitHub does not run a test in a new
file by itself. Only the owner changes workflows. So such a file is allowed, but the list of checks says that
no workflow runs it. And when another test file covers the same code, passes, and runs on GitHub, the model is
asked in its second look to move the test there (`ci-tests.mjs`). The model acts on this, so a file counts as run
whenever that is in doubt: when a workflow starts a runner that looks for the tests itself, or a pattern or a
name fits in any folder.

After five failed tries, sixty steps or five hours the job stops, also in the middle of an answer or a
check. A check that was broken off counts as none. Unfinished work is shown, never published. When the
model stops early but a fix or a feature with its test already passes every check, the change is handed
over with a note that says so.

## Model and machine

`gpt-oss-20b` (open weights, Apache 2.0) through `llama-server` of llama.cpp (MIT), both pinned by
digest, on the four processors and 16 GB of a free runner. The client refuses every address but the
machine itself, so the files go to no company and no key is needed.

GitHub's terms allow Actions for the production, testing and deployment of the software in the
repository that uses it, and forbid a serverless service or a load out of proportion to its use. So
this design works on this repository only, starts on the owner's command, and does one job at a time.
It must not be offered to other people or for other repositories from these runners.

## On your own machine

The same agent runs in any git repository on a Linux machine with bubblewrap, Node 24 and a model
server of your own:

```bash
llama-server -m gpt-oss-20b-MXFP4.gguf --jinja -c 24576
glorifier code fix "The last page is missing when a list is not full"
```

It works in a second checkout, shows the change, and asks before it touches a file. It never commits
or pushes. Its permission is for that one job. Ctrl+C or closing the terminal takes it back, and the second
checkout goes away with it. Only a yes counts as a yes at the question, and after any other answer the
command says where the change is kept. The command works from a checkout of this repository, because the npm
package does not hold the agent.

The VS Code extension in `integrations/vscode` starts the same command: **GLORIFIER: Ask for a
change**. It shows the change first and has one button to put it into the files. The extension is not
published. Its tests run against a stand-in for the editor, not in VS Code itself. The tests of the
command use a stand-in for the model. What it did with the real one stands further down.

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

- It is made for small jobs with a clear goal. The model reads about 10 to 20 tokens a second and writes about 5, so a small job takes 10 to 60 minutes.
- It works on JavaScript and TypeScript best. Other languages have no automatic test run in the checks.
- It can't install packages, go online, look at a page, or change owner files such as workflows,
  `package.json`, `server.ts` and migrations.
- The mission in the ledger stays admitted and blocked. The outcome is in the run, its evidence file
  and the pull request, not yet in the ledger.
- It works like a beginner who tests diligently. Its changes can pass every check and still get a detail
  wrong, mostly something that had to stay as it was, and its new lines can be laid out untidily. So an
  attentive review is part of the design, not a formality.
- It doesn't answer review comments on its own draft yet. Give it a new job instead.

## What was measured

On January 2, 2027, on free GitHub runners, with the real model and the real tests of this
repository at `81d83a02`. For each job a hidden test was written before the first run and never shown
to the agent. "Right" means that the hidden test passes on the agent's change and that Claude, which built
the agent, found no mistake when it read the change. No person has reviewed these changes. Nothing was
published: they stayed in the logs of the runs.

| Job | Run, agent commit | Outcome | Steps, minutes |
| --- | --- | --- | --- |
| Question about a limit in the command line tool | 53252408146, `f6ae06f9` | right (by reading) | 4, 6 |
| Fault: an empty list of open stages on the mission screen | 53252408146, `f6ae06f9` | right | 13, 13 |
| the same, twice, after a change of settings | 53256156588, `dd9006ef` | both got stuck in a broken edit, ended by hand | 24 and 22, 30 |
| the same, with the new editing tools | 53259936410, `2aafbec2` | right change, but cut off by an error of the model server | 12, 9 |
| the same, asking again after such an error | 53262038963, `c62ca0ca` | right | 14, 12 |
| Fault: `12abc` read as the number 12 | 53258145248, `df578c75` | right, twice | 20 and 14, 23 and 27 |
| the same | 53259936410, `2aafbec2` | right | 9, 15 |
| New module with tests: a duration in words | 53256156588 and 53258145248 | right, three times | 10 to 12, 19 to 24 |
| **First sight:** two search words that don't stand together | 53259936410, `2aafbec2` | right | 16, 31 |
| **First sight:** one shared function for three files | 53259936410, `2aafbec2` | cut off by an error of the model server, not finished | 15, 16 |
| the same, asking again after such an error | 53262038963, `c62ca0ca` | right, four files | 11, 24 |
| **First sight:** the number of found agents on a screen | 53259936410, `2aafbec2` | not right: shows the number too early, and left a placeholder line | 38, 54 |
| the same, with a second look at its own change | 53265890628, `2ccb00d5` | not finished: got lost in a broken edit | 26, 39 |
| **First sight:** numbers with the country code | 53265890628, `2ccb00d5` | not right: does what was asked, but also changes some wrong numbers | 18, 27 |
| **First sight:** another message when both search boxes are empty | 53265890628, `2ccb00d5` | right | 25, 42 |
| two search words, again | 53265890628, `2ccb00d5` | not right: passes the hidden test, but reading it showed that it narrows the other filter | 28, 61 |
| numbers with the country code, again | 53270501866, `3eb7cebf` | not right: passes the hidden test, but reading it showed that 63 and any ten digits now count as a mobile number | 32, 42 |
| the number of found agents, again | 53270501866, `3eb7cebf` | right | 24, 57 |
| **First sight:** only full ISO times as the time of an approval | 53270501866, `3eb7cebf` | not finished: every check had passed after 33 minutes, then the second look broke the test and went in circles. Ended by hand | 25, 90 |
| **First sight:** a rate that was fetched before it was observed | 53270501866, `3eb7cebf` | right, with untidy indentation | 30, 63 |
| two search words, a third time | 53279947110, `b7d84acd` | right | 19, 22 |
| the fetched rate, again | 53279947110, `b7d84acd` | not right: it changed what an old test expects to fit its code | 12, 11 |
| only full ISO times, again | 53279947110, `b7d84acd` | right, with untidy indentation | 21, 39 |
| **First sight:** sizes of a picture that are out of range | 53281553352, `7440a905` | right | 12, 11 |
| the fetched rate, a third time | 53281553352, `7440a905` | right | 27, 39 |
| numbers with the country code, a third time | 53281553352, `7440a905` | not right: changes every text that starts with 63 | 26, 52 |

Of the eight jobs at first sight, four came out right. On the last two versions, four of six did. The
faults in between led to most of the rules above, so the later rows are the better guide. After the last
measured version only small things changed: a finish that the model writes down instead of calling counts
as one, and new lines are laid out more neatly. Tests cover both.

### The first real job

On January 2, 2027, the owner gave the first job on `main` (issue 1701, run 53302294221): the two search words that
don't stand together. It took 14 steps and 18 minutes. The independent reviewer approved it, and the publish
job opened the signed draft 1702. The change is right, by the hidden test and by reading it. After Claude had
moved its test, it was reviewed and merged as `3dc89b2f`.

Two things were not good. The agent had put its test into a new file that no workflow runs, and the change
could not be read without a sign-in before it was approved. Both led to the rules above. In the run below the
model followed the first one.

### The command on a terminal

On January 2, 2027, the owner had `glorifier code` tried once with the real model (run 53315299296, commit
`9517c794`), on a free runner that was used like the machine of a person: one checkout, with a line in it that was
not committed. The model and its settings were those of the agent on GitHub.

| Use | Outcome | Steps, minutes |
| --- | --- | --- |
| Ctrl+C at the second step of a question | the job stopped, and the second checkout was gone | 2, 3 |
| **First sight:** a fix for a heartbeat time that can't be read, answered with yes | right, by the hidden test and by reading. The change was in the files, nothing was committed, and the own line of the person was untouched | 13, 23 |
| A question about this command, in the form that the editor uses | right, with the right lines | 5, 8 |

The model first wrote its test into a new file, was told that GitHub doesn't run it, and moved it into the file that
GitHub does run. Two of its new lines stood too far to the right. They are laid out properly since then, which a test
covers. One run on one repository shows that the command works, not how often its changes are right.

The first tries of two jobs on an Arm runner were ended by hand after 40 minutes, because reading had
slowed to 4 tokens a second. That led to the Intel and AMD runners and to shorter output of the tools.

## What is shown, and what is not

| Claim | Shown by |
| --- | --- |
| Without a valid permission no tool runs: missing, for another job or commit, expired, taken back | `coding-agent-grant`, `-tools` and `-loop` tests |
| Publication stops when the environment is missing, when nobody, the owner or somebody else approved, when a job before it failed, in a second try of the run, and while the switch is off | `publication-gate` tests, and the conditions of the workflow itself, played through in the `coding-agent-workflow` test |
| The draft holds exactly the change that was checked. Another content, another digest, a whole other change, another job's folder, or no folder opens nothing | `coding-agent-handover` test: the two real programs one after the other, with stand-ins for the model and GitHub |
| Only the publish job can reach the app key | `coding-agent-workflow` and `signer-transition` tests |
| The box holds on the runner image in use | `digital-me-coding-sandbox.yml` runs these tests there on every pull request that touches them, and skips none |
| A job that breaks off leaves its report and no change to publish: time, steps, no model server, unreadable answers, a cancelled run | `coding-agent-handover` test, with the steps of the workflow word for word, cancelled the way GitHub does it |

The whole way on GitHub, from the owner's comment to a signed draft, was shown once, by the first real job.
What happens there when something fails on the way is shown by the tests above only.

The agent was not compared side by side with Claude Code or Codex, and its model is far smaller than theirs.
