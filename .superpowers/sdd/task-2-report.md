# Task 2 Report: Canonical Match Events and Report Hashing

## Status

Completed Task 2 only. No reducer, authorization policy, attestation digest,
or viem dependency was added.

## Delivered

- Added the `@matchseal/domain` workspace package and strict composite TypeScript
  project, then referenced it from the root build graph.
- Defined strict Zod fixture and discriminated match-event schemas for the
  canonical event envelope and supported football/report event payloads.
- Added deterministic event ordering by Lamport time, lowercased writer key,
  and event ID.
- Added recursive stable UTF-8 JSON bytes with sorted object keys, preserved
  array order, and explicit rejection for undefined, non-finite numbers,
  sparse arrays, cycles, and non-plain objects.
- Added canonical report construction, score derivation, SHA-256 report hashes,
  and decimal-string serialization for bigint token amounts.

## RED Evidence

1. Added `packages/domain/test/report.test.ts` before any production domain
   files existed.
2. Ran `npm test -- packages/domain/test/report.test.ts`.
3. Observed the expected missing-entrypoint failure:
   `Cannot find module '../src/index.js'`.
4. During review, added a regression for leading zeroes in serialized bigint
   amounts. The focused test failed as expected because `001250000` was
   accepted by the report schema.

## GREEN Evidence

- Implemented the domain schemas, canonical serializer, report builder, hash
  function, workspace manifest, and composite project reference.
- Tightened serialized bigint amounts to the canonical decimal grammar
  `^(0|[1-9]\\d*)$`.
- `npm test -- packages/domain`: passed, 1 file and 8 tests.
- `npm run typecheck`: passed with the domain composite project included.
- `npm run check`: passed: runtime gate, 2 test files / 13 tests, TypeScript,
  and the secret scan all returned success.
- `git diff --check`: passed.

## Self-Review

- Confirmed event and payload schemas are strict, so unknown event types and
  extra/malformed payload fields are rejected instead of coerced or stripped.
- Confirmed amount input stays bigint-safe, floating-point amount input is
  rejected, and report output uses deterministic decimal strings that survive a
  JSON round-trip before hashing.
- Confirmed scoring and the report event list use the same canonical order.
- Restored unrelated optional dependency entries that `npm install
  --package-lock-only` tried to prune; the lockfile change is limited to the
  new workspace package metadata.

## Concerns

- The event schemas deliberately retain all correction events in the report;
  applying correction semantics is Task 3 reducer work and was not started.

## Commit

- `48b9a21 feat: add canonical football match reports`

## Reviewer Fixes

### RED

- Command: `npm test -- packages/domain/test/report.test.ts`
- Result: failed as expected with 2 new regression failures. Non-ASCII
  `eventId` and `writerPublicKey` values were accepted, and canonical JSON
  dropped own `__proto__` while emitting integer-like keys as `"2"` before
  `"10"`.

### GREEN

- Added printable-ASCII validation for `eventId` and `writerPublicKey`, which
  keeps existing ASCII fixtures valid and makes code-unit sorting equivalent to
  UTF-8 byte sorting for those fields.
- Replaced locale-sensitive event ordering with direct ASCII code-unit
  comparison after lowercasing writer keys.
- Replaced object reconstruction plus `JSON.stringify` with direct recursive
  canonical JSON emission, preserving own `__proto__` fields and lexically
  sorted integer-like keys.
- Updated the event-ID tie-break regression so both events share Lamport time
  and writer key.
- Command: `npm test -- packages/domain/test/report.test.ts`
  - Result: passed, 1 file and 10 tests.
- Command: `npm test -- packages/domain`
  - Result: passed, 1 file and 10 tests.
- Command: `npm run typecheck`
  - Result: passed.
- Command: `npm run check`
  - Result: passed, runtime gate, 2 test files / 15 tests, TypeScript, and
    secret scan.
- Command: `git diff --check`
  - Result: passed.
