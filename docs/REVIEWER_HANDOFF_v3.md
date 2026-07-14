# MatchSeal Reviewer Handoff v3

## Review Target

- Competition: https://dorahacks.io/hackathon/tether-developers-cup/buidl
- Local repository: `/Users/stetang/Desktop/黑客松/matchseal`
- Entrant: Ste Tang, representing China
- Human team size: one
- License: Apache-2.0
- Public repository: https://github.com/stetang98/matchseal
- Audited public commit: `1843fe36e6f1cfc8bd326b8e5f349637b1aa6e6e`
- Evidence site: https://stetang98.github.io/matchseal/
- Demo URL: pending YouTube Unlisted upload
- Final local demo: `artifacts/demo/matchseal-demo-v5.mp4` (169.114 seconds; SHA-256 `7480977b0f75eb07123f8e4f8efc1d3d5b824104065024fcf830adeaa10d8514`)
- Internal review record: `docs/reviews/CODE_REVIEW_REPORT_v1.md`

Read the competition detail page, formal rules, tracks, judging criteria, and visible BUIDLs before evaluating the project. Do not treat Codex reviewers as human teammates.

## Product Claim

MatchSeal is an offline-first grassroots football match record and fixed referee-fee settlement console. It is not betting, prediction, token issuance, or investment software.

## Required Review Commands

```bash
npm ci
npm run check
npm run desktop:e2e
npm run verify:p2p
npm run verify:wdk
node scripts/qvac-smoke.mjs --cached
forge fmt --check --root contracts
forge test --root contracts
npm run site:build
git diff --check
```

If the QVAC model cache is absent, run `node scripts/qvac-smoke.mjs` once and disclose the download before rerunning with `--cached`.

## Proof To Inspect

- `proof/manifest.json`: strict public source of truth.
- `proof/pears-convergence.json`: two-peer local convergence.
- `proof/qvac-smoke.json`: local model completion and rule retrieval.
- `proof/wdk-smoke.json`: guarded WDK account, read, quote and EIP-712 proof.
- `proof/test-run.json`: 814-test post-success record bound to the current source fingerprint.
- `artifacts/sepolia-golden-flow.json`: eight public Sepolia receipts and final state.
- `site/capture-evidence.json`: digest-bound running-app screenshot review.
- `docs/SEPOLIA_DEPLOYMENT_v1.md`: explorer links and final state.

## No-Overclaim Boundaries

- The Sepolia token is an open-mint demo token, not official USDt.
- The eight-transaction deployment flow used encrypted local keystores and Foundry `cast`; it is not claimed as a WDK deployer.
- WDK is load-bearing in profile derivation, signing, quoting, fee/balance reads, transaction handling, and the production desktop adapter.
- The public screenshot is a synthetic Playwright renderer fixture, not packaged Electron or chain-execution proof.
- Overall proof status is intentionally `partial`: the local P2P report hash differs from the earlier Sepolia golden-flow report hash, so only the deployment receipt is published and no report-bound settlement receipt is claimed.
- QVAC is advisory, local, and always human-reviewed.
- Public proof is derived; the P2P log and contract remain authoritative.

## Response Contract

Send the final conclusion back to the originating Codex session in exactly this structure:

```text
MATCHSEAL_REVIEW_SYNC_FOR_CODEX
Verdict: blocked | revise | ready to submit
Blockers: ...
High: ...
Proof mismatches: ...
Required reruns: ...
Verified public commit: ...
```

Only return `ready to submit` when there are no Blocker or High findings, anonymous public links work, the reviewed public SHA matches local `main`, the video is no longer than 180 seconds, and submission claims match tracked proof.
