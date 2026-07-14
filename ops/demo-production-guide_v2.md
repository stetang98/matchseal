# MatchSeal Demo Production Guide v2

## Final Local Deliverables

- Video: `artifacts/demo/matchseal-demo-v2.mp4`
- Burned-caption source: `artifacts/demo/matchseal-demo-subtitles-v2.srt`
- Measured cue timeline: `artifacts/demo/matchseal-demo-timeline-v2.json`
- Final media checks: `artifacts/demo/matchseal-demo-final-qc-v2.json`
- Capture timing checks: `artifacts/demo/matchseal-demo-capture-qc-v2.json`
- Narration checks: `artifacts/demo/matchseal-demo-audio-qc-v2.json`
- Narration/caption source: `ops/demo-cues_v2.json`

## Reproducible Build

The default build uses the installed macOS `Matilda (Premium)` voice at 172 words per minute. Each cue is synthesized and normalized separately. FFprobe measures every cue before `scripts/demo-timeline.mjs` creates the SRT, so subtitle windows are based on the rendered audio rather than estimated reading time.

```bash
MATCHSEAL_DEMO_VERSION=v2 npm run demo:build
```

Use a new version for each revision. The scripts refuse to overwrite an existing version.

## Recorded Surfaces

1. Generated MatchSeal title card.
2. Real React renderer running against the deterministic Playwright fixture.
3. Offline command lock and peer reconvergence.
4. Referee event entry and local QVAC draft review.
5. Captain report approval and organizer settlement review.
6. Built evidence site with WDK, Sepolia, receipt, test, raw-proof, and limitation sections.
7. Generated closing card.

The deterministic renderer is visibly labeled `DEMO DATA - NOT CHAIN PROOF`. The video never presents that harness as packaged Electron execution or on-chain evidence.

## v2 Verification Record

- Duration: 169.114 seconds, under the 180-second limit.
- Video: H.264, 1920x1080, 30 fps, yuv420p.
- Audio: AAC, 48 kHz stereo.
- Cue count: 17.
- Maximum cue dispatch drift: 0.005 seconds.
- Maximum scene-ready drift: 0.980 seconds.
- Visual QA: title cards, all workflow scenes, partial-proof disclosure, and subtitle safe area checked from extracted frames.
- Speech QA: Whisper transcription checked against the measured cue timeline; technical names are also rendered in burned captions.
- SHA-256: `1d29cbc957f6e021124805b74e7039eeb4f4d27eef448348274df21a0561dc14`.

## Honest Claim Boundary

- The public Sepolia run is verified component evidence.
- The local P2P sample and Sepolia run use different report hashes.
- Overall proof status therefore remains `partial`.
- The test token is open-mint test infrastructure and is not official USDT.
- No private key, recovery phrase, room invite, keystore, or private RPC URL appears in the video.

## YouTube Upload

- Visibility: Unlisted.
- Audience: Not made for kids.
- Title: `MatchSeal - Offline-First Football Records and Tether WDK Settlement Demo`
- Keep the original MP4 and SHA-256 locally after upload.
- Verify the public watch URL in a logged-out browser before adding it to the proof manifest or DoraHacks submission.
