# MatchSeal Demo Production and Publication Guide v7

This record supersedes v6 for publication metadata. The reproducible media build, narration settings, cue timing, and QC methodology remain documented in [`demo-production-guide_v6.md`](demo-production-guide_v6.md).

## Final Media

- Local video: `artifacts/demo/matchseal-demo-v11.mp4`
- Duration: 165.900 seconds
- Video: H.264, 1920x1080, 30 fps
- Audio: AAC, 48 kHz stereo
- File size: 15,720,582 bytes
- SHA-256: `e4d3a0929c5baacf9136b86424a3570d2bbf0f0bfec20612893214ce4e11d2d0`
- Burned-caption source: `artifacts/demo/matchseal-demo-subtitles-v11.srt`
- Final media QC: `artifacts/demo/matchseal-demo-final-qc-v11.json`
- Capture QC: `artifacts/demo/matchseal-demo-capture-qc-v11.json`
- Audio QC: `artifacts/demo/matchseal-demo-audio-qc-v11.json`

## Reviewer Approval

The external `黑客松reviewer` task returned `ready to submit` and `READY TO UPLOAD` with no Blocker, High, or proof mismatch. It verified audited source commit `4eb4852c4cd9277f6669d32432a0d45838642df7` and public main `4683dc90677b94dd4d677eb13113b83e28145503` before publication.

## YouTube Publication

- Watch URL: https://youtu.be/ULjb_mxjO8g
- Video ID: `ULjb_mxjO8g`
- Visibility: Unlisted
- Audience: Not made for kids
- Title: `MatchSeal - Offline-First Football Records and Tether WDK Settlement Demo`
- Published: 2026-07-14
- Copyright check: no issues found
- Video elements: no cards or end screen added

The description includes the evidence site, public repository, MatchVault contract, final settlement transaction, and the same no-overclaim disclosures used by the repository and DoraHacks submission.

## Anonymous Reachability Check

At `2026-07-14T15:27:34Z`, an unauthenticated request to YouTube's oEmbed endpoint for the watch URL returned `HTTP 200` with the expected title, channel, video ID, embed URL, and thumbnail. This confirms the Unlisted link is externally resolvable without relying on the uploader's Studio session.

## Honest Claim Boundary

- Public Sepolia execution is verified component evidence.
- The local P2P sample and earlier Sepolia run use different report hashes.
- Overall proof status remains `partial`.
- The Sepolia token is an open-mint demo asset, not official USDt.
- The deployment flow used encrypted local keystores and Foundry `cast`; it is not claimed as a WDK deployer.
- WDK remains load-bearing in account derivation, reads, quotes, signing, guarded transaction handling, and receipt verification.
- No private key, recovery phrase, room invite, keystore, or private RPC URL appears in the video or description.
