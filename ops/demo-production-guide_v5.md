# MatchSeal Demo Production Guide v5

## Final Local Deliverables

- Video: `artifacts/demo/matchseal-demo-v5.mp4`
- Burned-caption source: `artifacts/demo/matchseal-demo-subtitles-v5.srt`
- Measured cue timeline: `artifacts/demo/matchseal-demo-timeline-v5.json`
- Final media checks: `artifacts/demo/matchseal-demo-final-qc-v5.json`
- Capture timing checks: `artifacts/demo/matchseal-demo-capture-qc-v5.json`
- Narration checks: `artifacts/demo/matchseal-demo-audio-qc-v5.json`
- Narration/caption source: `ops/demo-cues_v2.json`

## Reproducible Build

The default build uses the installed macOS `Matilda (Premium)` voice at 172 words per minute. Each cue is synthesized and normalized separately. FFprobe measures every cue before `scripts/demo-timeline.mjs` creates the SRT, so subtitle windows are based on rendered audio rather than estimated reading time.

```bash
MATCHSEAL_DEMO_VERSION=v5 npm run demo:build
```

Use a new version for each revision. The scripts refuse to overwrite an existing version. Capture runs from a verified, versioned snapshot of the complete evidence-site output and verifies the snapshot again after recording.

## Recorded Surfaces

1. Generated MatchSeal title card.
2. Real React renderer running against the deterministic Playwright fixture.
3. Offline command lock and peer reconvergence.
4. Referee event entry and local QVAC draft review.
5. Captain report approval and organizer settlement review.
6. Built evidence site with WDK, Sepolia, receipt, test, raw-proof, and limitation sections.
7. Generated closing card.

The deterministic renderer is visibly labeled `DEMO DATA - NOT CHAIN PROOF`. The video never presents that harness as packaged Electron execution or on-chain evidence.

## v5 Verification Record

- Duration: 169.114 seconds, under the 180-second limit.
- Video: H.264, 1920x1080, 30 fps.
- Audio: AAC, 48 kHz stereo.
- Cue count: 17.
- Complete site snapshot: 7 files, tree digest `b1f6242f8a976a9d3d966da91b8fcf07cf9ea97870559af99c5f45ee36bc5299`.
- Maximum cue dispatch drift: 0.083 seconds.
- Maximum scene-ready drift: 1.585 seconds.
- Visual QA: title cards, all workflow scenes, partial-proof disclosure, and subtitle safe area checked from extracted frames.
- Speech QA: Whisper `base` transcription run against the final v5 MP4; all 17 spoken sections are present and aligned, while technical names remain unambiguous in burned captions.
- SHA-256: `7480977b0f75eb07123f8e4f8efc1d3d5b824104065024fcf830adeaa10d8514`.

## Honest Claim Boundary

- The public Sepolia run is verified component evidence.
- The local P2P sample and Sepolia run use different report hashes.
- Overall proof status therefore remains `partial`.
- The test token is open-mint test infrastructure and is not official USDT.
- No private key, recovery phrase, room invite, keystore, or private RPC URL appears in the video.

## YouTube Upload

- Visibility: Unlisted.
- Audience: Not made for kids.
- Title: `MatchSeal - Offline-First Football Records and Tether WDK Settlement Demo`.
- Keep the original MP4 and SHA-256 locally after upload.
- Verify the watch URL without relying on the uploader session before adding it to the proof manifest or DoraHacks submission.
