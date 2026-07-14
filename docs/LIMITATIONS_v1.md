# MatchSeal Limitations v1

- **Hackathon and testnet only.** MatchSeal has not received a professional security audit and must not hold mainnet or real-world funds.
- **Demo token, not USDt.** The deployed open-mint token is used only to exercise settlement behavior on Sepolia.
- **Fixed service fee only.** The contract is not a betting pool, prize market, investment, or revenue-share product.
- **QVAC is advisory.** It structures a note and retrieves local summaries; it does not make disciplinary, medical, or legal decisions. Every draft requires human review.
- **Local model requirements.** First run may download a model through the QVAC SDK and requires supported native hardware/runtime. Cache-only verification fails closed when the asset is missing.
- **P2P metadata.** Authorized fixture peers can observe the shared event log and public role identities. MatchSeal does not promise anonymity between participants.
- **Availability.** A new room needs peer discovery and enough online authorized writers to establish fresh convergence. Offline local state remains readable, but financial actions require current convergence and Sepolia access.
- **One role per local profile store.** This reduces accidental cross-role signing. Demonstrating four roles on one machine requires separate Electron user-data locations or the Playwright harness.
- **Deployment proof separation.** The published eight-transaction Sepolia golden flow uses encrypted local keystores with Foundry `cast`. WDK functionality is independently proven by the guarded WDK smoke and production wallet adapter; the deployment script is not claimed as WDK-based.
- **Component proof is not report-bound end to end.** The local Pears fixture and the earlier Sepolia golden-flow fixture use different report hashes. The site therefore publishes the deployment receipt as verified component evidence, keeps the overall status `partial`, and does not claim a report-bound settlement receipt.
- **Renderer fixture, not packaged desktop capture.** The reviewed product image is a synthetic Playwright renderer fixture labeled as demo data. It proves only the rendered UI state, not Electron packaging or chain execution.
- **Public proof is derived.** It can summarize and link evidence but cannot override the signed P2P log or contract state.
- **Current public URLs may lag local proof.** Repository, Pages, and video links remain pending in the manifest until anonymous HTTP checks pass.
