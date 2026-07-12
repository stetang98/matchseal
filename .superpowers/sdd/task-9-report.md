# Task 9 Report: Desktop Remediation

Date: 2026-07-12
Scope: `apps/desktop/**` plus minimal `packages/domain/**` event additions for explicit refund and dispute-timeout receipts.
Commit: not created, per task instruction.

## Summary

Implemented the desktop production integration fixes against the hardened wallet, P2P, proof, and protected-storage contracts.

Key changes:

- Profile creation now stores exactly one immutable `role-profile-v2` per Electron `userData` store.
- Renderer-supplied wallet addresses were removed from profile creation; main generates the P2P identity, WDK recovery words, derives the WDK EVM address, stores secrets only in protected storage, and returns a public profile with required `walletAddress`.
- Wallet creation now loads the active role profile recovery words, passes `verificationRpcUrl`, binds fixture config hash, and rejects role/address mismatches before reporting readiness.
- Durable wallet journal records now use short base64url record IDs, strict parsing, nonce reservations, `getReservation`, create-if-absent storage admission, and state-regression rejection.
- Desktop event appends now call P2P `appendLocalEvent` instead of constructing global predecessor/Lamport state in desktop.
- Funding confirms `approveFunding` before `fund`; receipt confirmation passes the exact `VaultAction` into `waitForReceipt(action, hash)`.
- Settlement verifies replicated dual-captain approval evidence and confirms the exact settle action before appending receipt evidence.
- Added named strict APIs for `openDispute`, `resolveDispute`, `refundFixture`, and `finalizeDisputeTimeout`; reason text is hashed in main.
- Proof export now builds a strict live fixture from the active canonical report, convergence hash, bounded peer acknowledgments, and wallet verified settlement evidence via `adaptProofBindings`.
- Local resource paths now use `fileURLToPath`; Unicode, spaces, `#`, and `%` file paths are covered by test.
- Shutdown no longer waits forever on a hung queue or unresolved service initialization promise; late resources are closed when they resolve.
- Preload and main IPC expose only named methods and preserve one backing subscription per trusted main-frame `WebContents`.

## Changed Files

- `apps/desktop/src/main/ipc.ts`
- `apps/desktop/src/main/production.ts`
- `apps/desktop/src/main/service-manager.ts`
- `apps/desktop/src/preload/api.ts`
- `apps/desktop/src/shared/contracts.ts`
- `apps/desktop/test/ipc.test.ts`
- `apps/desktop/test/preload.test.ts`
- `apps/desktop/test/production.test.ts`
- `apps/desktop/test/service-handlers.test.ts`
- `packages/domain/src/events.ts`
- `packages/domain/src/policy.ts`
- `packages/domain/src/reducer.ts`

Pre-existing uncommitted `packages/wallet/**`, `packages/proof/**`, `package-lock.json`, and `assets/` changes were preserved and not edited.

## RED / GREEN Evidence

1. Production profile and journal adapters
   - RED: `npm test --workspace @matchseal/desktop -- production.test.ts service-handlers.test.ts`
   - Observed failures: missing required profile `walletAddress`, legacy profile schema mismatch, BigInt journal serialization failure, missing nonce reservations, renderer wallet address forwarded, and old `waitForReceipt(hash)` behavior.
   - GREEN: same command passed, 2 files / 13 tests.

2. Named dispute/refund/timeout APIs
   - RED: `npm test --workspace @matchseal/desktop -- preload.test.ts ipc.test.ts service-handlers.test.ts`
   - Observed failures: missing preload methods and missing manager functions.
   - GREEN: same command passed, 3 files / 23 tests.
   - Domain reducer check: `npx vitest run packages/domain/test/reducer.test.ts` passed, 63 tests.

3. P2P safe local append
   - RED: `npm test --workspace @matchseal/desktop -- service-handlers.test.ts`
   - Observed failures: desktop still called `room.sign` + `room.append`.
   - GREEN: service-handler test passed after switching to `appendLocalEvent`, 12 tests.

4. Unicode-safe file URL handling
   - RED: `npm test --workspace @matchseal/desktop -- production.test.ts`
   - Observed failure: `safeFileUrlPath` missing.
   - GREEN: production test passed, 5 tests.

5. Finite shutdown
   - RED: `npm test --workspace @matchseal/desktop -- service-handlers.test.ts`
   - Observed failure: close did not complete within 100ms when a queued assistant initialization hung.
   - GREEN: service-handler test passed after bounded close change, 12 tests.

Note: one accidental command, `npm test -- packages/domain/test/reducer.test.ts`, expanded through the root npm script, ran 16 root test files / 563 tests successfully, then failed only because the workspace desktop test filter could not find `packages/domain/test/reducer.test.ts`. The intended command was rerun as `npx vitest run packages/domain/test/reducer.test.ts` and passed.

## Required Verification

- `npm test --workspace @matchseal/desktop`
  - Passed: 9 files, 82 tests.
- `npx tsc -p apps/desktop/tsconfig.json --noEmit`
  - Passed.
- `npm run build --workspace @matchseal/desktop`
  - Passed. This is the existing desktop build equivalent; there is no root `desktop:build` script.
- `npm run typecheck`
  - Passed.
- `npm run typecheck` second pass
  - Passed.
- `git diff --check`
  - Passed.

## Residual Limitations

- Protected storage still cannot claim native `openat` guarantees because Node does not expose them. The implementation uses owner/mode/no-follow checks, stable protected-directory identity checks, encrypted `O_EXCL` temporary files, same-directory hard-link create-if-absent, file fsync, and directory fsync, but the same-UID parent replacement limitation remains within Node’s filesystem model.
- Existing unrelated wallet/proof/package-lock work remains in the worktree and must be reviewed by the parent before commit.
