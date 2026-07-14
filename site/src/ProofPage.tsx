import { useEffect, useState, type ReactElement } from 'react'
import {
  assetUrl,
  defaultMediaConfig,
  getConsoleCapturePath,
  normalizeConsoleCaptureEvidence,
  type EvidenceMediaConfig,
  type SiteProofManifest
} from './proof.js'

interface ProofPageProps {
  manifest: SiteProofManifest
  media?: EvidenceMediaConfig
}

type StatusTone = 'neutral' | 'pending' | 'verified' | 'failed'
type AcceptedEvent = NonNullable<NonNullable<SiteProofManifest['liveFixture']>['acceptedEventEvidence']>[number]
type ReportWorkflowEvent = Extract<AcceptedEvent, {
  eventType: 'reportProposal' | 'reportAcceptance' | 'reportDispute'
}>

interface SupportedChain {
  name: string
  explorerOrigin: string
}

const supportedChains: Readonly<Record<number, SupportedChain>> = Object.freeze({
  1: { name: 'Ethereum', explorerOrigin: 'https://etherscan.io' },
  11155111: { name: 'Sepolia', explorerOrigin: 'https://sepolia.etherscan.io' }
})
const chronologyLimit = 8

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

function statusTone(status: string): StatusTone {
  if (status === 'verified') return 'verified'
  if (status === 'failed') return 'failed'
  if (status === 'pending' || status === 'partial' || status === 'unavailable') return 'pending'
  return 'neutral'
}

function formatStatus(status: string): string {
  return titleCase(status)
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC'
  }).format(new Date(value))
}

function networkLabel(chainId: number): string {
  const chain = supportedChains[chainId]
  return `${chain?.name ?? 'Unknown network'} (chain ID ${chainId})`
}

function explorerUrl(chainId: number, resource: 'tx' | 'address', value: string): string | null {
  const chain = supportedChains[chainId]
  return chain === undefined ? null : `${chain.explorerOrigin}/${resource}/${value}`
}

function externalLink(href: string, label: string): ReactElement {
  return (
    <a className="code-value break-anywhere" href={href} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  )
}

function codeValue(value: string): ReactElement {
  return <code className="code-value break-anywhere">{value}</code>
}

function isReportWorkflowEvent(event: AcceptedEvent): event is ReportWorkflowEvent {
  return event.eventType === 'reportProposal' || event.eventType === 'reportAcceptance' || event.eventType === 'reportDispute'
}

function reportWorkflowEvidence(event: ReportWorkflowEvent): ReactElement {
  const approval = event.eventType === 'reportAcceptance' && 'approval' in event.payload
    ? event.payload.approval
    : undefined
  return (
    <li key={event.eventId} className="evidence-record">
      <dl className="event-fields">
        <div><dt>Event ID</dt><dd>{codeValue(event.eventId)}</dd></div>
        <div><dt>Event type</dt><dd>{event.eventType}</dd></div>
        <div><dt>Writer role</dt><dd>{event.writerRole}</dd></div>
        <div><dt>Writer public key</dt><dd>{codeValue(event.writerPublicKey)}</dd></div>
        <div><dt>Report hash</dt><dd>{codeValue(event.payload.reportHash)}</dd></div>
        <div><dt>Envelope signature</dt><dd>{codeValue(event.signature)}</dd></div>
        {event.eventType === 'reportProposal' ? (
          <div><dt>Content revision hash</dt><dd>{codeValue(event.payload.contentRevisionHash)}</dd></div>
        ) : null}
        {event.eventType === 'reportDispute' ? (
          <>
            <div><dt>Reason hash</dt><dd>{codeValue(event.payload.reasonHash)}</dd></div>
            <div><dt>Dispute transaction</dt><dd>{codeValue(event.payload.transactionHash)}</dd></div>
          </>
        ) : null}
        {approval === undefined ? null : (
          <>
            <div><dt>Approval captain</dt><dd>{approval.captain}</dd></div>
            <div><dt>Approval signer</dt><dd>{codeValue(approval.signer)}</dd></div>
            <div><dt>Approval signature</dt><dd>{codeValue(approval.signature)}</dd></div>
          </>
        )}
      </dl>
    </li>
  )
}

function renderClaimDetail(
  label: string,
  value: string,
  tone: StatusTone
): ReactElement {
  return (
    <div className={`status-item tone-${tone}`}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  )
}

function buildLimitations(
  manifest: SiteProofManifest,
  media: EvidenceMediaConfig,
  captureLoadFailed: boolean
): string[] {
  const limitations: string[] = []

  if (captureLoadFailed) {
    limitations.push('The reviewed MatchSeal console capture could not be loaded, so the page treats it as unavailable.')
  } else if (normalizeConsoleCaptureEvidence(media.consoleCapture).status === 'pending') {
    limitations.push('The required real MatchSeal console screenshot is still pending publication.')
  } else {
    limitations.push('The published image is a synthetic Playwright renderer-fixture capture; it is not a packaged Electron capture or chain execution proof.')
  }
  if (manifest.publicCommit.status !== 'verified') {
    limitations.push(`The public repository commit is ${manifest.publicCommit.status}, so this page does not pin a release SHA yet.`)
  }
  const hasVerifiedSettlementReceipt = manifest.receipts.some((receipt) =>
    receipt.kind === 'transaction' &&
    receipt.purpose === 'settlement' &&
    receipt.verificationStatus === 'verified' &&
    receipt.transactionStatus === 'success'
  )
  if (!hasVerifiedSettlementReceipt) {
    limitations.push('No report-bound verified settlement receipt is published; the verified Sepolia deployment receipt is component evidence only.')
  }
  if (manifest.qvac.status !== 'verified') {
    limitations.push(`Local QVAC proof is ${manifest.qvac.status}; the page does not imply a successful local model run.`)
  }
  if (manifest.pears.status !== 'verified') {
    limitations.push(`Pears and Holepunch convergence proof is ${manifest.pears.status}; peer replication is not overstated.`)
  }
  if (manifest.matchVault.status !== 'verified') {
    limitations.push(`The MatchVault deployment is ${manifest.matchVault.status}, so contract verification stays explicitly open.`)
  }
  if (manifest.liveFixture === undefined) {
    limitations.push('No canonical live fixture bundle is published yet, so report-level public verification is limited to the manifest summary.')
  }

  return limitations
}

export function ProofPage({
  manifest,
  media = defaultMediaConfig
}: ProofPageProps): ReactElement {
  const consoleCapture = normalizeConsoleCaptureEvidence(media.consoleCapture)
  const consoleCapturePath = getConsoleCapturePath(media)
  const [captureLoadFailed, setCaptureLoadFailed] = useState(false)
  const captureIdentity = consoleCapture.status === 'verified' ? consoleCapture.sha256 : 'pending'
  useEffect(() => setCaptureLoadFailed(false), [captureIdentity])
  const captureDisplayStatus = captureLoadFailed ? 'unavailable' : consoleCapture.status
  const verifiedReceiptsLabel = `${manifest.summary.verifiedReceipts} verified on-chain receipts`
  const limitations = buildLimitations(manifest, media, captureLoadFailed)
  const publicLinkEntries = (['repository', 'demoVideo', 'evidenceSite'] as const)
    .flatMap((key) => {
      const value = manifest.publicLinks[key]
      return value === undefined ? [] : [[key, value] as const]
    })
  const verifiedReceipts = manifest.receipts.filter((receipt) => receipt.verificationStatus === 'verified')
  const acceptedEvents = manifest.liveFixture?.acceptedEventEvidence ?? []
  const reportWorkflowEvents = acceptedEvents.filter(isReportWorkflowEvent)
  const chronologyEvents = acceptedEvents.slice(0, chronologyLimit)

  return (
    <div className="page-shell">
      <header className="topbar" aria-label="MatchSeal public evidence header">
        <div className="brand-lockup">
          <img
            className="brand-mark"
            src={assetUrl('matchseal-logo-transparent-v1.png')}
            alt="MatchSeal generated transparent logo"
          />
          <div>
            <p className="eyebrow">Public Evidence Site</p>
            <strong>MatchSeal</strong>
          </div>
        </div>
        <p className={`status-chip tone-${statusTone(manifest.summary.status)}`}>
          Proof status: {formatStatus(manifest.summary.status)}
        </p>
      </header>

      <main>
        <section className="section hero-section" aria-labelledby="hero-title">
          <div className="hero-copy">
            <p className="eyebrow">Grassroots football record and settlement proof</p>
            <h1 id="hero-title">MatchSeal</h1>
            <p className="hero-sentence">
              Public evidence for an offline-first grassroots football match record and testnet settlement.
            </p>
          </div>

          <div className="media-panel" aria-label="Evidence media">
            <figure className="media-frame media-frame-primary">
              {captureLoadFailed ? (
                <div className="pending-media" aria-labelledby="unavailable-media-title" aria-describedby="unavailable-media-copy unavailable-media-note">
                  <h2 id="unavailable-media-title">Live console capture unavailable</h2>
                  <p id="unavailable-media-copy">The reviewed console capture could not be loaded, so no real-capture claim is displayed.</p>
                  <p id="unavailable-media-note" className="meta-note">The evidence remains unavailable until a later build republishes the reviewed file successfully.</p>
                </div>
              ) : consoleCapturePath === null ? (
                <div className="pending-media" aria-labelledby="pending-media-title" aria-describedby="pending-media-copy pending-media-note">
                  <h2 id="pending-media-title">Live console capture pending</h2>
                  <p id="pending-media-copy">No real MatchSeal console screenshot has been published yet.</p>
                  <p id="pending-media-note" className="meta-note">The proof build requires the fixed file plus a tracked reviewed digest and source metadata before this state can become verified.</p>
                </div>
              ) : (
                <img
                  src={consoleCapturePath}
                  alt="Synthetic MatchSeal renderer-fixture capture"
                  onError={() => setCaptureLoadFailed(true)}
                />
              )}
              <figcaption>
                Synthetic Playwright renderer fixture for UI inspection; it is not a packaged Electron capture or chain execution proof.
              </figcaption>
            </figure>

            <figure className="media-frame media-frame-secondary">
              <img
                src={assetUrl('matchseal-football-context-v1.png')}
                alt="Contextual football image for MatchSeal; not a product screenshot"
              />
              <figcaption>
                Contextual football image from the submission asset set; this is not a product screenshot.
              </figcaption>
            </figure>
          </div>

          <dl className="status-grid" aria-label="Current proof status">
            {renderClaimDetail('Summary status', formatStatus(manifest.summary.status), statusTone(manifest.summary.status))}
            {renderClaimDetail('Receipts', verifiedReceiptsLabel, manifest.summary.verifiedReceipts > 0 ? 'verified' : 'pending')}
            {renderClaimDetail('Generated at', formatDate(manifest.generatedAt), 'neutral')}
            {renderClaimDetail('QVAC', formatStatus(manifest.qvac.status), statusTone(manifest.qvac.status))}
            {renderClaimDetail('Pears', formatStatus(manifest.pears.status), statusTone(manifest.pears.status))}
            {renderClaimDetail('MatchVault', formatStatus(manifest.matchVault.status), statusTone(manifest.matchVault.status))}
            {renderClaimDetail('Renderer fixture', formatStatus(captureDisplayStatus), statusTone(captureDisplayStatus))}
          </dl>
        </section>

        <section className="section" aria-labelledby="workflow-title">
          <div className="section-header">
            <p className="eyebrow">Operational workflow</p>
            <h2 id="workflow-title">How the proof is meant to move</h2>
          </div>
          <ol className="workflow-list">
            <li>The organizer configures the fixture, fee, and invite path for the referee and both captains.</li>
            <li>Pears and Holepunch peers replicate the canonical match log without relying on a central MatchSeal server.</li>
            <li>Local QVAC drafts structured incident notes, but every event still requires a human decision before it enters the log.</li>
            <li>The referee and captains converge on the same report hash before any settlement action can proceed.</li>
            <li>Tether WDK signs the Sepolia settlement flow when the configured human approvals are complete.</li>
            <li>This static page exposes only sanitized proof material that can be checked without a wallet or MatchSeal account.</li>
          </ol>
        </section>

        <section className="section" aria-labelledby="tech-title">
          <div className="section-header">
            <p className="eyebrow">Load-bearing technologies</p>
            <h2 id="tech-title">Pears and Holepunch, local QVAC, and Tether WDK</h2>
          </div>
          <div className="three-up">
            <article>
              <h3>Pears and Holepunch</h3>
              <p>Peer discovery, encrypted transport, and replication are the basis for the shared match record.</p>
              <p className={`detail tone-${statusTone(manifest.pears.status)}`}>Current proof state: {formatStatus(manifest.pears.status)}</p>
            </article>
            <article>
              <h3>Local QVAC</h3>
              <p>QVAC is used only as a local drafting assistant for structured incident notes and rule reminders.</p>
              <p className={`detail tone-${statusTone(manifest.qvac.status)}`}>Current proof state: {formatStatus(manifest.qvac.status)}</p>
            </article>
            <article>
              <h3>Tether WDK</h3>
              <p>WDK owns wallet derivation, signing, and the testnet settlement path for the fixed match fee.</p>
              <p className={`detail tone-${statusTone(manifest.matchVault.status)}`}>Current proof state: {formatStatus(manifest.matchVault.status)}</p>
            </article>
          </div>
        </section>

        <section className="section" aria-labelledby="architecture-title">
          <div className="section-header">
            <p className="eyebrow">Architecture</p>
            <h2 id="architecture-title">Desktop runtime, local validation, and sanitized publication</h2>
          </div>
          <div className="architecture-flow">
            <div>
              <h3>1. Match operators</h3>
              <p>Organizer, referee, and captains work inside the desktop console during the fixture.</p>
            </div>
            <div>
              <h3>2. Local services</h3>
              <p>Match rules, QVAC assistance, and WDK wallet operations stay local to the project runtime.</p>
            </div>
            <div>
              <h3>3. Peer log and Sepolia</h3>
              <p>Pears replicates the event log while Sepolia hosts the MatchVault settlement contract.</p>
            </div>
            <div>
              <h3>4. Proof projection</h3>
              <p>`scripts/build-proof.mjs` validates and projects the tracked manifest through `@matchseal/proof` before publication.</p>
            </div>
            <div>
              <h3>5. Static evidence site</h3>
              <p>This page imports the generated TypeScript proof module and links the same sanitized artifact at `site/public/proof.json` for raw inspection.</p>
            </div>
          </div>
        </section>

        <section className="section" aria-labelledby="evidence-title">
          <div className="section-header">
            <p className="eyebrow">Verified evidence</p>
            <h2 id="evidence-title">Current source-backed proof</h2>
          </div>
          <div className="evidence-grid">
            <article>
              <h3>Repository commit</h3>
              <p className={`detail tone-${statusTone(manifest.publicCommit.status)}`}>Status: {formatStatus(manifest.publicCommit.status)}</p>
              <p>{manifest.publicCommit.status === 'verified' ? codeValue(manifest.publicCommit.sha) : 'No verified public commit SHA is published yet.'}</p>
            </article>

            <article>
              <h3>Dependency evidence</h3>
              <ul className="plain-list">
                {manifest.dependencies.map((dependency) => (
                  <li key={dependency.name}>
                    <span>{dependency.name}</span>
                    <span>{dependency.status === 'verified' ? dependency.version : formatStatus(dependency.status)}</span>
                  </li>
                ))}
              </ul>
            </article>

            <article>
              <h3>Verified test evidence</h3>
              <p className={`detail tone-${statusTone(manifest.tests.status)}`}>Status: {formatStatus(manifest.tests.status)}</p>
              {manifest.tests.status === 'verified' || manifest.tests.status === 'failed' ? (
                <>
                  <p>{manifest.tests.command}</p>
                  <p>{manifest.tests.passed} passed, {manifest.tests.failed} failed, {manifest.tests.skipped} skipped.</p>
                </>
              ) : (
                <p>{manifest.tests.status === 'unavailable' ? manifest.tests.reason : 'No completed test proof is published yet.'}</p>
              )}
            </article>

            <article>
              <h3>P2P convergence</h3>
              <p className={`detail tone-${statusTone(manifest.pears.status)}`}>Status: {formatStatus(manifest.pears.status)}</p>
              {manifest.pears.status === 'verified' ? (
                <p>{manifest.pears.peerCount} peers converged on report hash {codeValue(manifest.pears.reportHash)}.</p>
              ) : (
                <p>{manifest.pears.status === 'pending' ? 'Peer convergence proof has not been published yet.' : manifest.pears.reason}</p>
              )}
            </article>

            <article>
              <h3>Local QVAC evidence</h3>
              <p className={`detail tone-${statusTone(manifest.qvac.status)}`}>Status: {formatStatus(manifest.qvac.status)}</p>
              {manifest.qvac.status === 'verified' ? (
                <p>{manifest.qvac.modelId} on SDK {manifest.qvac.sdkVersion}, evidence hash {codeValue(manifest.qvac.evidenceHash)}.</p>
              ) : (
                <p>{manifest.qvac.status === 'pending' ? 'No verified local QVAC run is published yet.' : manifest.qvac.reason}</p>
              )}
            </article>

            <article>
              <h3>WDK and MatchVault</h3>
              <p className={`detail tone-${statusTone(manifest.matchVault.status)}`}>Status: {formatStatus(manifest.matchVault.status)}</p>
              {manifest.matchVault.status === 'verified' ? (
                <>
                  <p>{networkLabel(manifest.matchVault.chainId)}, contract {externalLink(explorerUrl(manifest.matchVault.chainId, 'address', manifest.matchVault.contractAddress)!, manifest.matchVault.contractAddress)}.</p>
                  <p>Token {externalLink(explorerUrl(manifest.matchVault.chainId, 'address', manifest.matchVault.tokenAddress)!, manifest.matchVault.tokenAddress)}.</p>
                  <p>Deployment tx {externalLink(explorerUrl(manifest.matchVault.chainId, 'tx', manifest.matchVault.deploymentTxHash)!, manifest.matchVault.deploymentTxHash)} verified at {formatDate(manifest.matchVault.verifiedAt)}.</p>
                  <p>Runtime code hash {codeValue(manifest.matchVault.runtimeCodeHash)}.</p>
                </>
              ) : (
                <p>{manifest.matchVault.status === 'pending' ? 'The MatchVault deployment proof is still pending.' : manifest.matchVault.reason}</p>
              )}
            </article>

            <article>
              <h3>On-chain receipts</h3>
              <p className={`detail tone-${manifest.summary.verifiedReceipts > 0 ? 'verified' : 'pending'}`}>
                Verified receipts in manifest: {manifest.summary.verifiedReceipts}
              </p>
              {verifiedReceipts.length > 0 ? (
                <ul className="plain-list">
                  {verifiedReceipts.map((receipt) => (
                    <li key={`${receipt.chainId}:${receipt.txHash}`} className="receipt-evidence">
                      <span>{receipt.kind === 'deployment' ? 'Deployment' : receipt.purpose === 'refund' ? 'Refund' : 'Settlement'}</span>
                      <span>{networkLabel(receipt.chainId)}</span>
                      {explorerUrl(receipt.chainId, 'tx', receipt.txHash) === null
                        ? codeValue(receipt.txHash)
                        : externalLink(explorerUrl(receipt.chainId, 'tx', receipt.txHash)!, receipt.txHash)}
                      {supportedChains[receipt.chainId] === undefined ? (
                        <span className="meta-note">No explorer configured for chain ID {receipt.chainId}.</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>No verified settlement or deployment receipts are published yet.</p>
              )}
            </article>

            <article>
              <h3>Public links</h3>
              {publicLinkEntries.length > 0 ? (
                <ul className="plain-list">
                  {publicLinkEntries.map(([key, value]) => (
                    <li key={key}>
                      <span>{key}</span>
                      {value.status === 'verified' ? externalLink(value.url, value.url) : <span>{formatStatus(value.status)}</span>}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>No public proof links verified yet.</p>
              )}
            </article>

            <article>
              <h3>Canonical match report</h3>
              {manifest.liveFixture === undefined ? (
                <p>No live fixture report has been published in the sanitized bundle yet.</p>
              ) : (
                <>
                  <p>Fixture {manifest.liveFixture.fixtureId}</p>
                  <p>
                    {manifest.liveFixture.report.fixture.homeTeamName} {manifest.liveFixture.report.score.home}-{manifest.liveFixture.report.score.away} {manifest.liveFixture.report.fixture.awayTeamName}
                  </p>
                  <p>Report hash {codeValue(manifest.liveFixture.reportHash)}</p>
                  <p>Convergence hash {codeValue(manifest.liveFixture.convergenceHash)}</p>
                  <p>{manifest.liveFixture.peerAcknowledgments.length} peer acknowledgments published.</p>
                </>
              )}
            </article>

            <article className="evidence-section-wide">
              <h3>Report proposal, acceptance, and dispute evidence</h3>
              <p>Accepted signed event evidence for the report workflow is rendered in full.</p>
              {reportWorkflowEvents.length > 0 ? (
                <ul className="evidence-record-list">
                  {reportWorkflowEvents.map(reportWorkflowEvidence)}
                </ul>
              ) : (
                <p>No accepted report proposal, acceptance, or dispute events are published yet.</p>
              )}
            </article>

            <article className="evidence-section-wide">
              <h3>Accepted event chronology</h3>
              <p>Showing {chronologyEvents.length} of {acceptedEvents.length} accepted events.</p>
              {chronologyEvents.length > 0 ? (
                <ul className="plain-list chronology-list">
                  {chronologyEvents.map((event) => (
                    <li key={event.eventId}>
                      <span>{event.eventId}</span>
                      <span>{event.eventType}</span>
                      <span>{event.writerRole}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>No accepted event evidence is published yet.</p>
              )}
              {acceptedEvents.length > chronologyEvents.length ? (
                <p className="meta-note">
                  {acceptedEvents.length - chronologyEvents.length} events are omitted from this bounded chronology; report workflow evidence above remains complete.
                </p>
              ) : null}
            </article>

            <article>
              <h3>Raw public proof</h3>
              <p>The raw proof JSON is generated from the same validated projection imported by this page.</p>
              {externalLink(assetUrl('proof.json'), 'Open raw public proof JSON')}
            </article>
          </div>
        </section>

        <section className="section" aria-labelledby="limitations-title">
          <div className="section-header">
            <p className="eyebrow">Limitations</p>
            <h2 id="limitations-title">What is still pending or intentionally absent</h2>
          </div>
          <ul className="workflow-list">
            {limitations.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>

        <section className="section" aria-labelledby="setup-title">
          <div className="section-header">
            <p className="eyebrow">Setup</p>
            <h2 id="setup-title">Local build and verification path</h2>
          </div>
          <div className="setup-grid">
            <pre aria-label="Setup commands"><code>{`node scripts/build-proof.mjs
npm test --prefix site -- test/proof-page.test.tsx
npm run typecheck --prefix site
npm run build --prefix site`}</code></pre>
            <div>
              <p>The build step derives public claims from five backing artifacts, rejects stale test fingerprints, validates the sanitized manifest, and writes both `site/public/proof.json` and `site/src/generated-proof.ts`.</p>
              <p>The renderer-fixture capture remains pending unless the fixed PNG is paired with an explicitly reviewed digest and source record in `site/capture-evidence.json`, then passes no-follow identity and full PNG validation.</p>
            </div>
          </div>
        </section>
      </main>
    </div>
  )
}
