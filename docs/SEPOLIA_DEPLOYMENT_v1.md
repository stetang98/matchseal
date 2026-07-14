# MatchSeal Sepolia Deployment v1

Status: complete and independently rechecked from two public RPC hosts.

## Network And Contracts

| Field | Value |
| --- | --- |
| Chain | Sepolia, chain ID `11155111` |
| Genesis hash | `0x25a5cc106eea7138acab33231d7160d69cb777ee0c2c553fcddf5138993e6dd9` |
| Demo token | [`0x532BCCFA503AF5B5b13Beb658DFb625039Aa1373`](https://sepolia.etherscan.io/address/0x532BCCFA503AF5B5b13Beb658DFb625039Aa1373) |
| MatchVault | [`0x9E245e289142876a73dCD2b8be21607965e0f95e`](https://sepolia.etherscan.io/address/0x9E245e289142876a73dCD2b8be21607965e0f95e) |
| Vault runtime-code SHA-256 | `0xefda32520daf80bc0e86eef647a9dc66645f9c40c379cdf3533c7d1c5f166118` |
| Completed | `2026-07-13T12:20:00.423Z` |
| Finalized anchor | block `11263717`, `0xfc4036bcfb1155cb17d767662cae1366b5d46d94baadc5c6f7314529426f6b43` |
| Primary RPC host | `ethereum-sepolia-rpc.publicnode.com` |
| Verification RPC host | `sepolia.drpc.org` |

## Golden-Flow Transactions

| Step | Transaction |
| --- | --- |
| Referee gas | [`0x64d5c2ff98266daa0424a5ccd44fc59bbb40fa9f1d85a126891fe2f6f2684e55`](https://sepolia.etherscan.io/tx/0x64d5c2ff98266daa0424a5ccd44fc59bbb40fa9f1d85a126891fe2f6f2684e55) |
| Demo token deployment | [`0xb53b4463572029dee367322ade1371fcb1b5034d85c431c424405815905d5b6a`](https://sepolia.etherscan.io/tx/0xb53b4463572029dee367322ade1371fcb1b5034d85c431c424405815905d5b6a) |
| MatchVault deployment | [`0xcebac6e77465bb5eba83928c47d435410ef63c5cbd26dc95aa703231a078cc7c`](https://sepolia.etherscan.io/tx/0xcebac6e77465bb5eba83928c47d435410ef63c5cbd26dc95aa703231a078cc7c) |
| Mint test units | [`0xee37674de4b9e566b006e5670ab05553544a968b232ebee16908020391ce13df`](https://sepolia.etherscan.io/tx/0xee37674de4b9e566b006e5670ab05553544a968b232ebee16908020391ce13df) |
| Approve exact fee | [`0x6a34a6825d93bf910eb129d4f341b47bdae953d6b4c6c0a70fecb870f7b192a8`](https://sepolia.etherscan.io/tx/0x6a34a6825d93bf910eb129d4f341b47bdae953d6b4c6c0a70fecb870f7b192a8) |
| Fund vault | [`0xbdf0930c50793e9054d382f0d882c7523768cfc0c70901b54780b9efd7ad38f9`](https://sepolia.etherscan.io/tx/0xbdf0930c50793e9054d382f0d882c7523768cfc0c70901b54780b9efd7ad38f9) |
| Propose report | [`0x5b94fda32a774e749299c79c585942673af1b5b8670584a85de21952a6ca1a46`](https://sepolia.etherscan.io/tx/0x5b94fda32a774e749299c79c585942673af1b5b8670584a85de21952a6ca1a46) |
| Settle fixed fee | [`0x0ddebc8e625b0c66f9816430cfc2a07085718240272fcc17098067a97e46c147`](https://sepolia.etherscan.io/tx/0x0ddebc8e625b0c66f9816430cfc2a07085718240272fcc17098067a97e46c147) |

Every listed receipt has status `1`, a nonzero block anchor, expected sender/destination, and agreement across the two configured RPC hosts.

## Final State

- `funded = true`
- `disputed = false`
- `settled = true`
- `refunded = false`
- referee token balance = `1000000`
- vault token balance = `0`

## Inspect And Reproduce

Anyone can inspect the public artifact, its pinned digest, and every explorer link without a secret:

```bash
shasum -a 256 artifacts/sepolia-golden-flow.json
npm run proof:build
```

Expected artifact SHA-256: `f9a20f90ce16b111439c1ba6600e825405785b55df84e4f68af5dac86414d535`.

An idempotent `npm run sepolia:golden` recheck additionally requires the maintainer's secure transaction journal and encrypted keystores. Those files live outside the repository and are not available in a clean clone. The tracked artifact contains public addresses, transaction hashes, input digests, code bindings, and receipts only.
