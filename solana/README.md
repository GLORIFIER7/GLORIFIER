# GLORIFIER on Solana

This directory defines the official Solana launch path for GLORIFIER (GLR).

## Canonical design

- Network for first deployment: Solana Devnet
- Production network: Solana Mainnet-Beta only after explicit human approval
- Name: GLORIFIER
- Symbol: GLR
- Decimals: 9
- Fixed supply: 1,000,000,000 GLR
- Transfer fee: 0%
- Permanent delegate: none
- Freeze authority: revoked after initialization
- Mint authority: revoked after the full supply is minted
- Upgradeable token logic: none
- Automatic trading: none
- Automatic financial transfers: none

The mint address is the authoritative identifier. The existing Solana mint
`FrJhrVGjNRiB1eZpg5PTqLp9VSQS5rpwMp7jxNtEmV9G` is not treated as an
official GLORIFIER mint unless independently proven.

## Why the mint authority is revoked

Solana's token model allows a mint authority to create additional supply.
After the complete 1,000,000,000 GLR supply is minted, this implementation
revokes mint authority. The freeze authority is also revoked so the token
does not retain an administrative freeze switch.

Solana documents mint creation, minting, and authority management in its SPL
Token documentation.

## Deployment automation

The repository includes `.github/workflows/glorifier-solana-devnet.yml` for a controlled Devnet deployment and `.github/workflows/glorifier-solana-devnet-reconcile.yml` for read-only verification of an existing mint. The deployment workflow is manual (`workflow_dispatch`), requires the exact authorization string, requires a dedicated deployment keypair supplied by the repository owner as a GitHub Actions secret, automatically attempts official Devnet faucet recovery when the deployment wallet is below its minimum fee buffer, and has a replay lock that refuses a new mint after a prior successful deployment or unexpired deployment evidence is found. After a successful deployment, the read-only reconciliation workflow independently verifies the on-chain state and deployment provenance, then creates a dedicated canonical-identity branch and pull request containing the mint and transaction evidence; the canonical registry becomes published only after that pull request is merged. The private key must never be committed or pasted into ChatGPT. The workflows refuse non-Devnet RPC endpoints and upload evidence artifacts.

## Devnet publication and recovery

The publisher compares all receipts with freshly fetched main. A change in the run number or
verification time alone needs no PR. If main moved and the facts differ, start a fresh verification.
An open proposal with the same evidence stays pending. A conflicting proposal requires review.

When a squash merge leaves the publication branch outside main's history, the publisher requires
a merged PR from this repository with the exact branch tip and base `main`. It leaves that branch
intact and proposes a successor named after the verification run already recorded on main.
Missing or conflicting evidence stops publication. Never force-push or delete the old branch to retry.

The existing workflow token must be able to create a GitHub-verified commit. The publisher checks
the signature, parent and tree before moving a branch, then checks its remote tip before requesting
draft review. If a write is inconclusive, inspect the ref and open PRs before another run.
The offline regression suite runs with `bash solana/publish-verified-devnet-identity.test.sh`
against temporary Git repositories and simulated GitHub responses.

## Safest deployment sequence

1. Create a dedicated wallet you control.
2. Deploy to Devnet first.
3. Create the mint.
4. Create the associated token account for the initial holder.
5. Mint exactly 1,000,000,000 GLR.
6. Verify name/symbol/decimals/supply and holder balance.
7. Revoke mint and freeze authorities.
8. Record the mint address and every transaction signature.
9. Run the read-only reconciliation workflow after deployment; it creates the canonical-identity pull request only after independent verification and provenance checks pass.
10. Use `glorifier-solana-devnet-reconcile.yml` for later read-only verification; it never creates or changes the mint.
11. Only then consider a separate Mainnet-Beta deployment.

Do not paste a seed phrase or private key into GLORIFIER, GitHub, ChatGPT,
or a web form.

## Binance Wallet

A Binance Web3 Wallet can be used as the signing wallet when the selected
Solana DApp connection supports it. The wallet signs transactions; GLORIFIER
does not need custody of the wallet's private key.

## Verification boundary

- Source/configuration: PUBLISHED when merged.
- Deployment automation: CONFIGURED with a replay lock; execution still requires the owner's authorized wallet secret and a successful workflow run.
- Devnet deployment: NOT VERIFIED until a successful deployment workflow run records a real mint address and transaction evidence.
- Canonical registry publication: PENDING until the successful reconciliation workflow's canonical-identity pull request is merged.
- Devnet on-chain reconciliation: VERIFIED_ON_CHAIN only proves the supplied mint currently matches the expected GLORIFIER Token-2022 properties; it does not prove that this repository created that mint.
- Devnet reconciliation: READ-ONLY; it cannot create a new mint or mutate an existing mint.
- Mainnet deployment: NOT VERIFIED until a real mainnet mint and transaction
  evidence are recorded after a separate explicit human approval.
