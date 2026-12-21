# Repository image audit, 2026-12-04

Baseline: GitHub-verified main [9c813140](https://github.com/GLORIFIER7/GLORIFIER/commit/9c8131407e7dcac5bd7266f29604d6346c5cff1a).
The tree had 100 PNG/JPG/JPEG paths (84 unique Git blobs), totaling 88,403,439 checkout bytes. Seventeen paths exceeded 1 MiB; size alone did not justify removal.

> **Update, 2026-12-21:** all ten JPEGs that were at the repository root now live in `assets/artwork/` with identical Git blobs, as recorded in [`nft/image-relocations.json`](../../nft/image-relocations.json). Five of them are retained root paths in the table below; the other five were never aliased. For `1793200485140.jpg`, `1793204727690.jpg`, `1793205007923.jpg` and `GLORIFIER.jpg`, the new path is the same `assets/artwork/` path this audit retired as a duplicate alias: the single remaining copy now lives there, so there is still exactly one copy of each. `1793208362452.jpg` moved to `assets/artwork/1793208362452.jpg`. The table below is unchanged as the 2026-12-04 record.

## Cleanup

Only the 14 JPEG aliases below are removed. Each is byte-identical to its retained canonical file. The only path-specific reference to each removed alias was in the [dated NFT inventory](../../nft/image-inventory-2026-11-03.json), whose original paths and counts describe [the recorded source revision](https://github.com/GLORIFIER7/GLORIFIER/tree/cac4d64ac8c367eabf50a1c3717a1b823af45a45). The audit searched tracked frontend code, documentation, workflows, tests, manifests and deployment configs for path and basename variants, and inspected asset routing and bulk packaging. Bulk source mirroring is not a path-specific runtime dependency. The audit cannot establish that no external URL has ever pointed to one of these aliases.

| Retired alias | Retained canonical path | Checkout bytes |
| --- | --- | ---: |
| `assets/artwork/1793200485140.jpg` | `1793200485140.jpg` | 912086 |
| `assets/artwork/1793204727690.jpg` | `1793204727690.jpg` | 904973 |
| `assets/artwork/1793205007923.jpg` | `1793205007923.jpg` | 909948 |
| `1793208607629.jpg` | `1793208362452.jpg` | 1086318 |
| `assets/artwork/1793119873890.jpg` | `assets/1793119873890.jpg` | 741033 |
| `assets/artwork/1793120164829.jpg` | `assets/1793120164829.jpg` | 775293 |
| `assets/artwork/1793156412979.jpg` | `assets/1793156412979.jpg` | 798983 |
| `assets/artwork/1793156561269.jpg` | `assets/1793156561269.jpg` | 828172 |
| `assets/artwork/1793160173944.jpg` | `assets/1793160173944.jpg` | 871990 |
| `assets/artwork/1793160366893.jpg` | `assets/1793160366893.jpg` | 894244 |
| `assets/artwork/1793160583671.jpg` | `assets/1793160583671.jpg` | 899292 |
| `assets/artwork/Gemini_Generated_Image_4b5ba94b5ba94b5b.jpeg` | `assets/Gemini_Generated_Image_4b5ba94b5ba94b5b.jpeg` | 1333219 |
| `assets/artwork/GLORIFIER.jpeg` | `assets/GLORIFIER.jpeg` | 1293972 |
| `assets/artwork/GLORIFIER.jpg` | `GLORIFIER.jpg` | 786197 |

The differently named root pair was independently checked during review: both
`1793208607629.jpg` and `1793208362452.jpg` resolve to Git blob
`247e7ae4a15b0a5f1826a6f1a4ad1d610062e143` at the signed baseline above.
The review tree retains that exact blob at `1793208362452.jpg`; no unique image is removed.

The resulting checkout has 86 image paths and 75,367,719 image bytes, saving 13,035,720 bytes (12.43 MiB). All 84 distinct image blobs remain. This does not shrink Git history or imply a smaller frontend bundle.

## What stays

- Both official PNGs stay byte-for-byte: `GLORIFIER SERVICES.png` is the provenance source and `public/glorifier-services-official-logo-001.png` serves the frontend, PWA manifest and project page. Both are 55,886 bytes, SHA-256 `6d76341a1a892d05d7c4162176e69e3741f0eda1ae4765fd8ceb8b345e85b790`, matching the recorded ERC-721 image CID digest.
- All unique cataloged artwork stays, including large and generated originals. Lack of a runtime import does not make provenance records obsolete. The historical CID-named PNG alias and both documented master-emblem paths also stay.
- `public/glorifier-logo.jpg` stays for the Solana identity/metadata and brand-governance evidence. No interoperability fixture, protocol resource or evidence file is removed.

The existing brand preflight checks the logo bytes, frontend consumers and manifest. New checks cover local master-emblem image links and presence/size of the canonical NFT inventory files. Git ignores known local screenshot and test outputs, not image formats or evidence directories. Save disposable captures under `.local-artifacts/` rather than an asset directory.
