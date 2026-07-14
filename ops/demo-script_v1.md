# MatchSeal Demo Script v1

Target duration: 2:35 to 2:50. Hard limit: 3:00. Language: English. YouTube visibility: Unlisted.

## Recording Rules

- Record the running interface, not a slide-only pitch.
- Keep the `DEMO DATA - NOT CHAIN PROOF` banner visible whenever the synthetic harness is shown.
- Use actual terminal output and the source-backed evidence site for QVAC, Pears, WDK, and Sepolia claims.
- Do not show local paths, recovery words, keystores, room invites, browser account data, or notifications.
- Generate subtitles from final narration timings, then verify every cue against the final mixed waveform.

## Shot List And Narration

| Time | Visual | Narration |
| --- | --- | --- |
| 0:00-0:10 | MatchSeal logo, then running console | "Grassroots football still depends on notebooks and chat threads. MatchSeal gives every official the same signed match record and settles one fixed referee fee." |
| 0:10-0:30 | Organizer creates fixture; role invites panel | "The organizer creates a fixture and signed role invitations. Pears and Holepunch provide encrypted peer discovery and a multi-writer append-only log, with no central MatchSeal server." |
| 0:30-0:52 | Referee and captain role views; convergence badge | "Each authorized role writes only permitted events. Autobase merges them, Hyperbee materializes the same chronology, and every peer acknowledges one convergence hash." |
| 0:52-1:12 | Add kickoff, goal, incident, full time | "Goals, cards, corrections, and full time are signed and chained per writer. Invalid roles, broken chains, stale approvals, and duplicate settlement markers are rejected." |
| 1:12-1:32 | Incident draft and local-model status | "For an incident note, QVAC runs a compact model locally and retrieves project-authored rule summaries. The output is strict JSON and always requires referee review before it enters the log." |
| 1:32-1:52 | Official report and captain approvals | "At full time, peers independently derive the same report hash. The referee proposes it, and both captains either accept that exact revision or open a dispute." |
| 1:52-2:12 | WDK smoke proof and settlement-ready action | "Tether WDK derives self-custodial accounts, reads Sepolia state, signs EIP-712 approvals, quotes bounded transactions, and journals every action before broadcast." |
| 2:12-2:33 | Etherscan settlement and contract | "This public Sepolia run deployed MatchVault, funded one million demo units, proposed a report, and settled the exact fixed fee. All eight receipts were confirmed through two distinct RPC hosts." |
| 2:33-2:48 | Evidence site partial summary, source bindings, and raw proof link | "The public page derives claims from five digest-bound artifacts. It stays partial because this P2P sample and the earlier Sepolia run use different report hashes, so no report-bound settlement is overstated." |
| 2:48-2:55 | Logo and tagline | "MatchSeal. Sign the match. Settle the people." |

## Required On-Screen Proof

- Pears: two distinct peers, equal report and convergence hashes, at least two acknowledgments.
- QVAC: SDK/model constant, local source, valid schema, human-review flag, clean unload.
- WDK: package versions, Sepolia chain, read/quote success, typed-data verification, `broadcast: false` for smoke.
- Sepolia: MatchVault address and successful settlement transaction.
- Evidence site: partial overall status, verified component claims, synthetic renderer-fixture disclosure, test result, and limitations.

## Final QC

```bash
ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 FINAL_VIDEO.mp4
ffprobe -v error -select_streams v:0 -show_entries stream=width,height,r_frame_rate -of json FINAL_VIDEO.mp4
```

Confirm duration `<=180`, 16:9 1080p, audible natural narration, no clipped words, no subtitle drift, no secrets, and no unsupported claim.
