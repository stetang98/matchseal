# Task 9 Report: Secure Desktop Workflows

Date: 2026-07-12
Baseline Task 9 commit: `aea0350`
Fix commit target: `fix: complete secure desktop workflows`
Scope: Task 9 only. No Task 10 UI work, wallet-internal rewrites, contract changes, QVAC package changes, or proof schema/manifest changes.

## Public Preload API

`window.matchseal` now exposes exactly these named methods:

1. `createProfile(payload)`
2. `getProfile(payload)`
3. `createFixture(payload)`
4. `createRoleInvite(payload)`
5. `joinFixture(payload)`
6. `appendEvent(payload)`
7. `getSnapshot(payload)`
8. `draftIncident(payload)`
9. `proposeReport(payload)`
10. `acceptReport(payload)`
11. `fundFixture(payload)`
12. `settleFixture(payload)`
13. `exportProof(payload)`
14. `subscribe(callback)`

There is still no generic `invoke`, `send`, channel router, path argument, calldata argument, ABI selector, or external-open primitive.

## What Changed

- Independent protected local role profiles:
  - each device stores only its own signing identity for a chosen role
  - public profile surface is bounded to `role`, `signingPublicKey`, and optional `walletAddress`
  - organizer fixture creation now consumes strict public profiles for referee/home/away and enforces pairwise distinct participant identities
  - organizer invite creation moved to an explicit named API

- Main-owned event drafting/signing:
  - renderer submits only strict `EventDraft`
  - main derives `eventId`, `createdAt`, `lamportTime`, and `previousEventHash`
  - `createFixture` auto-appends `fixtureCreated`
  - `fundFixture` appends `fixtureFunded` only after `waitForReceipt` confirms the returned hash
  - `settleFixture` appends `settlementReceipt` only after `waitForReceipt` confirms the returned hash

- Replicated approval evidence:
  - domain `reportAcceptance` is now backward-compatible and can carry bounded public EIP-712 approval evidence
  - captain approval signatures are embedded in replicated P2P events rather than private main-process memory
  - settlement reconstructs typed data from the P2P log, recovers the signer independently, verifies fixture/report/vault/chain/action/nonces/deadlines/captain addresses, and only then calls typed settle
  - desktop settlement now requires evidence-bearing acceptances even though domain reduction remains compatible with legacy acceptances

- Live proof export:
  - removed `userData/proof-source.json` dependency
  - proof source is assembled from the live fixture snapshot, computed report hash, convergence status, peer-ack evidence, QVAC smoke metadata, configured vault/token/runtime values, and receipt evidence that `waitForReceipt` actually verified
  - renderer still supplies no path; save location stays main-owned

- Transactional lifecycle:
  - desktop session allocation now builds new fixture sessions off to the side, swaps atomically, and tears old room-bound resources down in reverse order
  - close is retry-safe, shared, and terminal
  - methods after terminal close reject
  - wallet sends now have a durable encrypted protected-storage action journal

- Electron boundary hardening:
  - preload bundle no longer emits `require("@matchseal/...")` or `require("zod")`
  - IPC handlers are bound to the exact trusted `mainWindow.webContents` main frame
  - explicit subscription release channel added
  - permission request/check handlers default-deny
  - navigation, redirects, frame navigation, and `window.open` are denied outside the approved renderer target
  - preload transport errors reject with frozen plain public records only

## Files

- `apps/desktop/electron.vite.config.ts`
- `apps/desktop/package.json`
- `apps/desktop/tsconfig.json`
- `apps/desktop/src/main/index.ts`
- `apps/desktop/src/main/ipc.ts`
- `apps/desktop/src/main/production.ts`
- `apps/desktop/src/main/protected-storage.ts`
- `apps/desktop/src/main/service-manager.ts`
- `apps/desktop/src/main/window.ts`
- `apps/desktop/src/preload/api.ts`
- `apps/desktop/src/shared/contracts.ts`
- `apps/desktop/test/contracts.test.ts`
- `apps/desktop/test/ipc.test.ts`
- `apps/desktop/test/preload.test.ts`
- `apps/desktop/test/production.test.ts`
- `apps/desktop/test/service-handlers.test.ts`
- `apps/desktop/test/window.test.ts`
- `packages/domain/src/events.ts`
- `packages/domain/test/reducer.test.ts`
- `packages/p2p/test/security.test.ts`

## TDD Coverage

Focused desktop suite:

- `npm test --workspace @matchseal/desktop`
- Result: 8 files passed, 60 tests passed, 0 failed

New/expanded coverage includes:

- named profile creation/read and named invite creation
- strict event drafts and main-side signing
- receipt-gated `fixtureFunded` / `settlementReceipt`
- replicated approval evidence wiring
- settlement verification from P2P log evidence instead of private approval maps
- subscription release and trusted-sender enforcement
- payload depth/size/uint256 bounds
- preload plain-record error rejection
- permission default-deny and navigation denial
- protected profile persistence and durable action journal behavior

Shared-layer coverage touched by the Task 9 changes:

- `packages/domain/test/reducer.test.ts`
- `packages/p2p/test/security.test.ts`

## Verification

- `npm run check` pass 1:
  - runtime OK
  - 16 root test files / 402 tests passed
  - 8 desktop test files / 60 tests passed
  - typecheck passed
  - secret scan passed

- `npm run check` pass 2:
  - runtime OK
  - 16 root test files / 402 tests passed
  - 8 desktop test files / 60 tests passed
  - typecheck passed
  - secret scan passed

- `npm run build --workspace @matchseal/desktop`:
  - passed
  - emitted `apps/desktop/out/main/index.js`
  - emitted `apps/desktop/out/preload/index.cjs`
  - emitted `apps/desktop/out/renderer/index.html`

- Preload bundle inspection:
  - `apps/desktop/out/preload/index.cjs` contains no `require("@matchseal/...")`
  - `apps/desktop/out/preload/index.cjs` contains no `require("zod")`

- Hidden sandbox smoke:
  - command: `MATCHSEAL_PRELOAD_SMOKE=1 ./node_modules/.bin/electron apps/desktop/out/main/index.js`
  - result: `{"hasMatchseal":true,"keys":["createProfile","getProfile","createFixture","createRoleInvite","joinFixture","appendEvent","getSnapshot","draftIncident","proposeReport","acceptReport","fundFixture","settleFixture","exportProof","subscribe"]}`

- `npm audit --json`:
  - 0 vulnerabilities

- `npm run review:secrets`:
  - `{"ok":true,"findings":[]}`

- `git diff --check`:
  - passed

## Concerns

1. The protected-storage implementation now fail-closes on unsupported platforms and resists symlink/root replacement, but Node does not expose a true `openat`-style API. The implementation therefore pins the protected directory by verified descriptor plus stable inode checks, then uses `O_NOFOLLOW` leaf opens and atomic replace from that pinned directory. That is materially stronger than the old path-based flow, but it is still bounded by Node’s filesystem primitives.
2. Live proof export now derives from the active fixture state and verified receipts, but the proof schema still has no dedicated slot for funding receipts or raw convergence transcripts. Those signals are used to decide proof status, not emitted verbatim.
3. The main bundle now intentionally inlines the internal workspace packages so the built Electron app can boot without TypeScript workspace resolution. That increases the main-process output size, but it removed the runtime import failure at the Electron boundary.
