# Sonar coverage evidence (#616)

The existing required CI job runs the Sonar evidence collector suite once and emits LCOV from that same run. The initial scope is deliberately one file, `scripts/sonar-exact-evidence.mjs`. The coverage shown in CI is **not repository-wide or new-code coverage**. Do not change Sonar analysis scope, exclusions, or quality-gate thresholds to match this pilot.

PR checks exercise the instrumented suite and verify a nonempty report; only a push to protected `main` publishes the short-lived `sonar-collector-coverage-<sha>` artifact. It contains just the LCOV counters, their SHA-256 and the checked-out commit SHA. Verify the commit's signature, the exact successful workflow run, artifact provenance, `revision.txt`, and `sha256sum -c lcov.info.sha256` before using the report. Do not use a PR artifact, a report from another commit, or a generated fixture for a live import.

## Separately authorized cutover

This change does not configure Sonar or start a scanner. SonarQube Cloud Automatic Analysis does not import JS/TS test coverage. See [Sonar's coverage documentation](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/test-coverage/javascript-typescript-test-coverage).

1. Verify the existing project and current analysis method, its Free entitlement, project binding, and existing gates. Keep Automatic Analysis running until the replacement workflow, pinned scanner and project-scoped expiring analysis credential have been independently reviewed and are ready. Do not broaden permissions or add a second scanner.
2. When explicitly authorized, coordinate one cutover on the same Sonar project: disable Automatic Analysis before running CI-based analysis. The scanner and LCOV input must use the same verified checkout, with `sonar.javascript.lcov.reportPaths` referencing the checked report. Keep the scan credential in a narrowly scoped protected environment and out of PR builds.
3. Verify intact reporting and PR decoration, and match the Sonar analysis ID and reported coverage to the exact signed commit. Validate that the scanner actually imported the report. If the first import fails, stop the replacement scan and restore the original mode under the agreed rollback. Do not treat a passing gate, absent measure, or skipped coverage condition as coverage verification.
4. Expand the tested scope and establish a representative baseline before proposing any new coverage threshold. Do not change the current gate during the cutover.
