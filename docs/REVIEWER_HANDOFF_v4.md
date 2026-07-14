# MatchSeal Reviewer Handoff v4

## Read First

Before reviewing code or video, read the complete competition page, formal rules, tracks, judging criteria, and visible BUIDLs:

https://dorahacks.io/hackathon/tether-developers-cup/buidl

Do not count Codex reviewers as human teammates.

## Review Target

- Local repository: `/Users/stetang/Desktop/黑客松/matchseal`
- Entrant: Ste Tang, representing China
- Human team size: one
- License: Apache-2.0
- Public repository: https://github.com/stetang98/matchseal
- Published evidence commit: `7b0bc1ae076dc642a2f28061bf220370004fb10f`
- Review-package commit: current public `main` after this handoff is pushed
- Audited source commit in proof: `4eb4852c4cd9277f6669d32432a0d45838642df7`
- Evidence site: https://stetang98.github.io/matchseal/
- Demo URL: pending reviewer-approved Unlisted upload
- Final local demo: `/Users/stetang/Desktop/黑客松/matchseal/artifacts/demo/matchseal-demo-v11.mp4`
- Demo duration: 165.900 seconds
- Demo SHA-256: `e4d3a0929c5baacf9136b86424a3570d2bbf0f0bfec20612893214ce4e11d2d0`
- Production record: `ops/demo-production-guide_v6.md`
- Internal review record: `docs/reviews/CODE_REVIEW_REPORT_v2.md`

The evidence commit contains only refreshed proof artifacts after the audited source commit. `proof/manifest.json` deliberately pins the immutable source commit rather than claiming the evidence commit as a self-referential source hash.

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

- `proof/manifest.json`: strict public source of truth, overall status `partial`.
- `proof/pears-convergence.json`: two-peer local convergence.
- `proof/qvac-smoke.json`: local model completion and rule retrieval.
- `proof/wdk-smoke.json`: guarded WDK account, read, quote, and EIP-712 proof.
- `proof/test-run.json`: 840-test record bound to the current source fingerprint.
- `artifacts/sepolia-golden-flow.json`: eight public Sepolia receipts and final state.
- `site/capture-evidence.json`: digest-bound Playwright renderer screenshot review.
- `site/public/matchseal-console-v2.png`: current Bitget-inspired product console screenshot.
- `docs/SEPOLIA_DEPLOYMENT_v1.md`: explorer links and final state.

## Video To Inspect

- Watch the complete local MP4, including audio.
- Check captions against speech and confirm there is no mechanical repetition or late subtitle.
- Verify every displayed claim against `proof/manifest.json`.
- Inspect `artifacts/demo/matchseal-demo-final-qc-v11.json`.
- Inspect `artifacts/demo/matchseal-demo-capture-qc-v11.json`.
- Inspect `artifacts/demo/matchseal-demo-audio-qc-v11.json`.
- Inspect `artifacts/demo/qc-v11/contact-sheet-15s-v1.png` and `closing-frame-162s-v1.png`.

The video must not be uploaded until this review explicitly approves it.

## No-Overclaim Boundaries

- The Sepolia token is an open-mint demo token, not official USDt.
- The eight-transaction deployment flow used encrypted local keystores and Foundry `cast`; it is not claimed as a WDK deployer.
- WDK is load-bearing in profile derivation, signing, quoting, fee and balance reads, guarded transaction handling, and the production desktop adapter.
- The product screenshot and interactive demo are synthetic Playwright renderer fixtures, not packaged Electron or chain-execution proof.
- Overall proof is intentionally `partial` because the local P2P report hash differs from the earlier Sepolia report hash.
- QVAC is advisory, local, and always human-reviewed.
- Public proof is derived; the P2P log and contract remain authoritative.

## Response Contract

Send the conclusion directly back to the originating Codex task in exactly this structure:

```text
MATCHSEAL_REVIEW_SYNC_FOR_CODEX
Verdict: blocked | revise | ready to submit
Video upload: BLOCKED | READY TO UPLOAD
Blockers: ...
High: ...
Proof mismatches: ...
Required reruns: ...
Verified source commit: ...
Verified public main: ...
```

Return `ready to submit` and `READY TO UPLOAD` only when there are no Blocker or High findings, anonymous public links work, the video is at most 180 seconds, and every submission claim matches tracked proof.
