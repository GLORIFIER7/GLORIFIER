# Devnet reconciliation run 52095300729

Evidence behind the Devnet record of December 27, 2026: the contents of the artifact that
[run 52095300729](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/52095300729) uploaded, and how they
compare with the committed files.

## Where these files come from

The zip was **rebuilt, not downloaded**: the storage host was not reachable where this was prepared. Its nine files are:

- the four `.txt` files, printed in full in the run's log;
- `reconciliation-evidence.json`, `reconciliation-metadata.json` and `verified-publication.json`, as the run's scripts
  write them for the SHA-256 of `solana/token.json` and this run's number;
- `deployment-provenance.json` and `reconciliation-tx-history.json`, unchanged from `main`.

They were zipped in the order and with the settings of the upload step. A zip also stores each file's time in
two-second steps, so the four steps from 10:34:58 to 10:35:04 UTC were tried for each file. One combination matches:

| | Rebuilt zip | GitHub's record of artifact 17970682096 |
| --- | --- | --- |
| Size | 6236 bytes | 6236 bytes |
| SHA-256 | `12e2db5033aa2ad53102510619b5d13cdb49ee0e73c842a975544554cdf9e723` | `12e2db5033aa2ad53102510619b5d13cdb49ee0e73c842a975544554cdf9e723` |

The same SHA-256 means the same bytes, so the zip here is what the run uploaded. The nine files next to it are its
unpacked contents.

## Check it

From the repository root, at the commit that adds this folder:

```bash
cd solana/evidence/devnet-52095300729
sha256sum glorifier-solana-devnet-reconciliation-evidence.zip
gh api repos/GLORIFIER7/GLORIFIER/actions/artifacts/17970682096 --jq .digest
for f in $(unzip -Z1 glorifier-solana-devnet-reconciliation-evidence.zip); do
  unzip -p glorifier-solana-devnet-reconciliation-evidence.zip "$f" | cmp - "$f" && echo "ok $f"
done
for f in reconciliation-evidence reconciliation-metadata verified-publication; do
  cmp "$f.json" "../../$f.json" && echo "ok $f.json is the committed record"
done
sha256sum ../../token.json
```

The run's page offers the original until March 27, 2027. Its download must have the same SHA-256.

## What it shows

- **Record files:** `reconciliation-evidence.json`, `reconciliation-metadata.json` and `verified-publication.json`
  in `solana/` are identical to the artifact's.
- **Metadata hash:** the run observed `d1177d9274d508f5e3581594e1287645dc8c27807dbabb8c4ff1da6702156cc4`, which is
  the SHA-256 of `solana/token.json` on `main` at `e9bf93b`.
- **Token state:** `reconciliation-account.txt` holds the raw account that the run read from Devnet. Decoded, it is
  mint `8W7eSf3hPyRMFJGKbCvwb9QMq6uok6rxSnRZqofeqnyd` with 9 decimals, a supply of 1,000,000,000 GLR, and no mint,
  freeze, metadata or metadata-pointer authority.
- **Why the run is marked failed:** the step "Independent Token-2022 reconciliation" succeeded. The next step,
  "Publish verified identity through PR", stopped with "Refusing to overwrite the existing publication branch",
  because `automation/glorifier-solana-devnet-verified` is left over from merged pull request 839.

## What it does not show

- **`canonical-devnet-identity.json` is not in the artifact.** The publish step writes it from
  `reconciliation-evidence.json`, the run's number and the clock. Repeating that edit on the artifact's evidence gives
  the committed file. Only `verified_at`, `2026-12-27T10:35:02Z`, comes from the clock.
- **Commit and tree are not in the artifact either.** The log prints only the first seven characters of the run's
  commit, `627a2b5`, and never its tree. Rebuilding that commit from the four record files gives
  `627a2b516cf5ff25b20a612bc78f02621fc73105` with tree `464b60ad8fb00a3aea4b0f369a240ab29f4af84d`. Of 48 nearby
  combinations of `verified_at` and commit time, only this one matches the seven characters.
- **Later state.** The run describes the mint at 10:35 UTC on December 27, 2026, and nothing after that. A second
  read-only run, [52101013976](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/52101013976), read the same mint at
  11:26 UTC. Its log prints the same raw account, supply, authorities and metadata address. Its publish step stopped at
  the same leftover branch, so it is marked failed too, and it published nothing.
- **This is the author's own comparison.** It does not replace the reviewer's.
