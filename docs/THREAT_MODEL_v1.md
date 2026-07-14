# MatchSeal Threat Model v1

## Assets

- Local WDK recovery words and event-signing material.
- Role authorization and fixture invitations.
- Canonical match events, report hash, and captain approvals.
- The fixed Sepolia demo fee.
- Public proof integrity and claim accuracy.

## Trust Assumptions

- Each operator controls their local OS account and device.
- Electron `safeStorage` is available and backed by the operating system.
- At least two distinct public RPC hosts honestly expose finalized Sepolia data; MatchSeal does not claim provider independence when it cannot establish it.
- The QVAC package and cached model assets match the installed dependency set.
- Public source and proof are reviewed at the pinned Git commit.

## Threats And Controls

| Threat | Primary controls |
| --- | --- |
| Unauthorized event writer | Signed role invite, admitted-writer set, signature verification, role/event authorization |
| Reordered or replayed event | Writer hash chain, Lamport clock, deterministic canonical order, duplicate and transition rejection |
| Malicious or stale AI output | Local-only runtime, bounded prompt/output, strict schema, citation checks, mandatory human review |
| Renderer compromise | Context isolation, no Node integration, narrow preload allowlist, request/response schemas, navigation and permission policies |
| Seed or invite leakage | OS-protected storage, public projection allowlist, no-follow file reads, tracked-file secret scanner, archive exclusions |
| Wrong-chain or wrong-contract action | Fixed Sepolia chain, runtime-code hash, fixture and participant checks, bytecode/config reads |
| Fee or destination substitution | Encoded action snapshot, exact destination/value checks, gas and total-fee caps |
| Double submission or uncertain broadcast | Durable intent journal, nonce reservation, action fingerprint, recovery scan, explicit unknown state |
| RPC equivocation | Receipt, transaction, bytecode, and block-anchor comparison across distinct hosts |
| Fee-on-transfer or reentrant token | Exact before/after balance checks, SafeERC20, ReentrancyGuard, state/nonces committed before transfer |
| Fake public proof | Strict schema, relationship refinements, recomputed report/config hashes, immutable media digests, generated-pair consistency |
| Generated image presented as UI | Pinned generated-asset hashes are forbidden as console capture evidence; screenshot provenance is visible |

## Out Of Scope

- A fully compromised operating system or Electron runtime.
- Production mainnet custody, formal smart-contract audit, validator-level Sepolia failure, or nation-state traffic analysis.
- Privacy against authorized peers who can read the shared fixture log.
- Correctness of human referee judgments; MatchSeal records decisions but does not replace officials.

## Security Verification

```bash
npm run check
npm run desktop:e2e
npm run verify:p2p
npm run verify:wdk
forge test --root contracts
git diff --check
```

The public Sepolia artifact additionally records transaction input hashes, creation-code bindings, runtime-code hash, finalized anchor, and cross-host receipt agreement.
