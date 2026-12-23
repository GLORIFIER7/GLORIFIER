# Releases and Change Control

## Pull-request workflow
- Keep changes small and scoped.
- Describe the issue, implementation, tests, risks, and rollback.
- Inspect changed files and generated artifacts.
- Require relevant CI and security checks.
- Resolve review feedback before merging.
- Record the final merge commit and deployment revision separately.

## Approval boundaries
A passing check is evidence about that check only. It does not automatically authorize merge, release, production deployment, secret changes, or spending.

## Release record
Include release identifier, commit SHA, environment, approving human, checks performed, deployment timestamp, smoke-test results, known limitations, and rollback reference.

## SDK release notes

The following are user-facing notes for the independently published standalone SDKs. They are not releases of the root application, backend deployment records, or a statement of live Neural service readiness.

### Python Neural client 0.1.0 — initial package

- Install or pin with `python -m pip install glorifier-neural-client==0.1.0` (Python 3.10+). This is an initial release; there is no previous public package version to migrate from.
- Provides a standard-library HTTPS/JSON client for the mapped health, readiness and authenticated task routes. Readiness errors remain errors; credentials are not sent to health/readiness probes.
- [PyPI package and files](https://pypi.org/project/glorifier-neural-client/0.1.0/), [GitHub release notes and signed tag](https://github.com/GLORIFIER7/GLORIFIER/releases/tag/python-sdk-v0.1.0), [publishing source](https://github.com/GLORIFIER7/GLORIFIER/commit/4f1d5bef8c094719e370c27de59fe33e10bb771f), [client reference](../../sdk/python/README.md).

### JavaScript / TypeScript Neural client 0.1.0 — initial package

- Install or pin with `npm install @glorifier7/neural-sdk@0.1.0` (Node.js 24.12+). This is a standalone server-side SDK, not the root application. The documented 0.0.0-stage bootstrap placeholder is not an end-user release.
- Provides the ESM client and TypeScript declarations for the mapped Neural API, with no runtime dependencies. Authenticated task calls stay server-side; redirects are rejected, request/response sizes and timeouts are bounded, and task submissions are not retried automatically.
- This is the initial end-user release. No prior end-user version migration is documented. Browser compatibility and production Neural connectivity are not claimed.
- [npm package](https://www.npmjs.com/package/@glorifier7/neural-sdk/v/0.1.0), [client reference](../../sdk/javascript/README.md), [release process and available evidence](../architecture/npm-sdk-stage-only.md). The exact publishing source revision and signed npm release tag are not independently established here; do not infer them from the Python tag or current main.

Both SDKs use the [public Neural adapter API contract](../architecture/openapi/glorifier-neural-adapter.openapi.json). [Container snapshot identity and evidence](../dockerhub-release.md) are separate from SDK release notes. Other artifacts and service deployments require their own release evidence. See [GitHub Releases](https://github.com/GLORIFIER7/GLORIFIER/releases) for the repository's published release records.

## Required notes for future releases

Before distributing any software release intended for reuse, prepare and review human-readable, artifact-specific notes describing the major changes, upgrade impact and required migration or compatibility steps. Use a unique version identifier for each release of that artifact; record the exact source commit and its verified tag where available. The notes must not be a raw Git log. Link the notes from the release or package documentation.

For every release, reconcile publicly known run-time vulnerabilities in the project results fixed by that release. Identify each already-assigned CVE, GHSA or equivalent identifier; keep dependency advisories separate. For an initial release or one with no publicly known vulnerabilities fixed, document that conclusion only after checking applicable advisory records and maintainer evidence. A missing public advisory or an empty search alone does not prove there are none. Do not publish if the release's security disposition or required review remains unresolved.

For the two initial SDK releases above, a public GitHub advisory query on 2026-12-23 returned no repository advisories. This is limited public evidence, not confirmation that every reporting or disclosure channel was checked; the vulnerability disposition remains subject to maintainer review.

## Rollback
Prefer a known-good revision and reversible configuration changes. After rollback, verify the live service and record the observed state. Avoid destructive database rollback unless its data-loss implications have been reviewed and approved.

## Documentation changes
Keep documentation aligned with observed reality. Label aspirational architecture as target state, date time-sensitive status notes, and remove stale claims when evidence changes.
