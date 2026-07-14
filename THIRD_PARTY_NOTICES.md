# Third-Party And Generated-Asset Notices

MatchSeal was created during the Tether Developers Cup. No pre-existing proprietary MatchSeal code was submitted.

## Load-Bearing SDKs

- `@qvac/sdk` 0.14.1 and its local model runtime. The selected model constant is `QWEN3_600M_INST_Q4`; model assets are obtained and cached through the QVAC SDK. MatchSeal does not call a cloud AI service.
- `@tetherto/wdk` 1.0.0-beta.14 and `@tetherto/wdk-wallet-evm` 1.0.0-beta.15 for self-custodial EVM address derivation, balance and fee access, typed-data signing, quoting, and transaction submission.
- Holepunch modules including Hyperswarm 4.17.0, Autobase 7.28.1, Corestore 7.11.0, Hyperbee 2.27.3, HyperDHT 6.33.0, and Protomux 3.11.0 for peer discovery, encrypted transport, multi-writer storage, and deterministic materialization.

## Other Major Libraries

Electron, React, Vite, TypeScript, Zod, Vitest, Playwright, viem, Foundry, OpenZeppelin Contracts, and their transitive dependencies are used under their respective licenses. Exact versions are pinned in `package-lock.json`, `contracts/dependencies.lock.json`, and the checked-in Foundry libraries.

Demo narration is produced locally with `mlx-audio` 0.4.5 and `mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-6bit` at model revision `1c6c0ff58c43afa8df571facde2efa077efd85e2`. The locked Python 3.13.11 environment is recorded in `ops/tts/pyproject.toml` and `ops/tts/uv.lock`. This model is production tooling for the demo video, not a MatchSeal runtime dependency or a human team member.

## External Infrastructure

- Public Sepolia RPC endpoints from PublicNode and dRPC are used for redundant read and receipt verification. They are not MatchSeal-operated services.
- Etherscan links are provided for public browsing. Etherscan is not part of the verification trust boundary.
- GitHub and GitHub Pages will host the public source and static evidence site.
- DoraHacks hosts the hackathon submission.
- YouTube will host the required Unlisted demo video.

## Generated Visual Assets

OpenAI's built-in image generation tool was used on 2026-07-12 for:

- `assets/brand/matchseal-logo-v1-source.png`, with the processed transparent and 480px derivatives. Prompt and processing details: `assets/brand/matchseal-logo-generation-v1.md`.
- `assets/cover/matchseal-submission-cover-background-v1.png`. Prompt and intended contextual use: `assets/cover/matchseal-cover-generation-v1.md`.

The contextual football image and logo are labeled as non-product assets. Product UI evidence uses `site/public/matchseal-console-v2.png`, captured from the running Playwright harness and independently digest-bound in `site/capture-evidence.json`.

## Development Tooling

Codex assisted with implementation, testing, documentation, generated-asset handling, and code review. Reviewer agents and reviewer sessions are development tools, not human team members. Ste Tang is the sole declared human entrant unless the DoraHacks team record is explicitly changed.
