# Security Policy

## Scope

MatchSeal is hackathon software for Sepolia and local peer-to-peer evaluation. It is not audited for production funds and must not be used with mainnet assets.

## Reporting

Please report a vulnerability privately to the maintainer through Telegram `@Stetang`. Do not include recovery words, private keys, room invites, or other credentials in the report. Public proof issues that contain no secret may also be filed in the GitHub repository after publication.

## Security Invariants

- No recovery words, private signing material, keystores, API credentials, or active room invites belong in git, logs, screenshots, proof JSON, or release archives.
- The Electron renderer has context isolation, a narrow preload bridge, validated IPC schemas, blocked permissions, and navigation restrictions.
- QVAC inference is local and has no cloud-model fallback.
- MatchVault actions are Sepolia-only, destination-bound, value-bound, fee-capped, journaled, and checked against independent RPC hosts.
- AI output and wallet actions require a human review step.
- Public proof is derived evidence and cannot override the P2P log or contract state.

## Supported Version

Only the latest commit on `main` is maintained during the hackathon. See `docs/THREAT_MODEL_v1.md` for the explicit trust model and `docs/LIMITATIONS_v1.md` for non-production boundaries.
