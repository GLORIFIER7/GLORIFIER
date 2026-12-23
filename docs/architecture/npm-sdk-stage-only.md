# Stage-only npm Trusted Publishing for the Neural SDK

This route is only for `@glorifier7/neural-sdk`. The root application and PyPI
distribution are out of scope. The existing `publish-package.yml` validates
the installed SDK archive and does not publish anything.

## Current package state

The standalone SDK has a published
[npm version 0.1.0](https://www.npmjs.com/package/@glorifier7/neural-sdk/v/0.1.0),
available since December 7, 2026. Install that version with
`npm install @glorifier7/neural-sdk@0.1.0`. The initial package bootstrap is
complete; do not recreate the `0.0.0-stage` placeholder or republish 0.1.0.

The instructions below apply only to separately authorized future SDK versions.
They do not establish that the trusted publisher or protected environment is
configured, that any new staging or release is approved, or that the live
Neural service is ready.

## Configure GitHub staging for future versions

Before requesting authorization, verify the proposed version is not already
published and reconcile any existing staged entry. Leave staging disabled if
any gate cannot be verified. Do not add an npm token to GitHub.

1. Through repository governance, configure the `npm-sdk-staging` GitHub
   environment for protected `main`, with an eligible independent required
   reviewer, self-review prevented and no bypass. Verify these settings before
   configuring npm. Leave `NPM_SDK_STAGE_APPROVED_SHA` unset by default. Set it
   only under repository Settings → Secrets and variables → Actions → Variables.
   An environment-scoped variable is too late for the job-level gate.
2. On the npm package, verify the repository and configure its GitHub trusted
   publisher for owner `GLORIFIER7`, repository `GLORIFIER`, workflow
   `stage-neural-sdk.yml`, and environment `npm-sdk-staging`. Permit staging
   only, not direct publishing or dist-tag management. Do this only when ready
   to complete npm's two-day validation window.
3. Verify the signed commit, SDK tests and exact archive with Node 24.22.3
   and npm 11.19.1. Pack `sdk/javascript` offline with scripts disabled, inspect
   its five files, and record the tarball's SHA-512, SDK version, and commit.
4. After exact authorization, set the repository Actions variable
   `NPM_SDK_STAGE_APPROVED_SHA` to that full commit,
   then dispatch that commit on protected `main` from the owner account with
   the exact version and SHA-512. The independent environment approval is still
   required. Before packing, the workflow requires GitHub to verify the exact
   commit signature. It cannot publish directly or approve a staged version.
   Remove the variable when that exact run reaches a terminal state or is canceled.
5. Verify the stage ID and artifact on npm. If a submission result is ambiguous,
   check existing staged entries before attempting another dispatch. Registry
   approval is a separate maintainer 2FA step; verify the published version,
   archive integrity and provenance if and when that release is approved.

See [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) and
[npm staged publishing](https://docs.npmjs.com/staged-publishing/).
