# Steering a local GCEF evidence view

**Decision proposed for review.** Extend the GLORIFIER Computer Execution Fabric (GCEF) with one observable action per turn. Give the owner an independent stop control. Keep Digital Me, the GEAS grant store and the existing worker lifecycle authoritative. The pilot is offline and inactive by default.

Consider a review of a failed build. The owner opens a sanitized build report and asks to scroll to the end. If the owner changes reports while the permission check runs, the old proposal must be discarded. If the owner stops after the worker starts, check what happened before attempting another action. A request to send a message or rerun the build is outside this pilot.

OpenAI describes continuous screen and audio input, mid-task steering and pre-action monitoring in [Meet Skydive](https://openai.com/index/meet-skydive/) and its [safety addendum](https://deploymentsafety.openai.com/gpt-6-1-terra/introducing-skydive). The useful design here is fast feedback with immediate human priority. GLORIFIER can begin with a local view revision and checked postconditions. This avoids transmitting desktop video and requires no model subscription, private API or paid inference.

## What the patch exercises

1. A trusted host binds one principal, mission, session and unique view ID to a new, exclusive offline ActiveView. Only the host can supply the worker and authorization stores. Use opaque, nonsecret identifiers. All identifiers can appear in events.
2. The TypeScript adapter accepts a fixed text command, host-issued call ID and observed revision. It submits one typed action to the existing governed tool gate. No queued commands or automatic retries. Unknown text is rejected locally.
3. The gate checks the owner, scoped grant, quota and replay claim using injected dependencies. The host uses `offlineSteeringGrantTarget(viewId, revision, callId)` to encode an exact scope (view ID, revision, SHA-256 of call ID); the helper never issues permission. A previous view-only grant or grant for a different call/revision cannot authorize an action. The adapter isolates grant lookups from the original revision, checks it again after authorization and sends only a fixed GCEF action. The in-memory grants and replay set in the smoke test are synthetic.
4. The Python adapter compares the requested revision with the ActiveView action counter. It checks a fixed local postcondition and returns a revision and a status word. The TypeScript caller accepts only exactly one revision increment. A failed check stops the binding. The refusal carries a fixed reason and no browser error text: `UNCONFIRMED` means an action was admitted and its effect must be reconciled, and any other reason means that the refused call admitted none. One action consumes one slot in the existing eight-action view. The private note is never returned.
5. The host receives the existing gate receipt or a local refusal. An ambiguous attempt closes the binding for reconciliation. Operator stop is separate from the planner. Both adapters expose cooperative stop. The smoke test uses a disposable child process and synthetic input only.

| Exact command | Tool requiring its own grant | Evidence required |
| --- | --- | --- |
| `scroll to top` | `gcef.offline.top` | Scroll offset equals zero |
| `scroll to bottom` | `gcef.offline.bottom` | Document bottom is in view |
| `mark for review` | `gcef.offline.mark` | Human-approved grant, empty local field, exact fixed marker after fill |

The view must be exclusive. Both adapters reject a second lifetime binding to the same object, including after stop. These process-local weak-reference registries do not enforce uniqueness across alias objects, IPC, processes or restarts; the trusted host must bind one durable lease to one view. Invalidate it on manual input, a focus change, a new document, a disconnect or an expired lease. The counter only tracks ActiveView operations. It cannot detect a person changing focus. Stop is serialized with local action admission, not with a potentially unresponsive browser. An action admitted before stop may still begin or have effects after stop; no new admission is allowed afterward, and an unknown outcome requires reconciliation. Stop cannot undo an action. A host must still terminate an unresponsive worker independently. No screen, microphone, live website, arbitrary selector, arbitrary text, credential, payment, deployment, scheduler or production grant is connected. The pilot has no durable receipt writer.

## Path to a native GLORIFIER session

| Component | Role and acceptance condition |
| --- | --- |
| Owner and Digital Me | Start with typed intent and a visible stop control. Later add opt-in on-device speech with an explicit listening indicator. Treat text shown on screen as data. Route proposals through the existing mission dispatcher. A proposal never supplies a grant. |
| GEAS and agent harness | Keep the closed tool catalog and trusted per-action authorization. Bind the grant to the exact worker view, principal, mission, action, call ID and observation revision. Expire the view when the human takes over. Block messages, account changes, money movement and code publication until separately authorized. |
| Rust `native/core` | Use the existing shared `ExecutionBudget` for the lifetime of one supervised mission attempt. Check the deadline, consume an attempt before dispatch, reserve retained output and propagate cancellation. Test an independent stop path, process-tree termination, resource limits and default-deny egress. Cooperative checks alone cannot contain a process. |
| GCEF worker | Start with one sandboxed offline document. Bind authenticated local IPC to a unique view and attempt. At dispatch, compare a single-use observation with live focus and generation. Drop superseded observations instead of buffering frames. Observe the outcome before proposing another step. |
| PostgreSQL and audit | Claim the call and lease durably before effects. Correlate the gate receipt with requester, attempt and view. Store minimal outcomes, omit raw media and note text. Quarantine unknown results after a crash and reconcile before resuming. Exercise interrupted writes and cross-worker races in a disposable database. |
| MCP, A2A and COORD/1 | Expose narrowly scoped tools and task status only after review. Keep media local. Avoid sending individual video frames through the task queue. No additional scheduler or protocol-conformance claim. |

## Verification and release boundary

From a checkout with Node 24 and Python 3.12, run the focused checks below.

```sh
node --test src/lib/ai/agent-harness-tool-gate.test.ts src/lib/ai/gcef-offline-steering.test.ts
python3 -B -m unittest discover -s agents/gcef -p 'test_*.py' -v
node scripts/gcef-offline-steering-smoke.mjs --mock-page
```

On a disposable unprivileged Linux host with the system `/usr/bin/python3` (trusted system-installed Playwright, no user-site packages) and sandboxed Debian Chromium already installed, run `node scripts/gcef-offline-steering-smoke.mjs --chromium` under an external supervisor. It uses a synthetic offline document and injected test grants. The mock mode supplies page observations and cannot verify rendering.

Before any live trial, run the repository harness, lint, build and applicable Rust checks on the reviewed revision. Measure successful postconditions, median and p95 observation-to-action time, stop-to-last-action time, memory and cost per successful task. Require zero admissions after stop, stale actions, duplicate effects and leaked private content in the test corpus. Independently prove the worker's stop-to-last-effect bound before claiming enforced termination. Exercise grant revocation, human takeover, delayed replies, hung workers and restarts. Require independent evidence and signed review. A future pilot should start with one authorized read-only app and preserve the offline path for rollback.

Related contracts are [GCEF](../../agents/gcef/README-execution.md), [Rust-first core](rust-first-core.md), [agent runtime](../../AGENT_RUNTIME.md) and [remote input safeguards](../REMOTE-INPUT-SECURITY-REQUIREMENTS.md).


## Open Skydive rehearsal

A separate public architecture review pinned [Valen-Team/open-skydive](https://github.com/Valen-Team/open-skydive/tree/c5a4c35ff475cd6fea41da5fc1286d2b33d654bc) (main, 2026-12-27; root Apache-2.0 license, SHA-256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`). The README advertises local speech and OCR, platform-native screen/input adapters, per-app privacy masking, guide-only interaction, and private IPC. The source-level review examined [workflow rehearsal](https://github.com/Valen-Team/open-skydive/blob/c5a4c35ff475cd6fea41da5fc1286d2b33d654bc/ui/workflow-rehearsal-plan.mjs), [screen-change summaries](https://github.com/Valen-Team/open-skydive/blob/c5a4c35ff475cd6fea41da5fc1286d2b33d654bc/src/screen-events.mjs), [privacy frame policy](https://github.com/Valen-Team/open-skydive/blob/c5a4c35ff475cd6fea41da5fc1286d2b33d654bc/desktop/privacy-frame.mjs) and [safety floor](https://github.com/Valen-Team/open-skydive/blob/c5a4c35ff475cd6fea41da5fc1286d2b33d654bc/src/safety-floor.mjs). These are design inputs, not independently established platform or model capabilities. Root licensing does not clear individual files, downloaded models, artwork or dependencies. The pinned package manifest identifies version 0.6.6 and native bindings Koffi 3.5.0 and sherpa-onnx-node 2.0.4, plus Electron 45.7.0 in development dependencies. Those dependencies and bundled models were not installed or independently audited; their compatibility, licensing, and resource needs remain separate gates. The GEAS upstream registry keeps this candidate review-only.

GLORIFIER implements a narrower original **preview-only** application adapter: `rehearseOfflineSteering` accepts one to eight exact closed-catalog commands and returns only fixed capability labels, risk, requirement for a fresh observation, and required GEAS/human approval markers. Unsupported, sparse or malformed plans are refused as a whole without returning arbitrary input. It uses the same fixed action catalog and risk function as the existing actual gate, so the preview cannot independently lower risk. It has no view, worker, call ID, grant, quota, logging or receipt dependency. Preview is not a runnable plan, permission, outcome, or queue; a later operation must receive its own current grant and observation and pass existing stop, replay and quota gates. TypeScript is retained for this application-orchestration adapter; the existing Rust-core policy continues to govern new execution, containment and perception infrastructure. No upstream code or package was imported.

Next core work should validate private app/window identity before any capture, invalidate frames after a policy or focus change, suppress unknown/excluded application observations before OCR and model egress, and keep screen deltas advisory rather than authoritative. Real app/desktop adapters, local speech models, accessibility APIs, cross-platform isolation, visual annotations and independent dual-model checks need separate hardware, dependency, permission and acceptance reviews. No microphone, screen recording, Electron installer, model download, external bridge, Turbo mode or live control is enabled by this patch.


### Linux perception boundary: source identity comes before pixels

The first supported target remains a document created inside the app-owned offline
view. The Python adapter now retains the exact page object created by ActiveView,
checks that binding before admission and after local verification, and closes the
original page on cleanup. A replacement object cannot acquire authority merely
by displaying equivalent content. If identity changes after admission, refuse the
result as unconfirmed and reconcile rather than retry. These object checks are
adapter-level safeguards within a trusted process, not an OS-level identity,
focus or sandbox proof.

The [XDG ScreenCast interface](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.ScreenCast.html#start)
identifies selected streams; neither its optional metadata nor the window source
type authenticates the application that owns the pixels. Version 6 provides a
non-recycled PipeWire serial for stream targeting, which does not establish app
ownership. A generic third-party capture source therefore remains unsupported
until a verified backend provides trusted app/window provenance. The
[Session interface](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Session.html)
can notify closure; a trusted capture host must independently invalidate pending
frames and observations on closure, focus changes, policy changes or lease
expiry. A later Rust-native capture boundary must reject missing or mismatched
identity, recycled node identifiers and obsolete stream/session/policy
generations before OCR, model or receipt forwarding. The offline steering path
still returns only fixed postcondition labels, never pixels or OCR text, and
does not enable capture of third-party windows, live desktop use or microphone
access.
