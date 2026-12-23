# Automated contributor acknowledgments

GLORIFIER recognizes useful engineering, review, security and infrastructure work by automated GitHub identities. This is a public attribution register, not a collaborator list, access grant, active-service inventory, or endorsement by a vendor.

## GitHub commit contributors

Snapshot: 2026-12-23 UTC. The [repository Contributors API](https://api.github.com/repos/GLORIFIER7/GLORIFIER/contributors?per_page=100) returned these five Bot identities. Counts are GitHub-reported and can change; neither counts nor attribution constitute independent human adoption.

| GitHub login | Actor ID | Reported contributions | Public evidence |
| --- | ---: | ---: | --- |
| dependabot[bot] | 49699333 | 162 | [Merged dependency PR #1484](https://github.com/GLORIFIER7/GLORIFIER/pull/1484) |
| glorifier-digital-me[bot] | 359913464 | 70 | [Merged engineering PR #1452](https://github.com/GLORIFIER7/GLORIFIER/pull/1452) |
| github-actions[bot] | 41898282 | 24 | [Merged automation PR #839](https://github.com/GLORIFIER7/GLORIFIER/pull/839) |
| devin-ai-integration[bot] | 158243242 | 1 | [Native contributor data](https://api.github.com/repos/GLORIFIER7/GLORIFIER/contributors?per_page=100); [review finding](https://github.com/GLORIFIER7/GLORIFIER/pull/1383#discussion_r4866922633) |
| fly-io[bot] | 52462049 | 1 | [Native contributor data](https://api.github.com/repos/GLORIFIER7/GLORIFIER/contributors?per_page=100) |

## Review, security and infrastructure participants

Observation date: 2026-12-23 UTC, for the inspection and every row below. The following additional identities appeared in GitHub PR discussions or review records during that bounded inspection of 30 recent and historical PRs. Evidence links identify the observed participant. Evidence dates are when GitHub recorded each linked item as posted; some services later edit the same comment. An automated comment may be a finding, completed review, status report, or unavailability notice; these are not interchangeable. Devin also provided review feedback and is credited once above.

| GitHub login | Actor ID | Observed activity | Evidence date (UTC) | Public evidence |
| --- | ---: | --- | --- | --- |
| amazon-q-developer[bot] | 208079219 | Automated review | 2026-12-23 | [Review #1522](https://github.com/GLORIFIER7/GLORIFIER/pull/1522#pullrequestreview-6484772794) |
| chatgpt-codex-connector[bot] | 199175422 | Review summary | 2026-12-23 | [Review summary #1522](https://github.com/GLORIFIER7/GLORIFIER/pull/1522#issuecomment-8003919793) |
| cloudflare-workers-and-pages[bot] | 73139402 | Historical preview-deployment status report | 2026-12-06 | [Status #1336](https://github.com/GLORIFIER7/GLORIFIER/pull/1336#issuecomment-7454389197) |
| codeant-ai[bot] | 151821869 | Review completion report | 2026-12-23 | [Review status #1522](https://github.com/GLORIFIER7/GLORIFIER/pull/1522#issuecomment-8003917703) |
| coderabbitai[bot] | 136622811 | Review-service status; review skipped on sampled PR | 2026-12-23 | [Status #1522](https://github.com/GLORIFIER7/GLORIFIER/pull/1522#issuecomment-8003868574) |
| cubic-dev-ai[bot] | 191113872 | Automated defect finding | 2026-12-23 | [Recovery finding #1522](https://github.com/GLORIFIER7/GLORIFIER/pull/1522#discussion_r5036869389) |
| gitar-bot[bot] | 159877585 | Review-service status; usage-limit notice, no review result shown | 2026-12-23 | [Status #1522](https://github.com/GLORIFIER7/GLORIFIER/pull/1522#issuecomment-8003884867) |
| github-advanced-security[bot] | 62310815 | Security-analysis annotation | 2026-12-23 | [Annotation #1518](https://github.com/GLORIFIER7/GLORIFIER/pull/1518#discussion_r5030916748) |
| qodo-code-review[bot] | 151058649 | Historical reliability finding; trial ended on sampled recent PR | 2026-12-10 (finding); 2026-12-23 (status) | [Finding #1383](https://github.com/GLORIFIER7/GLORIFIER/pull/1383#discussion_r4865545297); [status #1522](https://github.com/GLORIFIER7/GLORIFIER/pull/1522#issuecomment-8003917425) |
| sonarqubecloud[bot] | 39514782 | Quality-gate report | 2026-12-23 | [Report #1522](https://github.com/GLORIFIER7/GLORIFIER/pull/1522#issuecomment-8004425025) |

## Maintenance and authority

- Add newly evidenced participants through a normal, signed pull request. Deduplicate by numeric GitHub actor ID, preserve prior evidence, record the observation date, and distinguish actual code authorship from review or infrastructure activity. Do not invent co-authors, empty commits or identities to obtain GitHub attribution.
- A historical observation does not prove current installation, permissions, free quota, sponsorship, successful execution, or approval of a particular revision. Record reviewed, skipped, unavailable and unverified outcomes accurately. The list is incremental; absence does not establish lack of contribution.
- Existing [GEAS repository contributor policy](operations/REPOSITORY-AI-CONTRIBUTOR-FREE-TIER.md) governs provider eligibility; the [AI review policy](../services/neural/docs/AI_REVIEW_POLICY.md) explains the advisory boundary. Recognition does not grant credentials, repository write access, provider execution, signing, merging, or deployment. Existing authorized signing, exact-head independent review, required CI, protected branches and the zero-additional-expenditure constraint remain mandatory.
- GitHub's [native contributors graph](https://github.com/GLORIFIER7/GLORIFIER/graphs/contributors) is separate from this register. Do not count bots as independent human contributors or use review activity as a substitute for third-party adoption metrics.
