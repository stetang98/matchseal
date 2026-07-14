# MatchSeal Architecture v1

## System Boundaries

MatchSeal has three deliberately separate trust domains:

1. The Electron desktop owns identities, native SDKs, local persistence, P2P replication, and wallet actions.
2. MatchVault owns the fixed test-token fee on Sepolia.
3. The static evidence site owns no authority; it renders only a validated, sanitized proof projection.

```mermaid
flowchart TB
  subgraph Desktop["MatchSeal desktop"]
    Renderer["React renderer"] --> Preload["Typed preload bridge"]
    Preload --> IPC["Zod-validated IPC"]
    IPC --> Reducer["Canonical match reducer"]
    IPC --> Room["Pears/Holepunch room"]
    IPC --> Assistant["Local QVAC assistant"]
    IPC --> Wallet["Tether WDK wallet"]
    Secrets["Electron safeStorage"] --> Room
    Secrets --> Wallet
  end
  Room <--> Peers["Authorized operator peers"]
  Wallet --> RPC1["Primary Sepolia RPC"]
  Wallet --> RPC2["Verification Sepolia RPC"]
  RPC1 --> Vault["MatchVault"]
  RPC2 --> Vault
  Reducer --> Manifest["Sanitized proof manifest"]
  Room --> Manifest
  Vault --> Manifest
  Manifest --> Static["Static evidence site"]
```

## Match State

Every accepted event is signed, fixture-bound, role-authorized, and chained per writer. Autobase merges authorized writers; Hyperbee materializes one deterministic view. Canonical ordering uses Lamport time, writer identity, and event identity. The reducer rejects invalid roles, duplicate events, broken writer chains, impossible transitions, stale report approvals, and replayed settlement markers.

At full time, every converged peer computes the same canonical `MatchReport` and SHA-256 report hash. A report proposal and both captain approvals remain distinct events so the audit trail exposes who agreed to what.

## Local AI

QVAC loads `QWEN3_600M_INST_Q4` on the device. Project-authored rule cards are retrieved locally. The model must return a strict bounded JSON object; cited people must occur in the source note and cited rule-card IDs must exist in the retrieved set. MatchSeal always forces `needsHumanReview: true`. There is no OpenAI, Anthropic, hosted embedding, or cloud-model fallback in the runtime.

## Wallet And Settlement

Tether WDK derives one local EVM account per operator profile. The recovery words and event signing material are stored only through Electron `safeStorage`. Renderer IPC exposes public addresses and bounded actions, never secrets.

Profile bootstrapping needs only `MATCHSEAL_SEPOLIA_RPC_URL`. This allows four operators to generate public addresses before a fixture-specific contract exists. The organizer then deploys MatchVault with those addresses and supplies this public configuration to each operator:

```text
MATCHSEAL_SEPOLIA_RPC_URL
MATCHSEAL_SEPOLIA_VERIFICATION_RPC_URL
MATCHSEAL_VAULT_ADDRESS
MATCHSEAL_ASSET_ADDRESS
MATCHSEAL_VAULT_RUNTIME_HASH
MATCHSEAL_ORGANIZER_ADDRESS
MATCHSEAL_REFEREE_ADDRESS
MATCHSEAL_HOME_CAPTAIN_ADDRESS
MATCHSEAL_AWAY_CAPTAIN_ADDRESS
MATCHSEAL_VAULT_FIXTURE_ID
MATCHSEAL_DISPUTE_DEADLINE
MATCHSEAL_RESOLUTION_DEADLINE
MATCHSEAL_MAX_FEE_PER_GAS
MATCHSEAL_MAX_TOTAL_FEE
```

Before a financial action, the service manager rechecks role, current P2P convergence, fixture configuration, report revision, destination, value, allowance, contract bytecode, fee cap, nonce reservation, and deadline. Submitted actions enter a protected append-only journal and are verified from independent RPC hosts before becoming public evidence.

## MatchVault

MatchVault escrows one exact token amount for one fixture. The referee proposes one nonzero report hash. Both captains sign EIP-712 approvals for that report, contract, chain, nonce, and deadline. Settlement consumes both nonces before transferring the exact fee. A captain can instead open a dispute; the organizer can resolve it during the resolution window, and an unresolved dispute eventually refunds the organizer.

The included `MockUSDT` is an open-mint test token. It is not Tether USDt and is never presented as such.

## Public Proof

`proof/manifest.json` is parsed through `@matchseal/proof`. Cross-field refinements bind verified claims to receipts, report hashes, fixture configuration, runtime code, block anchors, and distinct RPC hosts. `scripts/build-proof.mjs` then writes the same sanitized projection to `site/public/proof.json` and `site/src/generated-proof.ts` atomically.

Generated branding cannot be substituted for a product screenshot: known non-product image digests are pinned and denied as console evidence. A console screenshot becomes public only when its fixed filename, SHA-256, source, dimensions, and manual visual-review metadata all validate.
