# Digital Me — GLORIFIER signed operator

GitHub App 5876036 is installed on selected repositories. The scheduled operator
audit is read-only and does not receive the App key.

For the signer cutover, the repository owner stores the replacement App PEM as
`DIGITAL_ME_PUBLISH_APP_PRIVATE_KEY` in the protected `digital-me-publish`
GitHub Actions environment, never as a repository-wide or organization-wide
secret. Keep the existing credential in place until the replacement probe
verifies the App, the exact signed main commit, and revocation of the scoped
read-only installation token. The probe is a first-attempt, owner-confirmed
workflow dispatch on main. It creates no commit or pull request and does not
dispatch a mission.

See [#471](https://github.com/GLORIFIER7/GLORIFIER/issues/471) and
[#1034](https://github.com/GLORIFIER7/GLORIFIER/issues/1034) for acceptance and
governance evidence.

The [Internet knowledge and hybrid computing architecture](../docs/architecture/internet-quantum-assimilation.md) describes the bounded offline knowledge-candidate and quantum-circuit simulator primitives. They do not authorize crawling, memory writes, external hardware, or provider usage.

The [world-knowledge source catalog](../docs/architecture/world-knowledge-sources.json) expands this foundation to cross-organization public knowledge references. `src/world-knowledge.mjs` binds already acquired, permitted observations to a registered source and prepares bounded, deduplicated batches of unverified memory candidates. It is not a live discovery or ingestion service.

See [offline REA report review](../docs/architecture/rea-reverse-intelligence-adoption.md#offline-review-of-saved-javascript-reports) for the disabled discovery check, owner-supplied manifest, and static JavaScript evidence projection. This adapter never launches REA or creates missions.
