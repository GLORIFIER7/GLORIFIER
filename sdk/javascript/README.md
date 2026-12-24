# GLORIFIER JavaScript / TypeScript SDK

A server-side Node.js client for the versioned GLORIFIER Neural HTTPS/JSON API. The package ships an ECMAScript module plus TypeScript declarations; it does not expose caller tokens to browser bundles.

## Requirements

- Node.js 24.12.0 or newer (uses the built-in Fetch API).
- No runtime dependencies.

## Install and use

The standalone SDK is available on the [npm registry](https://www.npmjs.com/package/@glorifier7/neural-sdk/v/0.1.0). Install the published 0.1.0 version:

```sh
npm install @glorifier7/neural-sdk@0.1.0
```

For local development, install from a verified checkout with `npm install ./sdk/javascript`. Do not install or publish the root GLORIFIER application as the SDK. Package availability does not establish live Neural service readiness.

```js
import { GlorifierNeuralClient } from '@glorifier7/neural-sdk';

const client = new GlorifierNeuralClient({
  baseUrl: 'https://glorifier.glorifier.workers.dev',
  token: process.env.GLORIFIER_API_TOKEN,
});

const health = await client.health();
const readiness = await client.ready();

// A non-2xx response is returned with its original HTTP status. In particular,
// readiness HTTP 503 remains a not-ready observation and is never rewritten as success.
if (!readiness.ok) {
  console.log(`Neural readiness: HTTP ${readiness.status}`);
}

const task = await client.submitTask({
  task: 'Inspect the public interoperability contract',
  purpose: 'general',
  require_approval: true,
  action_class: 'read_only',
});
console.log(task.status, task.body);
```

## Security and wire behavior

- HTTPS is mandatory except for explicitly enabled loopback-only HTTP development tests.
- The canonical Worker origin is allowed by default. Other destinations require exact HTTPS origin allowlisting; paths, credentials, queries and fragments are rejected.
- Bearer tokens are attached only to `POST /api/neural/v1/tasks`, never to health or readiness probes.
- Redirects are not followed. Task submissions are not automatically retried because the current API has no idempotency key.
- Task JSON is limited to 65,536 UTF-8 bytes; task text is limited to 20,000 Unicode code points.
- Response bodies are limited to 1 MiB. Requests have a bounded timeout (default 8 seconds; maximum 60 seconds).
- Stable HTTP status, correlation ID and Retry-After metadata are returned to callers. Invalid UTF-8/JSON, oversized and interrupted responses raise `GlorifierApiError`, which also carries the same metadata in the unreleased source checkout (not a claim about the published 0.1.0 package).
- No provider credentials, wallet keys, blockchain-write capabilities, or governance bypasses are provided.

## Conformance

Run the dependency-free test suite with:

```sh
node --test sdk/javascript/test/*.test.mjs
```

Tests use an injected Fetch implementation and local `Response` objects. They verify client-side wire/security invariants but do not establish live Neural connectivity, provider readiness, deployment health, or A2A/MCP certification.

## Release checks (no publication)

From the repository root, use Node.js 24.12 or newer:

```sh
npm --prefix sdk/javascript test
npm pack ./sdk/javascript --dry-run --offline --ignore-scripts
```

The archive must contain only the package manifest, the ESM client,
TypeScript declarations, README, and license. The test suite installs a
local archive into an empty project with scripts and network access
disabled. The existing GitHub workflow is validation-only; a GitHub
Release does not publish this package or the root application. Any future registry staging or publication requires separate maintainer approval. Do not republish the existing 0.1.0 version.
