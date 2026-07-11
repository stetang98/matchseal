# MatchSeal Product and Technical Design v1

Status: Approved direction, implementation pending
Date: 2026-07-11
Hackathon: Tether Developers Cup
Working project name: MatchSeal
Nation represented: China
License: Apache-2.0

## 1. Executive Summary

MatchSeal is an offline-first match operations and settlement application for
grassroots football. A referee and two team captains form a direct peer-to-peer
room, maintain a signed append-only match log, and independently derive the
same final report. QVAC runs locally to structure incident notes and explain
relevant rule summaries. Tether WDK provides self-custodial wallets and signs
testnet settlement calls. A small MatchVault contract releases a pre-funded
referee or volunteer fee only after the match report reaches the configured
human approval threshold.

The product is deliberately not a betting, prediction, token issuance, or
investment application. Its core value is operational: trustworthy match
records and transparent settlement where connectivity and institutional
infrastructure are weak.

Tagline: Sign the match. Settle the people.

## 2. Competition Constraints

The implementation and submission must satisfy all of the following:

- The product must have an explicit football and global tournament theme.
- The repository must be public and licensed under Apache-2.0.
- The demo video must be uploaded to YouTube as Unlisted and be no longer than
  three minutes. It must include a screen recording of the running project.
- Setup and direct-access instructions must be clear enough for judges to run
  the project without private assistance.
- Any pre-existing work, external service, API, model, library, or generated
  asset must be disclosed.
- Pears track networking must use Pears/Holepunch components. WebRTC alone does
  not qualify.
- QVAC track inference, embeddings, RAG, transcription, and related AI work
  must run on the user's device. No cloud AI may be used.
- WDK track functionality must use Tether WDK for self-custodial wallet and
  transaction operations.
- The submission must state the represented nation, real team location, team
  members and backgrounds, and how each selected track is used.
- One eligible person may enter only one project and may not appear on multiple
  teams. A team may contain up to four eligible human members.

### Deadline Handling

The formal rules, detail-page copy, and DoraHacks timeline expose conflicting
timezone descriptions. The engineering target is therefore the earliest
plausible deadline: 2026-07-14 18:59 America/New_York. The later DoraHacks
platform deadline is treated as contingency only, not extra build time.

### Submission Identity

- Entrant: Ste Tang
- GitHub: stetang98
- X: @Stetang3438
- Nation represented: China
- Team location: must be filled with the entrant's real current location
- Human team members: one entrant unless another eligible human is explicitly
  supplied and added on DoraHacks
- Code review: a separate Codex reviewer session is development tooling and
  must not be misrepresented as a human teammate

## 3. Competitor Analysis

All 32 visible submissions were inspected before choosing this direction.
Competitor categories overlap, but the dominant clusters are:

- Prediction, wagering, betting pots, and football markets: heavily saturated.
- Watch parties, fan chat, streaming, and translation: heavily saturated.
- Generic local AI coaching, tactical analysis, and match prediction:
  saturated.
- Team treasuries, prize pools, fan funding, ticketing, and expense splitting:
  several strong implementations already exist.

The strongest adjacent projects are:

- Tarkam: WDK-based grassroots prize escrow with strong testnet proof.
- Huddle: Pears plus WDK offline expense splitting and real settlement.
- CupTreasury: football team contribution and approval workflows.
- MESHIPAY: P2P ticket delivery plus WDK payment.
- LA DOCE: club revenue-share fundraising through WDK.

MatchSeal does not compete with those products on prediction, pooled betting,
generic treasury management, or fan investing. Its distinct category is the
official match workflow: multi-party event evidence, report agreement,
dispute handling, and payment for the people who run the fixture.

## 4. Product Problem

Grassroots matches often depend on a referee's notebook, chat messages, and a
single organizer's memory. This creates recurring operational failures:

- Teams disagree about the final score, cards, substitutions, or incidents.
- A report is edited after the match without an audit trail.
- Poor connectivity prevents the use of server-dependent match systems.
- Referee and volunteer fees are delayed or disputed.
- Evidence is scattered across phones and cloud chat accounts.
- Smaller clubs cannot afford federation-grade match systems.

The system should create one shared, verifiable match record without requiring
a central MatchSeal server or a cloud AI account.

## 5. Target Users and Roles

### Tournament Organizer

- Creates a fixture and settlement policy.
- Funds the fixed match fee on testnet.
- Invites the referee and captains.
- Resolves exceptional disputes through a transparent path.

### Referee

- Starts and ends the match.
- Records goals, cards, substitutions, and incidents.
- Proposes the final report.
- Receives the fixed testnet match fee after approval.

### Home and Away Captains

- Join with a QR or short invite.
- Observe the replicated event log.
- Add a correction request or dispute note.
- Accept or dispute the final report.

### Public Verifier

- Opens a read-only evidence page.
- Verifies the final report hash and settlement transaction.
- Never needs a MatchSeal account or wallet.

## 6. Core User Journey

1. The organizer creates a fixture with teams, kickoff time, referee address,
   fixed fee, and dispute window.
2. MatchSeal creates an encrypted P2P room invitation and a fixture identifier.
3. The organizer funds MatchVault on Sepolia through a WDK-controlled wallet.
4. The referee and two captains join from separate local profiles or devices.
5. Match events are signed, appended, and replicated through Hyperswarm.
6. The referee may type an incident note. QVAC converts it into a structured
   draft and retrieves relevant locally stored rule-summary cards. A human must
   approve every generated event before it enters the log.
7. At full time, each peer canonicalizes the same event log and calculates the
   same SHA-256 report hash.
8. The referee proposes that report hash. Each captain accepts or disputes it.
9. When the configured human approval condition is met, WDK signs the contract
   call that settles the fixed fee. The resulting transaction hash is written
   back to the P2P log.
10. The public proof page shows the canonical report, signatures, report hash,
    contract address, and verified transaction link.

## 7. Scope

### Required MVP

- Create and fund one fixture.
- Join a fixture from at least two independent local peers.
- Record goal, yellow card, red card, substitution, incident, and correction.
- Replicate and deterministically order signed events.
- Display peer connectivity and convergence state.
- Run a real QVAC local completion that converts a note to strict JSON.
- Retrieve a relevant project-authored rule-summary card locally.
- Generate a canonical full-time report and report hash.
- Accept or dispute the report as each captain.
- Deploy and exercise MatchVault on Sepolia.
- Use WDK for wallet derivation, message signing, and contract transaction flow.
- Export a proof bundle that contains only verified evidence.
- Provide automated tests and a judge-friendly setup path.

### Stretch Features

- QVAC Whisper Tiny voice transcription.
- Photo attachment hashes for incident evidence.
- A packaged desktop release for macOS arm64.
- Multi-language incident summaries in English and Chinese.
- Multiple fixtures and tournament overview.

Stretch features may not delay or weaken the required MVP.

### Explicit Non-Goals

- Betting, odds, predictions, gambling, or pooled stakes.
- Mainnet funds or production financial operation.
- Token issuance, revenue shares, or investment instruments.
- Automated referee decisions or claims that AI replaces a referee.
- Facial recognition, player biometrics, or medical advice.
- Cloud inference, cloud embeddings, or hidden hosted AI fallbacks.
- A centralized MatchSeal synchronization server.

## 8. Architecture

The first implementation target is a Node 22 desktop/local application with a
React renderer. Native and local services run in the desktop main process or a
dedicated local worker; the renderer receives only validated IPC messages.

```text
+-------------------------- MatchSeal Desktop --------------------------+
|                                                                       |
|  React renderer                                                       |
|  - fixture setup                                                      |
|  - live match console                                                 |
|  - report review                                                      |
|  - wallet and settlement status                                       |
|                  | validated IPC                                      |
|                  v                                                    |
|  Local application process                                            |
|  +----------------+ +----------------+ +----------------------------+ |
|  | Match domain   | | QVAC adapter   | | WDK adapter                | |
|  | canonical log  | | local LLM/RAG  | | wallet/sign/send           | |
|  +----------------+ +----------------+ +----------------------------+ |
|           |                 local only              |                 |
|           v                                         v                 |
|  Pears/Holepunch P2P                         EVM Sepolia RPC           |
|  Hyperswarm + Autobase                       MatchVault + test USDt    |
|  Hyperbee + Corestore                                               |
+-----------------------------------------------------------------------+
```

The public evidence site is a separate static build. It consumes a sanitized
proof bundle and never contains a wallet seed, private event attachment, API
key, or local P2P room secret.

## 9. Pears Design

Pears is load-bearing. Removing it removes the shared match record.

Planned components:

- Hyperswarm for peer discovery and encrypted direct connections.
- Corestore for local Hypercore storage.
- Autobase for the multi-writer append-only fixture log.
- Hyperbee for a deterministic materialized view of fixture state.

Each fixture invitation contains only what peers need to derive or discover the
fixture topic. Invite secrets are never included in public proof output.

Every event includes:

```text
eventId
fixtureId
writerPublicKey
writerRole
lamportTime
eventType
payload
previousEventHash
createdAt
signature
```

The reducer rejects unknown event types, invalid roles, duplicate event IDs,
invalid signatures, impossible state transitions, and replayed settlements.
Concurrent events are ordered deterministically by Lamport time, writer key,
and event ID.

## 10. QVAC Design

QVAC is load-bearing for local incident structuring and rules retrieval. The
application must not silently substitute OpenAI, Anthropic, or any cloud model.

Initial model target:

- QWEN3_600M_INST_Q4 for compact local structured completion.
- Project-authored football rule-summary cards for local retrieval.
- QVAC SDK completion and embedding/RAG APIs where supported by the selected
  version.

Required prompt output is strict JSON with a narrow schema:

```text
eventType: incident | correction
minute: integer or null
summary: string
people: string[]
ruleCardIds: string[]
confidence: number from 0 to 1
needsHumanReview: true
```

Generated data is always a draft. It does not become a signed match event until
the referee explicitly reviews and confirms it.

If the model is not downloaded or cannot load, the UI must state that QVAC is
unavailable and retain manual event entry. It must not label deterministic
parsing as QVAC output.

## 11. WDK and Contract Design

WDK is load-bearing for wallet derivation, signing, balance reads, and testnet
transaction submission. Raw private-key signing through ethers or viem is not
an acceptable substitute for the claimed WDK flow.

The MatchVault contract stores:

- fixture ID and canonical configuration hash
- organizer address
- fixed referee address and fixed fee
- home and away captain addresses
- dispute deadline
- proposed report hash
- captain approvals and dispute flags
- settlement or refund status

State machine:

```text
CREATED -> FUNDED -> LIVE -> REPORT_PROPOSED
REPORT_PROPOSED -> ACCEPTED -> SETTLED
REPORT_PROPOSED -> DISPUTED -> RESOLVED
FUNDED or DISPUTED -> REFUNDED after allowed timeout or resolution
```

Normal settlement requires both captain approvals over the same report hash.
The referee proposes the report but cannot approve their own fee release.

Each captain signs a domain-separated approval digest through WDK. The digest
includes the chain ID, MatchVault address, fixture ID, report hash, action,
captain-specific nonce, and signature deadline. The contract verifies the
signer and consumes the nonce before changing state. This prevents a signature
from being replayed across fixtures, contracts, networks, or actions. Any caller
may relay the two approvals because the recipient and amount were fixed when
the vault was funded.

The exceptional dispute path must be explicit and auditable. The organizer may
resolve after the configured window by choosing only one of two predetermined
outcomes: pay the fixed referee address or refund the fixed organizer address.
The resolution event includes a reason hash. No arbitrary recipient or amount
may be introduced after funding.

All money values use integer token base units. The contract must reject repeat
settlement, changed recipients, changed amounts, zero addresses, and signatures
from non-participants.

## 12. Data and State

The canonical domain entities are:

- Fixture
- Participant
- MatchEvent
- RuleCard
- ReportProposal
- Attestation
- Dispute
- SettlementReceipt
- ProofBundle

The P2P event log is the source of truth for match activity. The EVM contract is
the source of truth for funds. The public proof bundle is a derived artifact and
must never be treated as authoritative over either source.

## 13. Error Handling

### P2P Errors

- Offline peers continue writing locally and show unsynced status.
- Reconnection triggers replication and deterministic convergence.
- Conflicting corrections remain visible; they are not silently overwritten.
- Invalid events are quarantined with an inspectable reason.

### QVAC Errors

- Model download progress and model identity are visible.
- Load or inference failure returns a typed local error.
- Malformed model JSON is rejected and may be manually corrected.
- The app never falls back to a cloud endpoint.

### WDK and RPC Errors

- Fee estimates and network identity appear before signing.
- Unknown or wrong networks block settlement.
- Broadcast timeouts are reconciled by transaction hash before retrying.
- A durable idempotency record prevents a lost response from causing a second
  payment attempt.

### Contract Errors

- Reverts are mapped to user-facing state-specific explanations.
- Settlement remains pending until a valid receipt is observed.
- A submitted transaction is not reported as confirmed until final receipt
  status is successful.

## 14. Security and Privacy

- Testnet is the default and only supported network for the hackathon build.
- The network and token contract are always visible in payment UI.
- Seed phrases and private keys are never logged, committed, exported to proof,
  or sent over P2P.
- Local secret persistence uses the operating system protected-storage path.
- IPC inputs are schema-validated and exposed through a narrow preload bridge.
- Invite secrets are treated as credentials and redacted from screenshots.
- Match event signatures are verified before reduction.
- Rule and AI output are advisory; humans approve every action.
- No cloud telemetry is enabled by default.
- Secret scanning runs before every public push and package build.

## 15. China and Financial-Risk Boundary

The represented nation is China, but the product must not claim regulatory
approval or availability as a financial service in mainland China.

Risk controls:

- No betting, wagering, token issuance, exchange, custody, or fiat conversion.
- Testnet-only settlement in the submitted build.
- No claim that test tokens have monetary value.
- No advertising of RMB conversion or exchange access.
- Prize wallet and any real USDt handling remain a separate post-award KYC and
  legal-compliance decision.

## 16. Testing Strategy

### Domain Unit Tests

- Event schema and role authorization.
- Deterministic ordering and canonical serialization.
- Report hash equality across event insertion orders.
- Correction and dispute transitions.
- Integer token amount conversion and display.

### Contract Tests

- Funding, proposal, dual approval, settlement, dispute, resolution, and refund.
- Property tests for conservation of funds and single settlement.
- Adversarial tests for replay, recipient changes, amount changes, forged
  signatures, and reentrancy.
- ABI-surface check for unintended withdrawal paths.

### P2P Integration Tests

- Two and three local peers converge from independent storage directories.
- Peers converge after offline writes and restart.
- Duplicate delivery is idempotent.
- Invalid signatures never enter the materialized view.

### QVAC Verification

- SDK doctor and package/version evidence.
- Real local model load and completion smoke test.
- Strict JSON validation with malformed-output tests.
- Local rule-card retrieval evidence.
- A runtime assertion that no cloud AI environment variable or endpoint is
  accepted by the QVAC adapter.

### WDK Verification

- Ephemeral wallet derivation and message-sign/verify smoke test.
- Balance and fee read on Sepolia.
- Real testnet funding and settlement receipts when tokens are available.
- No transaction is counted as proof unless its hash and receipt validate.

### UI and Release Tests

- Renderer component tests for all state transitions.
- Playwright coverage of fixture creation, live event entry, report approval,
  dispute, and proof export.
- Visual checks at desktop and narrow mobile-like widths.
- Packaged-launch smoke test to catch missing prompts, rule cards, native
  modules, or model configuration.

## 17. Evidence and Claim Discipline

The repository will maintain one generated proof manifest as the source of
truth for submission claims. It records:

- public commit SHA
- dependency versions
- test results
- QVAC model and local inference proof
- Pears multi-peer convergence proof
- contract address
- token address
- transaction hashes and receipt status
- demo video and public site URLs

Only hashes matching the expected transaction format and returning a successful
receipt may count as live on-chain proof. Mock, pending, malformed, reverted, or
unverified hashes must be labeled and excluded from totals.

## 18. User Experience Direction

The interface should feel like a quiet match official's console rather than a
crypto dashboard. The first screen is the actual fixture workspace, not a
marketing landing page.

Visual direction:

- White and near-black operational surfaces.
- Pitch green for live/confirmed state.
- Referee yellow and red only for card and warning semantics.
- Compact typography and dense event chronology.
- Clear role labels and network status.
- No gradients, decorative crypto imagery, or oversized hero copy.
- Mobile-width controls remain stable and thumb-friendly.

Required screens:

- Fixture setup and funding.
- Join room.
- Live match console.
- Incident draft and rule-card review.
- Full-time report comparison.
- Captain acceptance or dispute.
- Settlement status.
- Public evidence view.

## 19. Delivery Artifacts

- Public Apache-2.0 GitHub repository.
- Complete README and quick-start.
- Architecture and trust-boundary diagram.
- Dependency and third-party disclosure.
- Security and limitations document.
- Contract source and testnet deployment record.
- QVAC, Pears, and WDK verification scripts.
- Static public evidence site.
- Product logo and submission images generated specifically for MatchSeal.
- Demo script, subtitles, voiceover, and final video under three minutes.
- DoraHacks field-by-field submission draft with Markdown images.
- Reviewer handoff manual and versioned review reports.
- Final packaged archive for teammate inspection.

## 20. Review Workflow

Code review is mandatory after every implementation batch:

1. Write a failing test before a feature or bug fix where practical.
2. Implement the smallest passing change.
3. Run focused tests, typecheck, lint, and build checks.
4. Invoke a dedicated code-reviewer agent on the changed files.
5. Evaluate each finding, fix accepted findings, and rerun verification.
6. Record the review result in a versioned Markdown report.

After local implementation and local review are complete:

1. Send the competition URL, rules summary, repository path, proof links, and
   reviewer manual to the existing Codex session named `黑客松reviewer`.
2. Instruct that reviewer to inspect the competition first and then review the
   project for blockers and score-affecting defects.
3. Instruct the reviewer to send a structured verdict back to this session.
4. Evaluate and implement valid findings.
5. Re-run tests and local code review after every fix.
6. Return the revised project to the reviewer.
7. Repeat until the reviewer verdict is `ready to submit` with no blocker or
   high-severity finding.

## 21. Build Sequence

1. Repository, quality gates, schemas, and deterministic domain core.
2. MatchVault contract and adversarial tests.
3. Pears multi-peer event replication and convergence harness.
4. WDK wallet and testnet transaction adapter.
5. QVAC local inference and rule-card retrieval adapter.
6. Desktop renderer and complete match workflow.
7. Proof exporter and public evidence site.
8. Testnet deployment and golden-path receipts.
9. Visual QA, packaging, documentation, and demo production.
10. Local review and external reviewer loop.

## 22. Acceptance Criteria

The project is not ready to submit until all of the following are true:

- A judge can run the app from documented commands.
- At least two independent peers replicate a real fixture event log.
- A real QVAC model produces a validated local output with no cloud AI.
- A WDK-controlled wallet signs and submits the demonstrated testnet flow.
- MatchVault is deployed and the golden path has verifiable successful receipts.
- The final report hash is identical across participating peers.
- All automated checks pass from a clean checkout.
- The packaged launch includes all required prompts, rule cards, configs, and
  native runtime dependencies.
- Public claims exactly match the proof manifest.
- The demo is under three minutes and shows the running project.
- The repository, demo, evidence site, and DoraHacks draft are publicly
  reachable.
- No secret is present in tracked files, release artifacts, or proof output.
- The external reviewer returns `ready to submit` with no blocker or high issue.

## 23. Open Items Before Submission

- Confirm the entrant's real team location for the DoraHacks form.
- Confirm whether any additional eligible human teammate will be added.
- Select the final public RPC and test USDt contract after runtime validation.
- Verify final project name availability before publishing the repository.
- Replace all placeholder links only after public deployment succeeds.

## 24. Primary References

- Hackathon: https://dorahacks.io/hackathon/tether-developers-cup/detail
- Existing BUIDLs: https://dorahacks.io/hackathon/tether-developers-cup/buidl
- Formal participation guide:
  https://docs.google.com/document/d/1F11bAFYqVfuFmAqTEdQrhAZ8EnE76xL_-8XNkgj5r3A/edit
- Terms:
  https://drive.google.com/file/d/1Pus59cd9Mg7QCzaM_vbU-Xq-w5-A9HgI/view
- QVAC SDK: https://docs.qvac.tether.io/introduction/
- QVAC quickstart: https://docs.qvac.tether.io/quickstart/
- Pears building blocks: https://docs.pears.com/reference/#building-blocks
- WDK documentation: https://docs.wallet.tether.io/
