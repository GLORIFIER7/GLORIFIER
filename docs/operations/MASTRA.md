# Mastra build verification

The root package pins Mastra Core. The standalone builder loads `src/mastra/index.ts`.
It does not start the GLORIFIER backend or register agents, tools, workflows, or MCP servers.
Execution and recovery are disabled pending a separately reviewed identity and authorization design.
Framework liveness and authentication discovery may still answer public requests.

Use the locked dependencies and Node 24. Check the entry with
`node --import tsx/esm --test scripts/mastra-entry.test.mjs`. For a standalone build, run
`MASTRA_TELEMETRY_DISABLED=1 mastra build` from the repository root using a separately installed
Mastra CLI (tested with 1.44.1). Keep the generated `.mastra/` directory local.

For a local smoke test run
`MASTRA_TELEMETRY_DISABLED=1 MASTRA_HOST=127.0.0.1 PORT=4111 node .mastra/output/index.mjs`.
Check that `GET /health` succeeds and `GET /api/agents` and `GET /api/workflows` reject both
anonymous callers and invalid bearer tokens. Stop the server after the check.

These checks establish local build and access behavior only. Before release, confirm the
linked project, configured branch, exact revision, cost limit, and private build logs.
The production check must pass on the intended revision before claiming recovery.
