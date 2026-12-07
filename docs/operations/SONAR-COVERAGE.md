# Sonar coverage evidence (#616)

The existing required CI job runs the Sonar evidence collector suite once and emits LCOV from that same run. The initial scope is deliberately one file, `scripts/sonar-exact-evidence.mjs`. The coverage shown in CI is **not repository-wide or new-code coverage**. Do not change Sonar analysis scope, exclusions, or quality-gate thresholds to match this pilot.

PR checks exercise the instrumented suite and verify a nonempty report; only a push to protected `main` publishes the short-lived `sonar-collector-coverage-<sha>` artifact. It contains just the LCOV counters, their SHA-256 and the checked-out commit SHA. Verify the commit's signature, the exact successful workflow run, artifact provenance, `revision.txt`, and `sha256sum -c lcov.info.sha256` before using the report. Do not use a PR artifact, a report from another commit, or a generated fixture for a live import.

## Separately authorized cutover

This change does not configure Sonar or start a scanner. SonarQube Cloud Automatic Analysis does not import JS/TS test coverage. See [Sonar's coverage documentation](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/test-coverage/javascript-typescript-test-coverage).

1. Verify the existing project and current analysis method, its Free entitlement, project binding, and existing gates. Keep Automatic Analysis running until the replacement workflow, pinned scanner and project-scoped expiring analysis credential have been independently reviewed and are ready. Do not broaden permissions or add a second scanner.
2. When explicitly authorized, coordinate one cutover on the same Sonar project: disable Automatic Analysis before running CI-based analysis. The scanner and LCOV input must use the same verified checkout, with `sonar.javascript.lcov.reportPaths` referencing the checked report. Keep the scan credential in a narrowly scoped protected environment and out of PR builds.
3. Verify intact reporting and PR decoration, and match the Sonar analysis ID and reported coverage to the exact signed commit. Validate that the scanner actually imported the report. If the first import fails, stop the replacement scan and restore the original mode under the agreed rollback. Do not treat a passing gate, absent measure, or skipped coverage condition as coverage verification.
4. Expand the tested scope and establish a representative baseline before proposing any new coverage threshold. Do not change the current gate during the cutover.

### Manual import pilot

The manual canary does not run on a push or a PR. It reuses the successful
GLORIFIER CI push run for the authorized signed `main` revision, without
rerunning the test suite. Before any live use:

- Confirm the project binding and compare the current analysis scope, gate,
  new-code definition, and PR decoration with the proposed CI replacement.
  A main-only pilot does not replace PR analysis.
- SonarQube Cloud Free does not offer Scoped Organization Tokens. If permitted,
  use a short-lived PAT from an independently approved non-admin identity whose
  only relevant permission is Execute Analysis on this project. Do not use an
  owner PAT as a substitute. Stop if this access boundary cannot be verified.
- Protect the `sonar-coverage-canary` GitHub environment for `main` with eligible
  independent approval and no self-review or bypass. Store
  `SONAR_COVERAGE_CANARY_TOKEN` only in that environment after authorization.
  Set `SONAR_COVERAGE_CANARY_APPROVED_SHA` as a **repository-level GitHub Actions
  variable** for the exact approved revision only. Do not create it in the
  environment: the job checks this SHA before environment approval.
- In an authorized window, disable Automatic Analysis and dispatch once from
  `main` with that revision and its successful CI push run ID. A submitted
  scanner task is not proof: verify the Sonar background task succeeded,
  the latest analysis ID belongs to the exact checkout, and the exact
  `scripts/sonar-exact-evidence.mjs` component has nonzero line coverage.
  Compare its covered and total line counts against the LCOV and investigate
  mismatches. Also check quality-gate and analysis-scope parity.
- Restore Automatic Analysis after the time-boxed pilot, even if the import
  succeeds. Clear the SHA authorization, revoke the temporary token, and
  remove the environment secret. Verify the original analysis mode and PR
  decoration before proposing a durable transition.
