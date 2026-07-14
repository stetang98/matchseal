# MatchSeal

<p align="center">
  <img src="assets/brand/matchseal-logo-480-v1.png" width="144" alt="MatchSeal logo">
</p>

**Sign the match. Settle the people.**

MatchSeal is an offline-first desktop console for grassroots football match records and fixed referee-fee settlement. Organizers, referees, and captains share a signed append-only event log over Pears/Holepunch networking, derive the same final report, use local QVAC assistance for incident drafts, and authorize a Tether WDK-controlled Sepolia settlement.

Built for the [Tether Developers Cup](https://dorahacks.io/hackathon/tether-developers-cup/buidl), representing China. Licensed under Apache-2.0.

Public evidence: [stetang98.github.io/matchseal](https://stetang98.github.io/matchseal/)

![Synthetic MatchSeal renderer-fixture capture](site/public/matchseal-console-v2.png)

The screenshot is a synthetic renderer fixture from the Playwright application harness and is visibly labeled `DEMO DATA - NOT CHAIN PROOF`. It is not a packaged Electron capture or chain-execution proof. Real network evidence is published separately in `proof/manifest.json` and `artifacts/sepolia-golden-flow.json`.

## Why MatchSeal

Grassroots match records often live in one referee notebook or a chat thread. Poor connectivity, edits without an audit trail, and delayed volunteer payments make disputes hard to resolve. MatchSeal gives every authorized operator the same signed chronology without a central MatchSeal server and releases only a fixed, pre-funded service fee. It is not a betting, prediction, investment, or token-issuance product.

## Load-Bearing Tracks

| Track | Implementation | Verifiable evidence |
| --- | --- | --- |
| Pears | Hyperswarm discovery, Corestore/Autobase multi-writer log, Hyperbee materialized view | `npm run verify:p2p`, `proof/pears-convergence.json` |
| QVAC | QWEN3 600M local completion plus project-authored local rule-card retrieval; every draft requires human review | `node scripts/qvac-smoke.mjs`, `proof/qvac-smoke.json` |
| WDK | Self-custodial EVM address derivation, balance/fee reads, EIP-712 signing, transaction quoting and guarded MatchVault actions | `npm run verify:wdk`, `proof/wdk-smoke.json` |
| Sepolia | MatchVault plus an open-mint demo token; eight successful transactions from gas funding through settlement | `npm run sepolia:golden`, `artifacts/sepolia-golden-flow.json` |

## Public Sepolia Proof

- MatchVault: [`0x9E245e289142876a73dCD2b8be21607965e0f95e`](https://sepolia.etherscan.io/address/0x9E245e289142876a73dCD2b8be21607965e0f95e)
- Demo token: [`0x532BCCFA503AF5B5b13Beb658DFb625039Aa1373`](https://sepolia.etherscan.io/address/0x532BCCFA503AF5B5b13Beb658DFb625039Aa1373)
- Settlement: [`0x0ddebc8e625b0c66f9816430cfc2a07085718240272fcc17098067a97e46c147`](https://sepolia.etherscan.io/tx/0x0ddebc8e625b0c66f9816430cfc2a07085718240272fcc17098067a97e46c147)
- Complete receipt and dual-RPC evidence: [Sepolia deployment record](docs/SEPOLIA_DEPLOYMENT_v1.md)

The public deployment script used encrypted local keystores through Foundry `cast`; no wallet material is tracked. The separate WDK smoke and desktop adapter prove the claimed WDK functionality. MatchSeal does not claim the deployment script itself is a WDK deployer.

The public proof status is intentionally `partial`: QVAC, Pears convergence, the WDK smoke, the Sepolia deployment, and one deployment receipt are independently verified, but the local P2P fixture report is not the same report hash used by the earlier Sepolia golden flow. MatchSeal therefore does not publish that settlement as a report-bound receipt.

## Judge Quick Start

Prerequisites: Node.js `>=22.17.0`, npm, and macOS or Linux. Foundry is needed only for Solidity checks or a new deployment.

```bash
npm ci
npm run check
```

The current gate records 840 passing Vitest tests, 49 passing Foundry tests, both TypeScript checks, evidence generation, the site build, and a tracked-file secret scan.

Run the clearly labeled interactive UI harness:

```bash
cd apps/desktop
npx vite --config vite.e2e.config.ts
```

Open `http://127.0.0.1:4175/?role=organizer&settle=ready`. Other role views use `role=referee`, `role=homeCaptain`, or `role=awayCaptain`.

Build and preview the source-backed public evidence page:

```bash
npm run site:build
cd site
npx vite preview --host 127.0.0.1 --port 4173
```

Run the live local/network smoke checks:

```bash
npm run verify:p2p
node scripts/qvac-smoke.mjs
npm run verify:wdk
npm run desktop:e2e
forge test --root contracts
```

The first QVAC run may download the selected model through the QVAC SDK. Once cached, `node scripts/qvac-smoke.mjs --cached` refuses to download and proves a cache-only run. WDK verification reads Sepolia through a public RPC and uses a broadcast guard; it does not send funds.

## Production Desktop Sequence

The production Electron shell is started with:

```bash
MATCHSEAL_SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com \
  npm run dev --workspace @matchseal/desktop
```

Each operator first creates one local role profile. MatchSeal encrypts the signing material and WDK recovery words with Electron `safeStorage`; only public addresses are exchanged. The organizer then deploys a fixture-specific MatchVault using those four public addresses and relaunches all operators with the public deployment configuration described in [Architecture](docs/ARCHITECTURE_v1.md). Never paste recovery words or keystores into the repository, chat, or screenshots.

## Architecture

```mermaid
flowchart LR
  UI["Electron + React console"] --> IPC["Validated IPC boundary"]
  IPC --> Domain["Canonical football reducer"]
  IPC --> P2P["Autobase + Hyperbee + Hyperswarm"]
  IPC --> QVAC["Local QVAC model + rule cards"]
  IPC --> WDK["Tether WDK EVM wallet"]
  P2P --> Peers["Authorized match peers"]
  WDK --> Vault["MatchVault on Sepolia"]
  Domain --> Proof["Sanitized proof manifest"]
  P2P --> Proof
  Vault --> Proof
  Proof --> Site["Static public evidence site"]
```

The P2P log is authoritative for match activity, MatchVault is authoritative for funds, and the public proof bundle is a sanitized derived artifact.

## Repository Map

- `apps/desktop`: Electron main/preload/React renderer and Playwright harness.
- `packages/domain`: signed events, reducer, report canonicalization and hashes.
- `packages/p2p`: Pears/Holepunch room, authorization, convergence and durable view.
- `packages/qvac`: local-only model adapter, prompt guardrails and rule summaries.
- `packages/wallet`: Tether WDK adapter, transaction journal and receipt verification.
- `packages/proof`: strict public-proof schema, binding rules and sanitizer.
- `contracts`: MatchVault, demo token and Foundry tests.
- `site`: static evidence experience derived from five digest-bound evidence artifacts and projected through the strict proof schema.

## Security And Limits

- Human confirmation is mandatory before an AI draft or financial action.
- The renderer never receives a seed phrase, private signing material, raw room secret, or unrestricted Node API.
- Financial actions are Sepolia-only, base-unit-only, fee-capped, journaled, and verified against two distinct public RPC hosts.
- The included token is a test-only open-mint demo asset, not official USDt.
- QVAC summaries are advisory and are not medical, disciplinary, or legal decisions.
- Current boundaries are documented in [LIMITATIONS_v1.md](docs/LIMITATIONS_v1.md) and [THREAT_MODEL_v1.md](docs/THREAT_MODEL_v1.md).

## Disclosures

This project was created during the hackathon. It uses the third-party packages and generated visual assets listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The generated logo and contextual football image are never represented as product screenshots. The code-review tooling is not a human team member.

Final demo production and review materials:

- [Unlisted MatchSeal demo](https://youtu.be/ULjb_mxjO8g)
- [Demo production and publication guide v7](ops/demo-production-guide_v7.md)
- [Final reviewer handoff v5](docs/REVIEWER_HANDOFF_v5.md)
- [DoraHacks submission draft v5](ops/submission-draft_v5.md)

Entrant: Ste Tang · GitHub [stetang98](https://github.com/stetang98) · X [@Stetang3438](https://x.com/Stetang3438)
