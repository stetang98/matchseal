# MatchSeal DoraHacks Submission Draft v5

This file is the final source of truth for DoraHacks form copy and public links.

## Project Name

MatchSeal

## Tagline

Offline-first signed football match records and transparent referee-fee settlement.

## Vision

Give every grassroots football organizer, referee, and captain one shared, verifiable match record even when connectivity and institutional infrastructure are weak.

## Short Description

MatchSeal is an offline-first desktop match console. Authorized operators replicate a signed event log over Pears/Holepunch, derive the same final report, structure incident drafts locally with QVAC, and use Tether WDK to authorize a fixed MatchVault referee fee on Sepolia. No betting, cloud AI, or central MatchSeal server.

## Details

![Synthetic MatchSeal renderer-fixture capture](https://raw.githubusercontent.com/stetang98/matchseal/main/site/public/matchseal-console-v2.png)

### The problem

Grassroots matches often rely on a referee notebook, one organizer's phone, and scattered chat messages. Teams can disagree about scores or incidents, records can be edited without an audit trail, poor connectivity breaks server-dependent tools, and referee or volunteer fees are delayed.

### The product

MatchSeal creates one signed, append-only fixture chronology shared directly by the organizer, referee, and captains. At full time, each peer derives the same canonical report hash. The referee proposes that hash; both captains accept the exact revision or open a dispute. A pre-funded MatchVault releases only the fixed demo-token service fee after the configured human approval path.

### Pears and Holepunch

Hyperswarm provides encrypted peer discovery and transport. Corestore and Autobase maintain a durable multi-writer event log. Hyperbee materializes a deterministic view. Checked-in proof shows two distinct peers converging on the same report hash and convergence hash with two writer acknowledgments.

### Local QVAC

QVAC runs `QWEN3_600M_INST_Q4` on-device. It converts a bounded incident note into strict JSON and retrieves project-authored local rule-summary cards. The runtime has no cloud-model fallback, cannot invent people or rule IDs outside its input, and forces `needsHumanReview: true`.

### Tether WDK and settlement

Tether WDK derives self-custodial EVM accounts, performs balance and fee reads, signs EIP-712 captain approvals, quotes transactions, and powers guarded MatchVault actions. The wallet layer binds chain, contract, fixture, destination, value, nonce, fee ceiling, calldata, and report revision before submission, then verifies receipts through two distinct public RPC hosts.

### Public proof

MatchVault is live on Sepolia at [`0x9E245e289142876a73dCD2b8be21607965e0f95e`](https://sepolia.etherscan.io/address/0x9E245e289142876a73dCD2b8be21607965e0f95e). The golden flow contains eight successful transactions, including final settlement [`0x0ddebc8e625b0c66f9816430cfc2a07085718240272fcc17098067a97e46c147`](https://sepolia.etherscan.io/tx/0x0ddebc8e625b0c66f9816430cfc2a07085718240272fcc17098067a97e46c147). A strict proof schema publishes only sanitized data and rejects mismatched report, deployment, receipt, RPC, media, or summary claims.

The evidence page honestly reports `partial` overall proof. Its local Pears fixture and earlier Sepolia golden-flow fixture have different report hashes, so the deployment receipt is published as component evidence and settlement is not presented as a report-bound receipt. The source-backed gate records 840 passing Vitest tests and 49 passing Foundry tests.

![Grassroots football context](https://raw.githubusercontent.com/stetang98/matchseal/main/assets/cover/matchseal-submission-cover-background-v1.png)

The second image is an AI-generated contextual asset, not a product screenshot. Generation details are disclosed in `THIRD_PARTY_NOTICES.md`.

## Innovation

MatchSeal joins three sources of truth without collapsing them: a direct peer log for match activity, an on-chain vault for the fixed fee, and a read-only public proof projection. Settlement is gated by human agreement on a deterministic report revision rather than a server database or an AI decision.

## Tracks

- Pears / peer-to-peer applications
- QVAC / private local AI
- Tether WDK / self-custodial wallet and settlement

## Category

Crypto / Web3; AI / Robotics where multiple categories are allowed.

## Nation Represented

China

## Team Location

China

## Team

Ste Tang, solo builder. GitHub: `stetang98`. X: `@Stetang3438`. Telegram for private verification and prize coordination: `@Stetang`.

## Repository

https://github.com/stetang98/matchseal

Audited source commit: `4eb4852c4cd9277f6669d32432a0d45838642df7`

## Evidence Site

https://stetang98.github.io/matchseal/

## Demo Video

https://youtu.be/ULjb_mxjO8g

- Visibility: Unlisted
- Audience: Not made for kids
- Duration: 165.900 seconds
- SHA-256: `e4d3a0929c5baacf9136b86424a3570d2bbf0f0bfec20612893214ce4e11d2d0`
- Anonymous oEmbed verification: `HTTP 200` on 2026-07-14

## Direct Setup

```bash
npm ci
npm run check
cd apps/desktop
npx vite --config vite.e2e.config.ts
```

Open `http://127.0.0.1:4175/?role=organizer&settle=ready`. Full verification commands and production setup are in the repository README.

## Disclosures And Boundaries

- Created during this hackathon; Apache-2.0.
- Uses third-party SDKs, libraries, local narration tooling, and generated assets listed in `THIRD_PARTY_NOTICES.md`.
- Logo and contextual cover were generated with OpenAI image generation and are disclosed.
- Product image is a synthetic Playwright renderer fixture, visibly identifies demo data, and is not packaged Electron or chain-execution proof.
- Sepolia token is an open-mint demo token, not official USDt.
- The deployment golden flow used encrypted local keystores with Foundry `cast`; WDK functionality is independently proven and load-bearing in the desktop wallet path.
- Codex and reviewer agents are tooling, not human team members.
