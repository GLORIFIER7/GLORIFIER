# GLORIFIER (GLR) Approved Logo Artwork Reference

> **Current artwork update (2026-12-27):** The Founder selected the existing Ethereum ERC-721 Official Logo #001 for all recorded GLR fungible tokens. See the [current artwork-integrity record](../architecture/token-branding-bridge.md#artwork-integrity-gate). The older references and verification gaps below are retained as historical preparation evidence; they are not the current artwork selection. Third-party publication remains unverified.

**Status: PARTIALLY VERIFIED — owner-designated artwork reference confirmed; file integrity and third-party publication remain unverified.**

## Owner confirmation

On 2026-10-26, the project owner explicitly confirmed that both existing links below are the intended GLORIFIER logo artwork references and that they are correct. Preserve this artwork; do not replace it with generated or unrelated artwork.

- **Primary content identifier:** `ipfs://QmVHCtutYvhWxAsqjTCzB5ySjqA1yenAyhDAWxE2Wa91Sv`
- **Primary gateway:** https://ipfs.io/ipfs/QmVHCtutYvhWxAsqjTCzB5ySjqA1yenAyhDAWxE2Wa91Sv
- **Alternative gateway:** https://bafybeidhd7qobc7ralefgnkvuom4vs5etkvo3wq4grtaxigfw2ztqfsvb4.ipfs.inbrowser.link/

The alternative gateway is recorded as an owner-approved access link. It has not been independently proven here to resolve to byte-identical content as the primary CID.

## Asset separation

- GLORIFIER ERC-20 (GLR), Ethereum Mainnet: `0x9db6f9afe2f4ada50060d32d7c7c0bebbccf89eb`
- Candidate ERC-721 artwork contract: `0xd62eb4963423f6e224af0bcccabf75f566fb9ad7`

The NFT contract and ERC-20 contract are distinct assets. Selecting NFT artwork as the intended logo does not automatically set the ERC-20 logo in Etherscan, wallets, token lists, or market-data services.

## Verification ledger

| Check | Status |
|---|---|
| Owner confirms primary and alternative links are intended | VERIFIED — owner confirmation, 2026-10-26 |
| Primary CID recorded consistently | RECORDED |
| Both gateways return identical bytes | NOT VERIFIED |
| Canonical SHA-256 reconciled against historical records | BLOCKED — prior records contain conflicting hashes |
| MIME type, dimensions, transparency, and file size independently measured | NOT VERIFIED |
| Provider-specific derivatives validated | NOT VERIFIED |
| Etherscan logo submission and publication | NOT VERIFIED |
| Other wallet/listing providers publish the logo | NOT VERIFIED |

## Next steps

1. Retrieve the primary CID bytes without changing the source artwork.
2. Compute SHA-256 and record MIME type, dimensions, and byte size; compare against the historical hashes in `erc20-logo-publication.md` and `erc20-logo-verification-evidence.md`.
3. If the primary content is confirmed, create only provider-specific derivatives from those bytes and record their own hashes.
4. Submit Etherscan token information only through its official flow after the account owner completes the required ownership verification. Etherscan's published guidance specifies SVG 32×32 or PNG 64×64, and the ordinary token-info update is free.
5. Check each provider's result independently. Do not claim universal publication from a single submission.

## Safety boundary

This document records the owner's intended artwork and a verification plan. It does not perform a signature, transaction, mint, transfer, paid submission, secret access, deployment, or registry submission. No third-party publication or full verification is claimed.
