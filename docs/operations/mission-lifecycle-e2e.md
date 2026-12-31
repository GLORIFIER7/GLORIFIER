# End-to-end mission test

`node scripts/e2e/mission-lifecycle.mjs` runs the real `server.ts` through the whole chain:

objective, policy, admission, storage, orchestration, tool execution, verification, receipt,
independent review, reconciliation and final report.

It starts a private PostgreSQL, restarts the server five times, kills it once in the middle of a
write, and checks after each restart what is stored. It takes about 15 seconds, costs nothing and
needs only Node and an installed PostgreSQL. `--json=result.json` writes a machine-readable result.
To use an existing empty test database, set `MISSION_E2E_DATABASE_URL` to an explicit loopback IP and port. The test rejects remote URLs, connection-override parameters and an existing database containing tables. Required CI uses a dedicated empty database on its existing PostgreSQL 18 service; no live services, secrets or paid model calls are used.

## What it proves, and what it does not

| Part | In this test |
| --- | --- |
| Server, routes, policy, mission store, agent runtime, receipts, provenance chain | The real code |
| Database | A real PostgreSQL, private to the run |
| GitHub, sign-in check, model | Local stand-ins. Their answers are made up |
| Time | The ten-minute lease is moved into the past instead of waited for |
| Network | Every connection outside this machine is refused, and the refused hosts are listed in the result |

The result carries `evidenceClass: "local-simulated"`. It is not staging or production evidence, and
it says nothing about real GitHub answers, the quality of a real model or the Digital Me publication
path, which has its own tests.

## What it covers

1. Four missions are admitted with a recorded policy decision. A stranger, a missing sign-in and a
   key reused for other work are refused. Nothing runs before the owner approves the exact mission.
2. A read-only mission is planned by the council and the AI CEO, executed and verified.
3. A change makes one branch, one file update and one draft pull request, and never touches `main`.
   It gets one receipt. The owner's own review is refused and a second administrator's is accepted.
4. The server is killed after the branch was made but before it heard back. After the restart the
   write is not repeated and not reported as done. The owner settles it with a reference.
5. A request from another agent waits for the owner. A refused one never runs. No model is open here, so
   approving the other one runs nothing and leaves it waiting. The run after an approval, also with
   three taps at once, is tested in `src/lib/a2a-runtime.postgres.integration.test.ts`.
   After the restarts its sender still reads it, in the state that is stored now, and nobody else can.
6. After another restart every report, receipt and evidence link reads the same.
