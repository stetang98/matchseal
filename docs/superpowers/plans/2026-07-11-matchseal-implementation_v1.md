# MatchSeal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and publicly prove an offline-first, peer-verified grassroots football match record with local QVAC assistance and WDK-controlled Sepolia settlement.

**Architecture:** A TypeScript npm workspace separates deterministic match logic, Holepunch/Pears replication, QVAC inference, WDK wallet operations, proof generation, and an Electron desktop UI. A Foundry project contains the minimal MatchVault contract. The desktop main process owns native integrations and exposes a narrow validated IPC surface to the React renderer; a separate static site renders only sanitized proof data.

**Tech Stack:** Node.js >=22.17, TypeScript 5.9, React 19, Electron 43, electron-vite 5, Vitest 4, Zod 4, Holepunch Autobase/Corestore/Hyperbee/Hyperswarm, QVAC SDK 0.14.1, Tether WDK beta.14 plus EVM wallet beta.15, Solidity 0.8.28, Foundry 1.7, OpenZeppelin 5.6, viem 2.55, Playwright 1.61, Apache-2.0.

## Global Constraints

- The submitted repository is public and Apache-2.0 licensed.
- The represented nation is China; team location remains truthful and separate.
- The product is football-specific and contains no betting, odds, token issuance, investment, fiat conversion, or mainnet flow.
- QVAC is the only AI runtime. No OpenAI, Anthropic, hosted embeddings, or cloud fallback is accepted.
- All application networking uses Pears/Holepunch components; WebRTC is not introduced.
- WDK owns wallet derivation, message signing, fee/balance reads, and transaction submission for every claimed wallet flow.
- The submitted build is Sepolia/test-token only and displays the active network and contract addresses.
- Every amount is represented as an integer in token base units.
- Human confirmation is required before an AI draft becomes a match event or an on-chain action.
- A tracked proof manifest is the only source of truth for public evidence counts and links.
- Every implementation task ends with focused verification and a dedicated code-reviewer pass; accepted findings are fixed before the next task.
- No secrets, seeds, invite keys, or private evidence may enter git, logs, screenshots, proof output, or release archives.
- The effective engineering deadline is 2026-07-14 18:59 America/New_York.

---

## Planned File Structure

```text
matchseal/
  .github/workflows/ci.yml              public CI gates
  apps/desktop/                          Electron application
    electron.vite.config.ts              main/preload/renderer build
    src/main/                             native service composition and IPC
    src/preload/                          narrow typed browser bridge
    src/renderer/                         React fixture workspace
  contracts/
    foundry.toml                          Solidity compiler/test config
    src/MatchVault.sol                    fixed-recipient settlement vault
    src/MockUSDT.sol                      open-mint Sepolia demo token
    test/MatchVault.t.sol                 unit/property/adversarial tests
    script/Deploy.s.sol                   deterministic deployment script
  packages/domain/                       pure deterministic football domain
  packages/p2p/                          Autobase/Hyperbee/Hyperswarm room
  packages/qvac/                         local-only QVAC adapter and rules
  packages/wallet/                       WDK EVM adapter and vault client
  packages/proof/                        proof schema, validation, exporter
  site/                                  static public evidence experience
  scripts/                               smoke, release, proof, secret checks
  ops/                                   deployment and submission runbooks
  docs/                                  architecture, security, review reports
  proof/manifest.json                    sanitized evidence source of truth
  package.json                           workspace commands and version floors
  tsconfig.base.json                     strict shared TypeScript options
  vitest.config.ts                       Vitest 4 project discovery
```

## Task 1: Workspace and Quality Gates

**Files:**
- Create: `package.json`
- Create: `package-lock.json`
- Create: `.gitignore`
- Create: `.nvmrc`
- Create: `LICENSE`
- Create: `tsconfig.base.json`
- Create: `tsconfig.json`
- Create: `vitest.config.ts`
- Create: `scripts/check-runtime.mjs`
- Create: `scripts/secret-scan.mjs`
- Create: `tests/workspace.test.ts`

**Interfaces:**
- Consumes: approved design specification only.
- Produces: root commands `test`, `typecheck`, `build`, `check`, `review:secrets`; workspace aliases under `@matchseal/*`.

- [ ] **Step 1: Create the minimal workspace manifest and install the pinned toolchain**

```json
{
  "name": "matchseal",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "license": "Apache-2.0",
  "engines": { "node": ">=22.17.0" },
  "workspaces": ["apps/*", "packages/*", "site"],
  "scripts": {
    "test": "vitest run",
    "typecheck": "tsc -b --pretty false",
    "build": "npm run typecheck",
    "check:runtime": "node scripts/check-runtime.mjs",
    "review:secrets": "node scripts/secret-scan.mjs",
    "check": "npm run check:runtime && npm run test && npm run typecheck && npm run review:secrets"
  },
  "devDependencies": {
    "@types/node": "24.10.4",
    "typescript": "5.9.3",
    "vitest": "4.1.10"
  },
  "dependencies": { "zod": "4.4.3" }
}
```

Run: `npm install`
Expected: lockfile created; audit result recorded but not silently ignored.

- [ ] **Step 2: Write the failing workspace contract test**

```ts
// tests/workspace.test.ts
import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

describe('workspace contract', () => {
  it('pins Apache-2.0 and the QVAC Node floor', async () => {
    const pkg = JSON.parse(await readFile('package.json', 'utf8'))
    expect(pkg.license).toBe('Apache-2.0')
    expect(pkg.engines.node).toBe('>=22.17.0')
    expect(await readFile('LICENSE', 'utf8')).toContain('Apache License')
  })
})
```

- [ ] **Step 3: Run the test to confirm the missing license failure**

Run: `npm test -- tests/workspace.test.ts`
Expected: FAIL because `LICENSE` does not exist.

- [ ] **Step 4: Add Apache-2.0, strict TypeScript, runtime check, and ignores**

`scripts/check-runtime.mjs` must parse `process.versions.node`, fail below
22.17.0, fail on unsupported platforms, and print one machine-readable JSON
object. `scripts/secret-scan.mjs` scans `git ls-files` content and filenames for
private keys, seed phrases, API-key assignments, `.env` files, and wallet
material while allowing documented fake test fixtures. `.gitignore` must cover
node modules, build output, native bundles,
Foundry output, local peer storage, model caches, `.env*` except
`.env.example`, recordings, and wallet material.

- [ ] **Step 5: Verify the foundation**

Run: `npm run check:runtime && npm test -- tests/workspace.test.ts && npm run typecheck`
Expected: all commands exit 0.

- [ ] **Step 6: Run mandatory review and commit**

Review scope: root configuration, secret exclusions, runtime floor, dependency
pinning, and cross-platform assumptions. Fix accepted findings, repeat Step 5,
then commit:

```bash
git add package.json package-lock.json .gitignore .nvmrc LICENSE tsconfig.base.json tsconfig.json vitest.config.ts scripts/check-runtime.mjs scripts/secret-scan.mjs tests/workspace.test.ts
git commit -m "chore: establish MatchSeal workspace gates"
```

## Task 2: Canonical Match Events and Report Hashing

**Files:**
- Create: `packages/domain/package.json`
- Create: `packages/domain/tsconfig.json`
- Create: `packages/domain/src/events.ts`
- Create: `packages/domain/src/canonical.ts`
- Create: `packages/domain/src/report.ts`
- Create: `packages/domain/src/index.ts`
- Create: `packages/domain/test/report.test.ts`

**Interfaces:**
- Consumes: Zod 4 and Node SHA-256.
- Produces: `MatchEventSchema`, `MatchEvent`, `canonicalizeEvents(events)`, `buildMatchReport(fixture, events)`, `computeReportHash(report)`.

- [ ] **Step 1: Write the failing canonicalization tests**

```ts
import { describe, expect, it } from 'vitest'
import { buildMatchReport, canonicalizeEvents, computeReportHash } from '../src/index.js'

it('produces the same hash for equivalent insertion orders', () => {
  const events = [goal('b', 11, 'away'), goal('a', 7, 'home')]
  const first = buildMatchReport(fixture(), events)
  const second = buildMatchReport(fixture(), [...events].reverse())
  expect(canonicalizeEvents(events).map((e) => e.eventId)).toEqual(['a', 'b'])
  expect(computeReportHash(first)).toBe(computeReportHash(second))
})

it('rejects floating-point token amounts', () => {
  expect(() => fixture({ refereeFeeUnits: 12.5 })).toThrow()
})
```

- [ ] **Step 2: Run the tests and observe missing exports**

Run: `npm test -- packages/domain/test/report.test.ts`
Expected: FAIL because `../src/index.js` and functions do not exist.

- [ ] **Step 3: Implement exact schemas and stable JSON serialization**

`events.ts` defines role, event-type, fixture, and payload discriminated unions.
`canonical.ts` recursively sorts object keys, preserves array order, removes no
fields, rejects `undefined`, `NaN`, `Infinity`, floats in integer-only fields,
and returns UTF-8 bytes. Events sort by `lamportTime`, lowercase
`writerPublicKey`, and `eventId`.

```ts
export function canonicalizeEvents(events: readonly MatchEvent[]): MatchEvent[] {
  return events.map((event) => MatchEventSchema.parse(event)).toSorted((a, b) =>
    a.lamportTime - b.lamportTime ||
    a.writerPublicKey.localeCompare(b.writerPublicKey) ||
    a.eventId.localeCompare(b.eventId)
  )
}

export function computeReportHash(report: MatchReport): `0x${string}` {
  return `0x${createHash('sha256').update(canonicalBytes(report)).digest('hex')}`
}
```

- [ ] **Step 4: Add score, card, incident, correction, and substitution cases**

Tests must assert deterministic score totals, chronological display order,
stable hash after JSON round-trip, and rejection of unknown event types.

- [ ] **Step 5: Verify, review, and commit**

Run: `npm test -- packages/domain && npm run typecheck`
Expected: all domain tests pass with zero type errors.

Reviewer focus: canonicalization ambiguity, hash instability, Zod coercion,
integer safety, and malformed payload acceptance. Fix, rerun, and commit:

```bash
git add packages/domain
git commit -m "feat: add canonical football match reports"
```

## Task 3: Role Authorization, Corrections, and Fixture State

**Files:**
- Create: `packages/domain/src/reducer.ts`
- Create: `packages/domain/src/policy.ts`
- Create: `packages/domain/src/attestations.ts`
- Modify: `packages/domain/package.json`
- Modify: `packages/domain/src/index.ts`
- Create: `packages/domain/test/reducer.test.ts`
- Create: `packages/domain/test/attestations.test.ts`

**Interfaces:**
- Consumes: canonical events from Task 2.
- Produces: `reduceFixture(events)`, `validateEventForRole(event, state)`, `deriveSettlementReadiness(state)`, `approvalDigest(input)`.

- [ ] **Step 1: Write failing state-transition tests**

```ts
it('prevents a captain from issuing a red card', () => {
  const event = matchEvent({ writerRole: 'homeCaptain', eventType: 'redCard' })
  expect(() => validateEventForRole(event, emptyFixtureState())).toThrow('ROLE_FORBIDDEN')
})

it('requires both captains to accept one report hash', () => {
  const state = reduceFixture([proposal(HASH), acceptance('home', HASH), acceptance('away', HASH)])
  expect(deriveSettlementReadiness(state)).toEqual({ ready: true, reportHash: HASH })
})

it('never hides the event corrected by a later event', () => {
  const state = reduceFixture([goal('g1'), correction('c1', 'g1')])
  expect(state.timeline.map((e) => e.eventId)).toEqual(['g1', 'c1'])
})
```

- [ ] **Step 2: Run and confirm missing reducer failures**

Run: `npm test -- packages/domain/test/reducer.test.ts packages/domain/test/attestations.test.ts`
Expected: FAIL on missing functions.

- [ ] **Step 3: Implement the pure reducer and policy matrix**

Referee-only events: kickoff, fullTime, goal, card, substitution, reportProposal.
Captain events: correctionRequest, reportAcceptance, reportDispute. Organizer
events: fixtureCreated, fixtureFunded, disputeResolution, settlementReceipt.
All participants may append an incident note, but only the referee may promote
one to an official incident.

- [ ] **Step 4: Implement domain-separated approval digests**

Add `viem@2.55.0` to `@matchseal/domain`; only its pure ABI/hash helpers are
used here. No provider, signer, or RPC client belongs in the domain package.

```ts
export interface ApprovalDigestInput {
  chainId: bigint
  vaultAddress: `0x${string}`
  fixtureId: `0x${string}`
  reportHash: `0x${string}`
  action: 'ACCEPT_REPORT'
  nonce: bigint
  deadline: bigint
}

export function approvalDigest(input: ApprovalDigestInput): `0x${string}` {
  return keccak256(encodeAbiParameters(APPROVAL_FIELDS, [
    input.chainId, input.vaultAddress, input.fixtureId, input.reportHash,
    input.action, input.nonce, input.deadline
  ]))
}
```

- [ ] **Step 5: Verify, review, and commit**

Run: `npm test -- packages/domain && npm run typecheck`
Reviewer focus: unauthorized transitions, dispute overwrite, acceptance of two
different hashes, replay fields, and missing audit history. Fix and commit:

```bash
git add packages/domain
git commit -m "feat: enforce match report approval policy"
```

## Task 4: MatchVault Contract

**Files:**
- Create: `contracts/foundry.toml`
- Create: `contracts/src/MatchVault.sol`
- Create: `contracts/src/MockUSDT.sol`
- Create: `contracts/test/MatchVault.t.sol`
- Create: `contracts/script/Deploy.s.sol`
- Create: `contracts/remappings.txt`
- Create: `packages/wallet/src/generated/MatchVault.json`

**Interfaces:**
- Consumes: approval digest field order from Task 3.
- Produces: `fund()`, `proposeReport(bytes32)`, `settle(Approval,Approval)`, `openDispute(bytes32)`, `resolveDispute(bool,bytes32)`, `refund()` and emitted evidence events.

- [ ] **Step 1: Initialize Foundry dependencies and write failing tests**

Run: `cd contracts && forge install OpenZeppelin/openzeppelin-contracts@v5.6.1 --no-git`

```solidity
function test_settles_only_after_both_captains_sign_same_report() public {
    vault.fund();
    vm.prank(referee);
    vault.proposeReport(REPORT_HASH);
    (bytes memory homeSig, bytes memory awaySig) = signBoth(REPORT_HASH);
    vault.settle(homeSig, awaySig, deadline);
    assertEq(token.balanceOf(referee), FEE);
    assertTrue(vault.settled());
}

function test_referee_cannot_approve_own_fee() public {
    vault.fund();
    vm.prank(referee);
    vault.proposeReport(REPORT_HASH);
    bytes memory refereeSig = sign(refereeKey, vault.approvalDigest(homeCaptain, REPORT_HASH, deadline));
    vm.expectRevert(MatchVault.InvalidCaptain.selector);
    vault.settle(refereeSig, refereeSig, deadline);
}
```

- [ ] **Step 2: Run and confirm compilation failure**

Run: `cd contracts && forge test -vvv`
Expected: FAIL because MatchVault and MockUSDT do not exist.

- [ ] **Step 3: Implement the minimal fixed-recipient vault**

Use `SafeERC20`, `ECDSA`, and `ReentrancyGuard`. Constructor inputs are token,
organizer, referee, both captains, fixture ID, fee, and dispute deadline. No
method may alter token, recipient, fee, captains, or organizer after deployment.
The only token exits are fixed referee payment and fixed organizer refund.

- [ ] **Step 4: Add adversarial and invariant coverage**

Tests must cover duplicate settlement, wrong report, wrong chain/domain,
expired signatures, reused nonces, reversed captain signatures, zero address,
fee-on-transfer mismatch, reentrant token callback, refund before timeout,
organizer resolution before dispute deadline, and conservation of funds.

- [ ] **Step 5: Add deployment script and ABI export**

`Deploy.s.sol` reads only public configuration plus a deployment private key
from the process environment. The key is never written. A script exports ABI
and bytecode to `packages/wallet/src/generated/MatchVault.json` mechanically.

- [ ] **Step 6: Verify, security-review, and commit**

Run: `cd contracts && forge fmt --check && forge test -vvv && forge coverage`
Expected: all tests pass; branch gaps are documented before acceptance.

Use both code-reviewer and security-reviewer. Fix every blocker/high finding,
rerun all commands, then commit:

```bash
git add contracts packages/wallet/src/generated/MatchVault.json
git commit -m "feat: add fixed-recipient MatchVault escrow"
```

## Task 5: Proof Manifest and Claim Validation

**Files:**
- Create: `packages/proof/package.json`
- Create: `packages/proof/tsconfig.json`
- Create: `packages/proof/src/schema.ts`
- Create: `packages/proof/src/validate.ts`
- Create: `packages/proof/src/export.ts`
- Create: `packages/proof/src/index.ts`
- Create: `packages/proof/test/validate.test.ts`
- Create: `proof/manifest.json`

**Interfaces:**
- Consumes: domain report hash and EVM receipt data.
- Produces: `ProofManifestSchema`, `validateReceiptEvidence(client,evidence)`, `exportPublicProof(input)`, `summarizeProof(manifest)`.

- [ ] **Step 1: Write failing truthfulness tests**

```ts
it('does not count malformed, pending, or reverted hashes', async () => {
  const result = await validateReceiptEvidence(fakeClient({ status: 'reverted' }), {
    chainId: 11155111, txHash: `0x${'1'.repeat(64)}`
  })
  expect(result.verified).toBe(false)
  expect(result.reason).toBe('REVERTED_RECEIPT')
})

it('redacts room and wallet secrets from public output', () => {
  const output = exportPublicProof(privateFixture())
  expect(JSON.stringify(output)).not.toMatch(/seed|inviteSecret|privateKey/i)
})
```

- [ ] **Step 2: Run and confirm missing module failures**

Run: `npm test -- packages/proof/test/validate.test.ts`

- [ ] **Step 3: Implement strict schemas and receipt verification**

Receipt hashes must match `^0x[a-fA-F0-9]{64}$`, chain ID must be Sepolia,
receipt status must be success, and contract address/code must match the proof
manifest. `manifest.json` begins with zero verified receipts and explicit
`pending` fields; no sample hash resembles shipped evidence.

- [ ] **Step 4: Verify, review, and commit**

Run: `npm test -- packages/proof && npm run typecheck`
Reviewer focus: false positives, stale proof totals, secret leakage, and
conflicting sources of truth. Fix and commit:

```bash
git add packages/proof proof/manifest.json
git commit -m "feat: add evidence manifest validation"
```

## Task 6: Pears Multi-Writer Match Room

**Files:**
- Create: `packages/p2p/package.json`
- Create: `packages/p2p/tsconfig.json`
- Create: `packages/p2p/src/room.ts`
- Create: `packages/p2p/src/view.ts`
- Create: `packages/p2p/src/invite.ts`
- Create: `packages/p2p/src/types.d.ts`
- Create: `packages/p2p/src/index.ts`
- Create: `packages/p2p/test/convergence.test.ts`
- Create: `scripts/p2p-verify.mjs`
- Modify: `package.json`

**Interfaces:**
- Consumes: `MatchEventSchema`, `reduceFixture`, and fixture invitations.
- Produces: `MatchRoom.create(options)`, `MatchRoom.join(options)`, `append(event)`, `snapshot()`, `waitForConvergence(expectedHash)`, `close()`.

- [ ] **Step 1: Install exact Holepunch packages and write the failing two-peer test**

Install: `autobase@7.28.1`, `corestore@7.11.0`, `hyperbee@2.27.3`,
`hyperswarm@4.17.0`, `compact-encoding`, and the matching type shims.

```ts
it('converges after independent offline writes', async () => {
  const host = await MatchRoom.create({ storage: dir('host'), fixture: fixture() })
  const guest = await MatchRoom.join({ storage: dir('guest'), invite: host.invite })
  await disconnect(host, guest)
  await host.append(goalEvent('g-home'))
  await guest.append(incidentEvent('i-away'))
  await reconnect(host, guest)
  const [a, b] = await Promise.all([
    host.waitForConvergence(2), guest.waitForConvergence(2)
  ])
  expect(a.reportHash).toBe(b.reportHash)
})
```

The test file implements `disconnect()` by closing each peer's swarm while
leaving Corestore open, and `reconnect()` by creating fresh swarms joined to the
same Autobase discovery key. These helpers contain no fake transport.

- [ ] **Step 2: Run and confirm missing MatchRoom failure**

Run: `npm test -- packages/p2p/test/convergence.test.ts`

- [ ] **Step 3: Implement Autobase view and writer admission**

Use a Corestore per peer, Autobase with JSON value encoding, a Hyperbee-derived
view, and Hyperswarm joined on `base.discoveryKey`. The host appends a
writer-admission command after validating the guest invite proof. The apply
handler validates every event with `MatchEventSchema` and writes only derived
state into the passed view; it must not mutate external state.

```ts
swarm.on('connection', (connection) => store.replicate(connection))
const discovery = swarm.join(base.discoveryKey, { server: true, client: true })
await discovery.flushed()
```

- [ ] **Step 4: Add restart, duplicate, invalid-signature, and three-peer tests**

The harness must use separate storage directories and separate writer keys.
After restart, every peer must derive the same report hash and preserve all
audited corrections. Invalid role/signature events remain quarantined.

- [ ] **Step 5: Verify, review, and commit**

Run: `npm test -- packages/p2p && node scripts/p2p-verify.mjs`
Expected: the script prints two peer IDs, event count, identical report hashes,
and `converged: true`.

Reviewer focus: unauthorized writer admission, invite leakage, non-determinism,
resource cleanup, hangs, and false convergence. Fix and commit:

```bash
git add packages/p2p scripts/p2p-verify.mjs
git commit -m "feat: replicate signed match logs over Pears"
```

## Task 7: QVAC Local Incident Assistant

**Files:**
- Create: `packages/qvac/package.json`
- Create: `packages/qvac/tsconfig.json`
- Create: `packages/qvac/src/assistant.ts`
- Create: `packages/qvac/src/model.ts`
- Create: `packages/qvac/src/prompt.ts`
- Create: `packages/qvac/src/rules.ts`
- Create: `packages/qvac/src/index.ts`
- Create: `packages/qvac/rules/en/*.md`
- Create: `packages/qvac/test/assistant.test.ts`
- Create: `scripts/qvac-smoke.mjs`
- Create: `qvac.config.json`
- Modify: `package.json`

**Interfaces:**
- Consumes: free-text incident notes and project-authored rule cards.
- Produces: `LocalIncidentAssistant.load()`, `draftIncident(input)`, `retrieveRuleCards(query)`, `status()`, `close()`.

- [ ] **Step 1: Install QVAC 0.14.1 and write schema-first failing tests**

```ts
it('rejects malformed model output instead of inventing a fallback', async () => {
  const assistant = new LocalIncidentAssistant({ runtime: fakeRuntime('{bad json') })
  await expect(assistant.draftIncident(note())).rejects.toMatchObject({
    code: 'QVAC_INVALID_OUTPUT'
  })
})

it('always marks AI drafts for human review', async () => {
  const draft = await assistantWith(validModelJson()).draftIncident(note())
  expect(draft.needsHumanReview).toBe(true)
})
```

- [ ] **Step 2: Run tests and confirm missing adapter failure**

Run: `npm test -- packages/qvac/test/assistant.test.ts`

- [ ] **Step 3: Implement an injectable runtime and strict local adapter**

The production runtime imports `loadModel`, `completion`, `unloadModel`, and
`QWEN3_600M_INST_Q4` from `@qvac/sdk`. It records model ID and timing but never
captures note content in logs. The completion prompt demands one JSON object;
Zod validates it and forcibly sets `needsHumanReview: true`.

- [ ] **Step 4: Implement local rule-card retrieval**

Start with deterministic lexical retrieval over project-authored cards so the
MVP remains usable before embeddings load. Add a separately labeled QVAC
embedding/RAG path only after a real SDK smoke passes. The UI must distinguish
`local-rule-search` from `qvac-rag`; it may not relabel lexical results as AI.

- [ ] **Step 5: Run real QVAC smoke on the host machine**

Run: `node scripts/qvac-smoke.mjs`
Expected: model download/load progress, one valid incident JSON object, model
constant/version, no network request after model caching except registry asset
retrieval, and clean unload. Capture sanitized output in proof artifacts.

- [ ] **Step 6: Verify, review, and commit**

Run: `npm test -- packages/qvac && npm run typecheck && node scripts/qvac-smoke.mjs --cached`
Reviewer focus: hidden cloud fallback, prompt injection, malformed JSON,
unbounded output, model lifecycle leaks, and dishonest capability labels.

```bash
git add packages/qvac scripts/qvac-smoke.mjs qvac.config.json
git commit -m "feat: add local QVAC incident drafting"
```

## Task 8: WDK Wallet and MatchVault Client

**Files:**
- Create: `packages/wallet/package.json`
- Create: `packages/wallet/tsconfig.json`
- Create: `packages/wallet/src/wdk.ts`
- Create: `packages/wallet/src/vault.ts`
- Create: `packages/wallet/src/network.ts`
- Create: `packages/wallet/src/index.ts`
- Create: `packages/wallet/test/wallet.test.ts`
- Create: `scripts/wdk-smoke.mjs`
- Modify: `package.json`

**Interfaces:**
- Consumes: MatchVault ABI, Sepolia configuration, and approval digest.
- Produces: `MatchSealWallet.create(config)`, `address()`, `signApproval(input)`, `readBalance()`, `estimateVaultAction(action)`, `sendVaultAction(action)`, `waitForReceipt(hash)`.

- [ ] **Step 1: Install WDK packages and write failing adapter tests**

Install `@tetherto/wdk@1.0.0-beta.14`,
`@tetherto/wdk-wallet-evm@1.0.0-beta.15`, and `viem@2.55.0`.

```ts
it('blocks every non-Sepolia transaction', async () => {
  const wallet = MatchSealWallet.create({ chainId: 1, seedPhrase: TEST_SEED })
  await expect(wallet.sendVaultAction(action())).rejects.toMatchObject({
    code: 'UNSUPPORTED_NETWORK'
  })
})

it('never returns a seed from serializable status', () => {
  expect(JSON.stringify(wallet.status())).not.toContain(TEST_SEED)
})
```

- [ ] **Step 2: Run and confirm missing adapter failure**

Run: `npm test -- packages/wallet/test/wallet.test.ts`

- [ ] **Step 3: Implement WDK-owned wallet operations**

Instantiate the WDK EVM manager with the seed and Sepolia RPC. Use WDK account
methods for address, message signing, balance/fee reads, and transaction
broadcast. Viem may encode ABI calls and independently verify receipts, but it
must never sign or send the claimed WDK flow.

- [ ] **Step 4: Add wrong-chain, fee-cap, timeout, and retry reconciliation**

Every action validates chain ID, contract bytecode, token address, fixed
recipient, and integer amount before signing. Broadcast timeout first queries
the known transaction hash; it never blindly resends.

- [ ] **Step 5: Run WDK smoke without moving funds**

Run: `node scripts/wdk-smoke.mjs`
Expected: ephemeral address, Sepolia balance, fee estimate or explicit faucet
warning, signed-and-verified domain message, no seed output, and no broadcast.

- [ ] **Step 6: Verify, review, and commit**

Run: `npm test -- packages/wallet && npm run typecheck && node scripts/wdk-smoke.mjs`
Reviewer focus: raw-signer bypass, seed exposure, wrong chain, fee units,
double-send, receipt status, and beta API assumptions.

```bash
git add packages/wallet scripts/wdk-smoke.mjs
git commit -m "feat: integrate WDK self-custodial settlement"
```

## Task 9: Desktop Service Composition and IPC

**Files:**
- Create: `apps/desktop/package.json`
- Create: `apps/desktop/tsconfig.json`
- Create: `apps/desktop/electron.vite.config.ts`
- Create: `apps/desktop/src/main/index.ts`
- Create: `apps/desktop/src/main/services.ts`
- Create: `apps/desktop/src/main/ipc.ts`
- Create: `apps/desktop/src/preload/index.ts`
- Create: `apps/desktop/src/preload/index.d.ts`
- Create: `apps/desktop/test/ipc.test.ts`
- Modify: `package.json`

**Interfaces:**
- Consumes: domain, P2P, QVAC, wallet, and proof packages.
- Produces: `window.matchseal` methods for fixture, room, events, AI draft, report, wallet, settlement, and proof export.

- [ ] **Step 1: Write failing IPC allowlist tests**

```ts
it('exposes only named MatchSeal commands', () => {
  expect(Object.keys(preloadApi).toSorted()).toEqual([
    'acceptReport', 'appendEvent', 'createFixture', 'draftIncident',
    'exportProof', 'fundFixture', 'getSnapshot', 'joinFixture',
    'proposeReport', 'settleFixture', 'subscribe'
  ])
})

it('rejects unvalidated renderer payloads', async () => {
  await expect(invoke('matchseal:append-event', { eventType: '__proto__' }))
    .rejects.toThrow('INVALID_IPC_PAYLOAD')
})
```

- [ ] **Step 2: Run and confirm missing desktop package failure**

Run: `npm test -- apps/desktop/test/ipc.test.ts`

- [ ] **Step 3: Implement service lifecycle and schema-validated IPC**

Use `contextIsolation: true`, `nodeIntegration: false`, sandbox where native
modules permit, one preload bridge, and no generic `invoke(channel,payload)`
exposure. Main process owns QVAC, WDK, P2P, protected seed storage, and files.

- [ ] **Step 4: Add launch and shutdown tests**

Test that services close on app quit, repeated subscriptions are removed,
errors serialize without stacks/secrets, and missing rule/model assets produce
specific readiness states rather than blank UI.

- [ ] **Step 5: Verify, review, and commit**

Run: `npm test -- apps/desktop/test/ipc.test.ts && npm run typecheck`
Reviewer focus: Electron privilege boundary, IPC injection, secret exposure,
unhandled native errors, and lifecycle cleanup.

```bash
git add apps/desktop
git commit -m "feat: compose MatchSeal desktop services"
```

## Task 10: Match Official User Interface

**Files:**
- Create: `apps/desktop/src/renderer/index.html`
- Create: `apps/desktop/src/renderer/src/main.tsx`
- Create: `apps/desktop/src/renderer/src/App.tsx`
- Create: `apps/desktop/src/renderer/src/styles.css`
- Create: `apps/desktop/src/renderer/src/components/*.tsx`
- Create: `apps/desktop/src/renderer/src/state/useMatchSeal.ts`
- Create: `apps/desktop/src/renderer/src/test/App.test.tsx`
- Create: `apps/desktop/e2e/match-flow.spec.ts`
- Modify: `package.json`

**Interfaces:**
- Consumes: typed preload API from Task 9.
- Produces: fixture setup, live console, incident draft, report comparison, approvals, settlement, and proof export screens.

- [ ] **Step 1: Install renderer dependencies and write failing workflow test**

Install React 19.2.7, `lucide-react@1.24.0`, Testing Library, and Playwright
1.61.1. Do not add a second icon set or a component library.

```tsx
it('keeps settlement disabled until both captains accept', async () => {
  render(<App bridge={fixtureBridge({ homeAccepted: true, awayAccepted: false })} />)
  expect(await screen.findByRole('button', { name: /settle fee/i })).toBeDisabled()
  expect(screen.getByText(/1 of 2 captain approvals/i)).toBeVisible()
})
```

- [ ] **Step 2: Run and confirm missing UI failure**

Run: `npm test -- apps/desktop/src/renderer/src/test/App.test.tsx`

- [ ] **Step 3: Implement the full fixture workspace**

The default screen is the operational workspace. Use a stable three-column
desktop grid that becomes one column at narrow widths: match summary, event
timeline, and action inspector. Icons have tooltips; cards are limited to
repeated events or framed tools; sections themselves are unframed.

- [ ] **Step 4: Implement every state and failure surface**

Required visible states: no fixture, connecting, offline-unsynced, converged,
QVAC model absent/downloading/ready/error, wallet unfunded, funded, report
proposed, one approval, accepted, disputed, transaction pending, settled,
reverted, and proof exported.

- [ ] **Step 5: Run component, E2E, and visual checks**

Run: `npm test -- apps/desktop/src/renderer && npm run desktop:build && npm run desktop:e2e`
Capture 1440x900, 1280x720, 390x844, and 360x800 screenshots. Confirm no
overlap, clipping, layout shift, blank canvas, or inaccessible contrast.

- [ ] **Step 6: Review and commit**

Reviewer focus: disabled-state bypass, stale subscriptions, text overflow,
accessibility, and mismatch between displayed and canonical match state.

```bash
git add apps/desktop
git commit -m "feat: build the MatchSeal official console"
```

## Task 11: Public Evidence Site and Proof Export

**Files:**
- Create: `site/package.json`
- Create: `site/tsconfig.json`
- Create: `site/vite.config.ts`
- Create: `site/index.html`
- Create: `site/src/main.tsx`
- Create: `site/src/styles.css`
- Create: `site/src/proof.ts`
- Create: `site/test/proof-page.test.tsx`
- Create: `scripts/build-proof.mjs`
- Modify: `package.json`

**Interfaces:**
- Consumes: sanitized `proof/manifest.json` only.
- Produces: static `site/dist`, `proof.html`, architecture, test, P2P, QVAC, WDK, and contract evidence views.

- [ ] **Step 1: Write failing no-overclaim tests**

```tsx
it('shows zero live receipts when none verify', () => {
  render(<ProofPage manifest={manifest({ receipts: [] })} />)
  expect(screen.getByText('0 verified on-chain receipts')).toBeVisible()
  expect(screen.queryByText(/live settlement complete/i)).not.toBeInTheDocument()
})
```

- [ ] **Step 2: Run and confirm missing site failure**

Run: `npm test -- site/test/proof-page.test.tsx`

- [ ] **Step 3: Implement a source-backed static experience**

The first viewport shows MatchSeal, one literal sentence, product screenshot,
and proof status. Subsequent full-width sections cover the workflow, three
load-bearing Tether technologies, architecture, verified evidence, limitations,
and setup. No fake metrics or placeholder transaction hashes are rendered.

- [ ] **Step 4: Verify, review, and commit**

Run: `npm run proof:build && npm test -- site && npm run site:build`
Reviewer focus: proof drift, leaked secrets, fake live claims, broken URLs,
mobile layout, and build reproducibility.

```bash
git add site scripts/build-proof.mjs proof/manifest.json
git commit -m "feat: publish verifiable MatchSeal evidence"
```

## Task 12: Golden-Path Integration and Testnet Deployment

**Files:**
- Create: `scripts/golden-flow.mjs`
- Create: `scripts/verify-deployment.mjs`
- Create: `ops/testnet-deployment.md`
- Modify: `proof/manifest.json`
- Create: `artifacts/golden-flow/.gitkeep`
- Modify: `package.json`

**Interfaces:**
- Consumes: all runtime packages and MatchVault deployment.
- Produces: reproducible fixture creation, P2P event convergence, QVAC draft, report approval, WDK settlement, verified receipts, and updated proof manifest.

- [ ] **Step 1: Write the failing integration contract**

The test runs two local peer storage directories and a local Anvil chain first.
It asserts the final report hash from each peer equals the hash proposed to the
contract and that exactly one settlement receipt succeeds.

- [ ] **Step 2: Run locally and confirm missing orchestration failure**

Run: `npm run golden:local`
Expected: FAIL because `scripts/golden-flow.mjs` is absent.

- [ ] **Step 3: Implement the local golden flow**

The script creates organizer, referee, and captain wallets from ephemeral test
mnemonics, deploys contracts to Anvil, runs the P2P and QVAC workflow, signs
captain approvals through the WDK adapter, settles once, validates the receipt,
and deletes temporary secrets and peer storage in `finally`.

- [ ] **Step 4: Deploy to Sepolia with explicit human signing boundary**

Run the deployment only after a funded testnet key is available. Print every
address, fee, and token amount before the signing step. Never request or expose
the private key in chat or tracked files. Verify contract bytecode and source.

- [ ] **Step 5: Record only validated public proof**

Run: `node scripts/verify-deployment.mjs --update-proof`
Expected: contract code found, chain ID 11155111, token metadata matches,
receipts successful, report hash matches, manifest updated atomically.

- [ ] **Step 6: Full review and commit**

Run: `npm run check && cd contracts && forge test -vvv && cd .. && npm run golden:local`
Use code-reviewer and security-reviewer on orchestration and proof changes.

```bash
git add scripts/golden-flow.mjs scripts/verify-deployment.mjs ops/testnet-deployment.md proof/manifest.json artifacts/golden-flow/.gitkeep
git commit -m "feat: prove the MatchSeal golden flow"
```

## Task 13: CI, Documentation, Packaging, and Submission Assets

**Files:**
- Create: `.github/workflows/ci.yml`
- Create: `README.md`
- Create: `SECURITY.md`
- Create: `THIRD_PARTY_NOTICES.md`
- Create: `docs/ARCHITECTURE.md`
- Create: `docs/THREAT_MODEL.md`
- Create: `docs/LIMITATIONS.md`
- Create: `docs/REVIEWER_HANDOFF_v1.md`
- Create: `docs/reviews/CODE_REVIEW_REPORT_v1.md`
- Create: `ops/demo-script_v1.md`
- Create: `ops/submission-draft_v1.md`
- Create: `ops/submission-fields_v1.md`
- Modify: `scripts/secret-scan.mjs`
- Create: `scripts/package-review.mjs`
- Modify: `package.json`

**Interfaces:**
- Consumes: verified repository and proof manifest.
- Produces: clean-checkout instructions, CI evidence, reviewer archive, demo plan, and exact DoraHacks field copy.

- [ ] **Step 1: Write CI and clean-checkout smoke**

CI uses Node 24 and runs `npm ci`, `npm run check`, Foundry tests, site build,
desktop build, P2P verify, WDK non-broadcast smoke, and proof consistency. QVAC
model inference runs as a separate documented host proof when CI hardware or
model caching makes it impractical; CI still validates adapter and no-cloud
guards.

At this task, root `package.json` must define `build:all` as the desktop and
site production builds plus proof generation, and `check` must include all
package tests, TypeScript project references, Foundry formatting/tests, proof
consistency, and the strengthened tracked-file and release-archive secret scan.

- [ ] **Step 2: Write documentation from verified commands only**

README must include the exact one-command local start, model download behavior,
two-peer demo commands, testnet boundaries, public links, architecture, and
third-party disclosure. It must state which evidence is real, pending, or local.

- [ ] **Step 3: Generate the logo and screenshots**

Use image generation for the 480x480 logo and submission cover. Product
screenshots must come from the running app, not generated mockups. Store source
prompts and generation disclosure in `THIRD_PARTY_NOTICES.md`.

- [ ] **Step 4: Produce and verify the demo video**

The final YouTube Unlisted video is <=180 seconds and shows: problem in 10s,
two peers joining, offline event replication, QVAC local status and incident
draft, identical report hashes, captain approvals, WDK testnet settlement, and
public proof. Subtitles must be synchronized against the final audio waveform.

- [ ] **Step 5: Build the reviewer package**

`scripts/package-review.mjs` creates a versioned archive excluding `.git`,
node_modules, caches, peer storage, models, recordings, keys, and `.env`. It
includes commit SHA, checksum manifest, source, docs, tests, proof, and reviewer
instructions.

- [ ] **Step 6: Run final local code review and commit**

Run: `npm ci && npm run check && npm run build:all && git diff --check`
Then execute the package secret scan and open the archive listing. Record only
blocker/high findings and their disposition in `CODE_REVIEW_REPORT_v1.md`.

```bash
git add .github README.md SECURITY.md THIRD_PARTY_NOTICES.md docs ops scripts
git commit -m "docs: complete MatchSeal submission package"
```

## Task 14: Existing Reviewer Session Loop and Public Release

**Files:**
- Modify: `docs/REVIEWER_HANDOFF_v1.md`
- Create: `docs/reviews/EXTERNAL_REVIEW_REPORT_v1.md`
- Create further versioned reports only when findings change.
- Modify files identified by accepted reviewer findings.

**Interfaces:**
- Consumes: final local commit, public competition rules, proof links, demo link, and reviewer archive.
- Produces: reviewer verdict `ready to submit`, public GitHub main, public evidence site, release archive, and final DoraHacks submission package.

- [ ] **Step 1: Publish an honest public candidate**

Create `stetang98/matchseal`, push `main`, enable the evidence site, create a
release, and verify anonymous access to repository, raw demo assets, site,
proof page, and release archive.

- [ ] **Step 2: Send the complete handoff to `黑客松reviewer`**

The message must begin with the competition URL and instruct the reviewer to
read the detail page, formal rules, tracks, judging criteria, and existing
BUIDLs before reviewing code. It must include public commit SHA, local path,
run commands, proof links, demo link, and explicit no-overclaim boundaries.

- [ ] **Step 3: Require structured synchronization back to this session**

Reviewer response schema:

```text
MATCHSEAL_REVIEW_SYNC_FOR_CODEX
Verdict: blocked | revise | ready to submit
Blockers: ...
High: ...
Proof mismatches: ...
Required reruns: ...
Verified public commit: ...
```

- [ ] **Step 4: Evaluate and fix accepted findings**

For each finding, reproduce it first, add a failing regression test, implement
the smallest fix, run focused and full checks, invoke the local code-reviewer,
write the next versioned report, commit, push, and return the new SHA.

- [ ] **Step 5: Repeat until release gate is met**

Stop only when the reviewer returns `ready to submit` with no Blocker or High,
anonymous public links pass, the public SHA matches local `main`, all checks
pass from a clean checkout, the demo is <=180 seconds, and submission claims
match the proof manifest.

## Execution Mode

The user delegated implementation decisions and requested no routine approval
prompts. Use **Subagent-Driven Development** for bounded implementation tasks,
with the primary agent integrating changes and invoking a dedicated code
reviewer after every task. The existing `黑客松reviewer` session remains the
final independent gate and is not replaced by implementation subagents.
