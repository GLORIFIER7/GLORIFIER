# GLORIFIER public knowledge vocabulary (review candidate)

Proposed namespace: `https://glorifier.pages.dev/knowledge/vocab#`. It is not
yet published or resolvable. The catalog is the JSON-LD source; JSONL is a
line-oriented derivative with the same records and context. Each stable work ID
has a revision-specific `workExample`; the latter is a link, not replicated text.

| Term | Meaning |
| --- | --- |
| `sourceGitBlob` | Git object ID for the exact repository file bytes. |
| `sourceSha256` | Lowercase SHA-256 digest of the exact source file bytes, not of HTML rendered by a host. |
| `sourceRevisionDate` | Git committer timestamp of the pinned repository snapshot, not the work's original publication date. |
| `verificationStatus` | `PUBLIC_SOURCE_PINNED` identifies independently checkable public source bytes, not runtime acceptance. |
| `originalPublicationStatus` | `NOT_ESTABLISHED` when publication date has not been verified. Do not fabricate `datePublished`. |
| `evidenceScope` | Plain-language limit on what can be inferred from the catalog evidence. |

Attribution is to the repository project contributors unless finer authorship has
been verified. The license link points to the repository Apache-2.0 license; it
does not relicense third-party components, assets or trademarks. Original
publication dates and rights for media/commercial records must be confirmed
before those collections are indexed. Do not feed private snapshots to this
catalog. A public resolver and deployment require separate review.
