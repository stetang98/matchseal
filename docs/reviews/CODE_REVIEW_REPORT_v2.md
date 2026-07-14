# MatchSeal Code Review Report v2

## Scope

This report records the mandatory internal review loop for the Bitget-inspired desktop redesign, locked Qwen3 Ryan narration pipeline, evidence refresh, responsive QA, and final v11 demo preparation.

## Review Waves

### UI Truthfulness And Responsive Review

Initial verdict: changes required.

- Replaced `Release USDT` and unfunded `Escrow balance` claims with a state-aware referee-fee target and explicit open-mint demo-token disclosure.
- Read the full-time minute from the canonical event instead of hardcoding `90'`.
- Added 960px and 820px coverage plus intermediate navigation scrolling.
- Reviewer then found internal timeline overflow at 761-780px even though document-level overflow passed.
- Added panel-level overflow assertions at 761px and 780px, compacted the lower intermediate grid, and verified exact client/scroll equality.

Final verdict: approved for next stage.

### Narration Integrity Review

Initial verdict: changes required.

- Added a per-cue 220-token safety ceiling and retained token counts and durations in audio QC.
- Parsed and validated the Python synthesis summary instead of trusting output files alone.
- Added `ops/tts` to the workspace fingerprint.
- Required the exact Hugging Face model repository in JavaScript and Python so a local path cannot bypass the recorded revision.
- Preserved tracked `ffmpeg` and `ffprobe` error diagnostics and original causes.
- Kept the secret scanner strict while removing a false-positive literal from deterministic TTS seed tests.

Final verdict: approved to create the core commit.

### Evidence Refresh Review

- Core source commit: `4eb4852c4cd9277f6669d32432a0d45838642df7`.
- Evidence commit: `7b0bc1ae076dc642a2f28061bf220370004fb10f`.
- Current workspace and test-proof fingerprints match.
- All five source-evidence digests and timestamps match their artifacts.
- Manifest and generated public proof match and remain honestly `partial`.
- Final verification: 840 Vitest tests, 49 Foundry tests, both TypeScript checks, proof and site builds, and tracked-file secret scan passed.

Final verdict: approved to commit evidence.

## Final Internal Verdict

`APPROVED` - no Critical, Blocker, High, Medium, or Low finding remains in the internally reviewed code and evidence state.

The v11 MP4 is intentionally withheld from upload until the external `黑客松reviewer` task checks the complete video and public links and returns `READY TO UPLOAD`.
