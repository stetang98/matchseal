# Task 11 Review Fix Report

Date: 2026-07-12

## v3 finding disposition

- MEDIUM closed: `scripts/build-proof.mjs` now contains immutable SHA-256 constants for every known generated/non-product site image: `matchseal-football-context-v1.png` and `matchseal-logo-transparent-v1.png`.
- Generation validates both expected assets before the pending/verified capture branch. Each asset must exist at its expected basename, be a non-symlink regular file opened with `O_NOFOLLOW`, preserve `lstat`/`fstat` identity, and match its pinned digest. Missing, replaced, symlinked, or path-swapped comparators fail the build.
- Verified capture bytes are checked directly against the immutable digest denylist. The historical contextual digest is rejected even when the validated comparator directory is elsewhere.
- Verified capture metadata is closed to fixed values: reviewer `Ste Tang (@Stetang3438)`, source `running-app-playwright`, review method `manual-visual-qa`, canonical ISO timestamps, and `capturedAt <= reviewedAt`.
- Source metadata accepts no description or other free-text field. Local-path-shaped, secret-shaped, whitespace, wrong reviewer/source, extra-field, and inverted-time records fail validation.
- Generated public media contains only capture status, fixed filename, SHA-256 digest, dimensions, and reviewed timestamp. Reviewer and source input metadata are not copied into `generated-proof.ts` or the browser bundle.
- `site/capture-evidence.json` remains pending. The generator does not create reviewed metadata or screenshot evidence.

## Prior findings

- The runtime proof trust boundary, normal prebuild projection, root workspace/lock setup, image load fallback, chain-aware explorer links, complete report workflow evidence, bounded chronology disclosure, responsive layout, and serialized proof-pair generation remain closed.
- No out-of-scope `apps/**`, `packages/**`, `proof/manifest.json`, contracts, or assets were edited by this Task 11 pass.

## TDD evidence

- RED: after adding the v3 generator cases, `npm test --prefix site -- test/build-proof.test.mjs` reported 9 failed and 8 passed. Failures covered the valid fixed metadata record, absent/replaced comparators, historical pinned digest, capture verification paths, and timestamp ordering.
- GREEN: the focused generator command passed 17/17 after immutable denylist and metadata changes. The initial GREEN attempt exposed two test-regex wording mismatches while production already rejected the extra fields; correcting the assertions produced the final clean run.
- GREEN regression: `npm test --prefix site` passed 3 files and 28 tests, including symlink, truncated PNG, digest mismatch, valid reviewed PNG, overlapping generators, explorer/report UI, and image load failure cases.

## Verification evidence

- `node scripts/build-proof.mjs` passed with proof and console capture status still pending.
- Focused generator tests passed 17/17; all site tests passed 28/28.
- Site typecheck passed.
- Site build passed through the normal proof-generating `prebuild` path.
- `npm ci --ignore-scripts --dry-run` passed from the root.
- Root typecheck passed after concurrent Task 9 changes settled.
- Root `npm run check` passed end to end: runtime check, proof generation, 28 site tests, site typecheck, 579 root tests, 105 desktop tests, root typecheck, site build, and secret scan.
- Secret scan passed with zero findings.

## Current evidence state

- No real running-app capture or reviewed digest was supplied. The tracked record and generated browser media remain pending.
- No screenshot, receipt, deployment, QVAC, Pears, public-link, or other live-proof claim was invented.
- The football image remains contextual and the logo remains branding; both immutable digests are denied from verified console-capture use.
