# Issue #471: targeted glob dependency repair

Base: GLORIFIER7/GLORIFIER main `36c65fda7f6c4b225224a753676cabfe35f335f1`.
Original Git blobs: package.json `707bb11f8626d247d9f0dfd206e7bdca7c6e29a8`; package-lock.json `3851e0044eeaf4b3d9bac38ac2b8724bf150006d`.
PR #1172 exact head: `15aac7d9db55b6fd06304ca0ad44ad3ecec5b5ba`.
Advisory: https://github.com/advisories/GHSA-qxr8-q827-836c
CI evidence: https://github.com/GLORIFIER7/GLORIFIER/actions/runs/46570511006/job/142380196730 and https://github.com/GLORIFIER7/GLORIFIER/actions/runs/46570510972/job/142380196385

This review-only patch updates the rimraf glob override and three locked packages. Registry metadata used: https://registry.npmjs.org/glob/14.0.6 ; https://registry.npmjs.org/minimatch/11.0.5 ; https://registry.npmjs.org/@isaacs%2fnonrecursive-glob-match/1.1.0 . No tarballs were downloaded; lockfile integrity values are from registry metadata and require npm ci verification.

## Apply in an isolated authorized checkout

Do not apply directly on protected main, and do not overwrite unrelated changes. Copy this bundle outside the source checkout. Start from fresh signed main and use an isolated review branch. On the exact base, confirm both blob IDs with `git hash-object package.json package-lock.json`. If the base differs, revalidate current package metadata and affected dependency paths first.

1. `git apply --check /path/to/glob-security.patch`
2. `git apply /path/to/glob-security.patch`
3. `node /path/to/verify-glob-lock.mjs` (run from repository root)
4. Under Node >=24.12.0, `npm ci --ignore-scripts --no-fund --no-audit`
5. `npm ls glob minimatch @isaacs/nonrecursive-glob-match --all`
6. `npm audit --audit-level=low`
7. `npm run test:package-manifest-integrity`, `npm run lint`, `npm run build`, and required repository CI.
8. Use existing owner-authorized signed publication and independent review. Keep #1172 draft until its exact-head checks pass. Do not merge or deploy automatically.

The package update does not resolve the separate SonarCloud D security rating. DeepSource module parser findings are not yet proven source errors. No CI, live protocol conformance, runtime deployment, or autonomous repair success is claimed by this bundle. Do not close #471.
