# MatchSeal Demo Production Guide v6

## Final Local Deliverables

- Video: `artifacts/demo/matchseal-demo-v11.mp4`
- Narration: `artifacts/demo/matchseal-demo-narration-v11.wav`
- Burned-caption source: `artifacts/demo/matchseal-demo-subtitles-v11.srt`
- Measured cue timeline: `artifacts/demo/matchseal-demo-timeline-v11.json`
- Narration checks: `artifacts/demo/matchseal-demo-audio-qc-v11.json`
- Capture timing checks: `artifacts/demo/matchseal-demo-capture-qc-v11.json`
- Final media checks: `artifacts/demo/matchseal-demo-final-qc-v11.json`
- Visual contact sheet: `artifacts/demo/qc-v11/contact-sheet-15s-v1.png`
- Closing-frame check: `artifacts/demo/qc-v11/closing-frame-162s-v1.png`
- Narration/caption source: `ops/demo-cues_v2.json`

The MP4 has not been uploaded. Upload remains blocked until the external `黑客松reviewer` task explicitly returns `READY TO UPLOAD` or `ready to submit` with no Blocker or High finding.

## Locked Narration

The final narration uses local MLX inference with:

- Provider: `mlx-qwen3`
- Package: `mlx-audio==0.4.5`
- Python: `3.13.11`
- Model: `mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-6bit`
- Model revision: `1c6c0ff58c43afa8df571facde2efa077efd85e2`
- Voice: `Ryan`
- Temperature: `0.6`
- Top-p: `0.9`
- Repetition penalty: `1.2`
- Per-cue token ceiling: `220`
- Seed: `4831`

The scripts reject another model repository, run through the checked-in `uv.lock`, refuse to overwrite an existing version, and record each cue's token count and duration in audio QC. The largest final cue used 167 tokens.

## Reproducible Build

```bash
npm ci
npm run check
MATCHSEAL_DEMO_VERSION=v11 npm run demo:audio
MATCHSEAL_DEMO_VERSION=v11 npm run demo:capture
MATCHSEAL_DEMO_VERSION=v11 npm run demo:render
```

Capture uses a verified snapshot of the complete evidence-site build. Audio, test proof, site tree, TTS spec, lockfiles, screenshot, cover, logo, screen recording, and final media are digest-bound across the QC records.

## Recorded Surfaces

1. Generated MatchSeal title card.
2. Real React renderer running against the deterministic Playwright fixture.
3. Offline financial-command lock and peer reconvergence.
4. Referee event entry and local QVAC draft review.
5. Captain report approval and organizer settlement review.
6. Built evidence site with WDK, Sepolia, receipts, tests, raw proof, and limitations.
7. Generated closing card.

The renderer remains visibly labeled `DEMO DATA - NOT CHAIN PROOF`. The video does not present the harness as packaged Electron execution or chain evidence.

## v11 Verification Record

- Final duration: 165.900 seconds, under the 180-second limit.
- Video: H.264, 1920x1080, 30 fps.
- Audio: AAC, 48 kHz stereo.
- File size: 15,720,582 bytes.
- Cue count: 17.
- Workspace fingerprint: `0x4730dc89a90b2b22bb93c4e6166b71df5618d8b42e9d38ac0617d01d4ef8a8b4`.
- Evidence-site tree digest: `3ca5407d5919144acb0fa656303c2c4c7f50ca1e43c462d46a8b7fcd01b3c970`.
- Maximum cue dispatch drift: 0.002 seconds.
- Maximum scene-ready drift: 0.933 seconds.
- Narration SHA-256: `66adf0ff8b7ddedf7f688789dfb61a5ba83e64a6eea832af8961884950b9b592`.
- Subtitle SHA-256: `f1c5a8b344db6d1d9ddd1115e13131d4d6570d73cf1af1a44f0cede5e7897866`.
- Final MP4 SHA-256: `e4d3a0929c5baacf9136b86424a3570d2bbf0f0bfec20612893214ce4e11d2d0`.
- Visual QA: 15-second contact sheet plus a dedicated 162-second closing frame inspected; no clipped captions or blank scene found.
- Media scan: no black interval of at least one second and no silence interval of at least 1.5 seconds at -45 dB.
- Speech QA: Whisper `base` and `medium` covered all 17 sections without repetition. The reviewed v10 and final v11 narration and subtitles are byte-identical, while v11 carries the final evidence bindings.

## Honest Claim Boundary

- Public Sepolia execution is verified component evidence.
- The local P2P sample and earlier Sepolia run use different report hashes.
- Overall proof status therefore remains `partial`.
- The test token is an open-mint demo asset, not official USDt.
- The deployment flow used encrypted local keystores and Foundry `cast`; it is not claimed as a WDK deployer.
- No private key, recovery phrase, room invite, keystore, or private RPC URL appears in the video.

## Planned Upload

- Visibility: Unlisted.
- Audience: Not made for kids.
- Title: `MatchSeal - Offline-First Football Records and Tether WDK Settlement Demo`.
- Upload only after external reviewer approval.
- After upload, verify the anonymous watch URL before adding it to DoraHacks or public proof.
