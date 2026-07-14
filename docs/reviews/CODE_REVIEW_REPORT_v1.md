# MatchSeal Code Review Report v1

## Scope

This report records the mandatory internal review loop for the final application, proof pipeline, and Demo v5 production tooling. Reviewers examined implementation diffs, adversarial tests, lifecycle cleanup, artifact binding, and the generated v5 media evidence.

## Review Waves

### Wave 1

Verdict: changes required.

- Removed the unsupported implication that RPC hosts were organizationally independent.
- Bound all demo claims to exact proof, source, timeline, media, and workspace fingerprints.
- Added scene-readiness timing evidence rather than relying only on cue dispatch times.
- Made spawned-process cleanup observable and testable.

### Wave 2

Verdict: changes required.

- Replaced partial site-file bindings with a complete `site/dist` tree manifest.
- Added process-group cleanup so descendant processes cannot survive a failed capture.

### Wave 3

Verdict: changes required.

- Covered pre-readiness spawn failures, including `ENOENT`.
- Captured from an immutable, verified site snapshot to remove mutable-site time-of-check/time-of-use risk.
- Bound the exact rendered logo and cover bytes into the final media record.

### Wave 4

Verdict: approved after cleanup-retention fix.

- Failed cleanup now throws, keeps the process registered, and permits a verified retry instead of silently forgetting a live child.
- Focused review reran 17/17 demo tests and 5/5 adversarial lifecycle cases.
- TypeScript, syntax, diff, final v5 bindings, and media checks passed.

### Publication Hardening Review

Verdict: approved after one review iteration.

- The first pass found that the GitHub Pages OIDC allowlist also accepted noncanonical case variants.
- The scanner now accepts only the exact case-sensitive `id-token` permission set to `write` in `.github/workflows/*.yml` or `.yaml`.
- Regression coverage accepts both canonical workflow extensions and rejects case variants, wrong paths, wrong values, and generic token assignments.
- The focused re-review passed 20/20 tests, found zero tracked-file secrets, and reported no remaining finding at any severity.

## Final Verdict

`APPROVED` - no Critical, Blocker, High, Medium, or Low findings remain in the reviewed local version.

The public repository, Pages site, and Unlisted demo URL must still be checked by the external hackathon reviewer against the final public commit before DoraHacks submission.
