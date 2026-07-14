import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ProofPage } from '../src/ProofPage.js'
import {
  assetUrl,
  defaultMediaConfig,
  normalizeConsoleCaptureEvidence,
  type EvidenceMediaConfig,
  type SiteProofManifest
} from '../src/proof.js'

function manifest(overrides: Partial<SiteProofManifest> = {}): SiteProofManifest {
  return {
    schemaVersion: 1,
    generatedAt: '2026-07-12T05:00:00.000Z',
    sourceEvidence: {
      qvac: { path: 'proof/qvac-smoke.json', sha256: hashA, verifiedAt: '2026-07-12T05:00:00.000Z' },
      pears: { path: 'proof/pears-convergence.json', sha256: hashA, verifiedAt: '2026-07-12T05:00:00.000Z' },
      wdk: { path: 'proof/wdk-smoke.json', sha256: hashA, verifiedAt: '2026-07-12T05:00:00.000Z' },
      sepolia: { path: 'artifacts/sepolia-golden-flow.json', sha256: hashA, verifiedAt: '2026-07-12T05:00:00.000Z' },
      tests: { path: 'proof/test-run.json', sha256: hashA, verifiedAt: '2026-07-12T05:00:00.000Z' }
    },
    publicCommit: { status: 'pending' },
    dependencies: [
      {
        status: 'verified',
        name: 'zod',
        version: '4.4.3',
        source: 'package-lock.json'
      }
    ],
    tests: { status: 'pending' },
    qvac: { status: 'pending' },
    pears: { status: 'pending' },
    matchVault: { status: 'pending', chainId: 11155111 },
    receipts: [],
    publicLinks: {},
    summary: {
      status: 'pending',
      totalReceipts: 0,
      verifiedReceipts: 0,
      failedReceipts: 0,
      pendingReceipts: 0,
      unavailableReceipts: 0,
      liveProof: {
        qvac: false,
        pears: false,
        sepoliaDeployment: false
      }
    },
    ...overrides
  }
}

const hashA = `0x${'a'.repeat(64)}`
const hashB = `0x${'b'.repeat(64)}`
const hashC = `0x${'c'.repeat(64)}`
const hashD = `0x${'d'.repeat(64)}`
const addressA = `0x${'1'.repeat(40)}`
const addressB = `0x${'2'.repeat(40)}`
const approvalSignatureA = `0x${'3'.repeat(130)}`
const approvalSignatureB = `0x${'4'.repeat(130)}`

const verifiedMedia: EvidenceMediaConfig = {
  consoleCapture: {
    status: 'verified',
    fileName: 'matchseal-console-v2.png',
    sha256: '9'.repeat(64),
    width: 1440,
    height: 900,
    reviewedAt: '2026-07-12T12:00:00.000Z'
  }
}

function verifiedManifest(): SiteProofManifest {
  return manifest({
    publicCommit: { status: 'verified', sha: 'f'.repeat(40) },
    tests: {
      status: 'verified',
      command: 'npm test --workspace @matchseal/evidence-site',
      completedAt: '2026-07-12T05:15:00.000Z',
      passed: 12,
      failed: 0,
      skipped: 0
    },
    qvac: {
      status: 'verified',
      sdkVersion: '1.2.3',
      modelId: 'local-qvac-matchseal',
      evidenceHash: hashC
    },
    pears: {
      status: 'verified',
      hyperswarmVersion: '2.0.0',
      peerCount: 2,
      converged: true,
      reportHash: hashB
    },
    matchVault: {
      status: 'verified',
      chainId: 11155111,
      contractAddress: addressA,
      runtimeCodeHash: hashC,
      deploymentTxHash: hashA,
      tokenAddress: addressB,
      verifiedAt: '2026-07-12T05:20:00.000Z',
      verificationEvidence: 'sepolia receipt and runtime bytecode'
    },
    receipts: [
      {
        kind: 'deployment',
        purpose: 'deployment',
        verificationStatus: 'verified',
        transactionStatus: 'success',
        chainId: 11155111,
        txHash: hashA,
        expectedContractAddress: addressA,
        expectedTokenAddress: addressB,
        runtimeCodeHash: hashC,
        blockHash: hashD,
        blockNumber: '123456'
      }
    ],
    publicLinks: {
      repository: {
        status: 'verified',
        url: 'https://github.com/stetang98/matchseal',
        checkedAt: '2026-07-12T05:20:00.000Z'
      },
      demoVideo: {
        status: 'pending'
      },
      evidenceSite: {
        status: 'verified',
        url: 'https://matchseal.example/evidence',
        checkedAt: '2026-07-12T05:20:00.000Z'
      }
    },
    liveFixture: {
      fixtureId: 'fixture-final-001',
      report: {
        version: 1,
        fixture: {
          fixtureId: 'fixture-final-001',
          homeTeamName: 'Northside AFC',
          awayTeamName: 'Riverside FC',
          organizerPublicKey: 'organizer-public',
          refereePublicKey: 'referee-public',
          homeCaptainPublicKey: 'home-captain-public',
          awayCaptainPublicKey: 'away-captain-public',
          refereeFeeUnits: '2500000'
        },
        score: { home: 2, away: 1 },
        events: [
          {
            eventId: 'goal-home-1',
            fixtureId: 'fixture-final-001',
            writerPublicKey: 'referee-public',
            writerRole: 'referee',
            lamportTime: 10,
            previousEventHash: hashC,
            createdAt: '2026-07-12T05:10:00.000Z',
            signature: 'referee-signature',
            eventType: 'goal',
            payload: { minute: 42, side: 'home', scorer: 'No. 9' }
          }
        ]
      },
      reportHash: hashB,
      convergenceHash: 'c'.repeat(64),
      acceptedEventEvidence: [
        {
          eventId: 'acceptance-home',
          fixtureId: 'fixture-final-001',
          writerPublicKey: 'home-captain-public',
          writerRole: 'homeCaptain',
          lamportTime: 11,
          previousEventHash: hashC,
          createdAt: '2026-07-12T05:12:00.000Z',
          signature: 'home-captain-signature',
          eventType: 'reportAcceptance',
          payload: { reportHash: hashB }
        }
      ],
      peerAcknowledgments: [
        { writerKey: '1'.repeat(64), convergenceHash: 'c'.repeat(64) },
        { writerKey: '2'.repeat(64), convergenceHash: 'c'.repeat(64) }
      ]
    },
    summary: {
      status: 'verified',
      totalReceipts: 1,
      verifiedReceipts: 1,
      failedReceipts: 0,
      pendingReceipts: 0,
      unavailableReceipts: 0,
      liveProof: {
        qvac: true,
        pears: true,
        sepoliaDeployment: true
      }
    }
  } as unknown as Partial<SiteProofManifest>)
}

describe('ProofPage', () => {
  it('shows zero live receipts when none verify', () => {
    render(<ProofPage manifest={manifest({ receipts: [] })} media={defaultMediaConfig} />)
    expect(screen.getByText('0 verified on-chain receipts')).toBeVisible()
    expect(screen.queryByText(/live settlement complete/i)).not.toBeInTheDocument()
  })

  it('uses an honest pending console fallback until a real capture exists', () => {
    render(<ProofPage manifest={manifest()} media={defaultMediaConfig} />)
    expect(screen.getByRole('heading', { name: 'Live console capture pending' })).toBeVisible()
    expect(screen.getByText('No real MatchSeal console screenshot has been published yet.')).toBeVisible()
    expect(screen.getByText(/contextual football image/i)).toBeVisible()
    expect(screen.queryByAltText('Real MatchSeal desktop console capture')).not.toBeInTheDocument()
    expect(screen.queryByRole('img', { name: 'Live console capture pending' })).not.toBeInTheDocument()
  })

  it('keeps malformed or contextual console capture values pending', () => {
    const invalidInputs = [
      { status: 'verified', fileName: 'matchseal-football-context-v1.png' },
      { status: 'verified', fileName: '../matchseal-console-v2.png' },
      { status: 'verified', fileName: '//cdn.example/matchseal-console-v2.png' },
      { status: 'verified', fileName: 'matchseal-console-v1.jpg' },
      { status: 'pending' }
    ]

    for (const input of invalidInputs) {
      const media = { consoleCapture: normalizeConsoleCaptureEvidence(input) } as EvidenceMediaConfig
      const { unmount } = render(<ProofPage manifest={manifest()} media={media} />)
      expect(screen.getByRole('heading', { name: 'Live console capture pending' })).toBeVisible()
      expect(screen.queryByAltText('Real MatchSeal desktop console capture')).not.toBeInTheDocument()
      unmount()
    }
  })

  it('reverts a reviewed capture to explicit unavailable disclosure when the image fails to load', () => {
    render(<ProofPage manifest={manifest()} media={verifiedMedia} />)
    const capture = screen.getByAltText('Synthetic MatchSeal renderer-fixture capture')

    fireEvent.error(capture)

    expect(screen.getByRole('heading', { name: 'Live console capture unavailable' })).toBeVisible()
    expect(screen.getByText(/reviewed console capture could not be loaded/i)).toBeVisible()
    expect(screen.queryByAltText('Synthetic MatchSeal renderer-fixture capture')).not.toBeInTheDocument()
  })

  it('labels the reviewed image as a synthetic renderer fixture rather than packaged-app proof', () => {
    render(<ProofPage manifest={manifest()} media={verifiedMedia} />)

    expect(screen.getByAltText('Synthetic MatchSeal renderer-fixture capture')).toBeVisible()
    expect(screen.getAllByText(/not a packaged Electron capture or chain execution proof/i).length).toBeGreaterThan(0)
    expect(screen.queryByAltText('Real MatchSeal desktop console capture')).not.toBeInTheDocument()
  })

  it('discloses that a verified deployment receipt is not a report-bound settlement receipt', () => {
    render(<ProofPage manifest={verifiedManifest()} media={defaultMediaConfig} />)

    expect(screen.getByText(/no report-bound verified settlement receipt is published/i)).toBeVisible()
  })

  it('renders verified evidence without inventing missing links', () => {
    render(
      <ProofPage
        manifest={manifest({
          tests: {
            status: 'verified',
            command: 'npm test -- site/test/proof-page.test.tsx',
            completedAt: '2026-07-12T05:15:00.000Z',
            passed: 3,
            failed: 0,
            skipped: 0
          },
          summary: {
            status: 'partial',
            totalReceipts: 0,
            verifiedReceipts: 0,
            failedReceipts: 0,
            pendingReceipts: 0,
            unavailableReceipts: 0,
            liveProof: {
              qvac: false,
              pears: false,
              sepoliaDeployment: false
            }
          }
        })}
        media={defaultMediaConfig}
      />
    )

    expect(screen.getByText('Verified test evidence')).toBeVisible()
    expect(screen.getByText('npm test -- site/test/proof-page.test.tsx')).toBeVisible()
    expect(screen.getByText('No public proof links verified yet.')).toBeVisible()
  })

  it('renders verified public evidence as safe full-value anchors and leaves pending links inert', () => {
    render(<ProofPage manifest={verifiedManifest()} media={defaultMediaConfig} />)

    const repository = screen.getByRole('link', { name: 'https://github.com/stetang98/matchseal' })
    expect(repository).toHaveAttribute('href', 'https://github.com/stetang98/matchseal')
    expect(repository).toHaveAttribute('target', '_blank')
    expect(repository).toHaveAttribute('rel', 'noopener noreferrer')

    const contract = screen.getByRole('link', { name: addressA })
    expect(contract).toHaveAttribute('href', `https://sepolia.etherscan.io/address/${addressA}`)

    const receipt = screen.getAllByRole('link', { name: hashA })[0]
    expect(receipt).toHaveAttribute('href', `https://sepolia.etherscan.io/tx/${hashA}`)

    expect(screen.getByText('demoVideo')).toBeVisible()
    expect(screen.getAllByText('Pending').length).toBeGreaterThan(0)
    expect(screen.queryByRole('link', { name: 'Pending' })).not.toBeInTheDocument()
  })

  it('uses explicit Ethereum and Sepolia explorers and keeps unknown-chain hashes inert', () => {
    const ethereumHash = `0x${'5'.repeat(64)}`
    const sepoliaHash = `0x${'6'.repeat(64)}`
    const unknownHash = `0x${'7'.repeat(64)}`
    const receipt = (chainId: number, txHash: string) => ({
      kind: 'transaction' as const,
      purpose: 'settlement' as const,
      verificationStatus: 'verified' as const,
      transactionStatus: 'success' as const,
      chainId,
      txHash,
      expectedContractAddress: addressA,
      expectedTokenAddress: addressB,
      runtimeCodeHash: hashC,
      blockHash: hashD,
      blockNumber: '123456'
    })
    const base = verifiedManifest()
    const chainManifest = {
      ...base,
      receipts: [receipt(1, ethereumHash), receipt(11155111, sepoliaHash), receipt(31337, unknownHash)],
      summary: {
        ...base.summary,
        totalReceipts: 3,
        verifiedReceipts: 3
      }
    } as SiteProofManifest

    render(<ProofPage manifest={chainManifest} media={defaultMediaConfig} />)

    expect(screen.getByText('Ethereum (chain ID 1)')).toBeVisible()
    expect(screen.getByRole('link', { name: ethereumHash })).toHaveAttribute('href', `https://etherscan.io/tx/${ethereumHash}`)
    expect(screen.getByText('Sepolia (chain ID 11155111)')).toBeVisible()
    expect(screen.getByRole('link', { name: sepoliaHash })).toHaveAttribute('href', `https://sepolia.etherscan.io/tx/${sepoliaHash}`)
    expect(screen.getByText('Unknown network (chain ID 31337)')).toBeVisible()
    expect(screen.getByText('No explorer configured for chain ID 31337.')).toBeVisible()
    expect(screen.queryByRole('link', { name: unknownHash })).not.toBeInTheDocument()
    expect(screen.getByText(unknownHash)).toHaveClass('code-value', 'break-anywhere')
  })

  it('renders bounded canonical report and signed event evidence when present', () => {
    render(<ProofPage manifest={verifiedManifest()} media={defaultMediaConfig} />)

    expect(screen.getByText('Northside AFC 2-1 Riverside FC')).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Report proposal, acceptance, and dispute evidence' })).toBeVisible()
    expect(screen.getAllByText('acceptance-home').length).toBeGreaterThan(0)
    expect(screen.getAllByText('homeCaptain').length).toBeGreaterThan(0)
    expect(screen.getByText('home-captain-signature')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open raw public proof JSON' })).toHaveAttribute('href', './proof.json')
  })

  it('keeps late report approvals complete while explicitly bounding the general chronology', () => {
    const base = verifiedManifest()
    const precedingEvents = Array.from({ length: 9 }, (_, index) => ({
      eventId: `preceding-${index + 1}`,
      fixtureId: 'fixture-final-001',
      writerPublicKey: 'referee-public',
      writerRole: 'referee' as const,
      lamportTime: index + 1,
      previousEventHash: index === 0 ? null : hashC,
      createdAt: `2026-07-12T05:0${index}:00.000Z`,
      signature: `preceding-envelope-signature-${index + 1}`,
      eventType: 'goal' as const,
      payload: { minute: index + 1, side: 'home' as const, scorer: `Player ${index + 1}` }
    }))
    const proposal = {
      eventId: 'late-proposal',
      fixtureId: 'fixture-final-001',
      writerPublicKey: 'referee-public',
      writerRole: 'referee' as const,
      lamportTime: 10,
      previousEventHash: hashC,
      createdAt: '2026-07-12T05:10:00.000Z',
      signature: 'proposal-envelope-signature',
      eventType: 'reportProposal' as const,
      payload: { reportHash: hashB, contentRevisionHash: hashD }
    }
    const acceptance = (side: 'home' | 'away') => ({
      eventId: `late-${side}-acceptance`,
      fixtureId: 'fixture-final-001',
      writerPublicKey: `${side}-captain-public`,
      writerRole: `${side}Captain` as const,
      lamportTime: side === 'home' ? 11 : 12,
      previousEventHash: hashC,
      createdAt: side === 'home' ? '2026-07-12T05:11:00.000Z' : '2026-07-12T05:12:00.000Z',
      signature: `${side}-envelope-signature`,
      eventType: 'reportAcceptance' as const,
      payload: {
        reportHash: hashB,
        approval: {
          signer: side === 'home' ? addressA : addressB,
          captain: side,
          signature: side === 'home' ? approvalSignatureA : approvalSignatureB,
          typedData: {
            domain: {
              name: 'MatchSeal MatchVault' as const,
              version: '1' as const,
              chainId: '11155111',
              verifyingContract: addressA
            },
            primaryType: 'MatchApproval' as const,
            types: {
              MatchApproval: [
                { name: 'fixtureId' as const, type: 'bytes32' as const },
                { name: 'reportHash' as const, type: 'bytes32' as const },
                { name: 'action' as const, type: 'bytes32' as const },
                { name: 'nonce' as const, type: 'uint256' as const },
                { name: 'deadline' as const, type: 'uint256' as const }
              ] as const
            },
            message: {
              fixtureId: hashA,
              reportHash: hashB,
              action: hashC,
              nonce: side === 'home' ? '0' : '1',
              deadline: '9999999999'
            }
          }
        }
      }
    })
    const acceptedEventEvidence = [
      ...precedingEvents,
      proposal,
      acceptance('home'),
      acceptance('away')
    ]
    const reportManifest = {
      ...base,
      liveFixture: {
        ...base.liveFixture!,
        acceptedEventEvidence
      }
    } as unknown as SiteProofManifest

    render(<ProofPage manifest={reportManifest} media={defaultMediaConfig} />)

    expect(screen.getByRole('heading', { name: 'Report proposal, acceptance, and dispute evidence' })).toBeVisible()
    expect(screen.getByText('late-proposal')).toBeVisible()
    expect(screen.getByText('late-home-acceptance')).toBeVisible()
    expect(screen.getByText('late-away-acceptance')).toBeVisible()
    expect(screen.getAllByText('reportAcceptance')).toHaveLength(2)
    expect(screen.getByText('home-captain-public')).toBeVisible()
    expect(screen.getByText('away-captain-public')).toBeVisible()
    expect(screen.getByText('home-envelope-signature')).toBeVisible()
    expect(screen.getByText('away-envelope-signature')).toBeVisible()
    expect(screen.getAllByText(addressA).length).toBeGreaterThan(1)
    expect(screen.getAllByText(addressB).length).toBeGreaterThan(1)
    expect(screen.getByText(approvalSignatureA)).toBeVisible()
    expect(screen.getByText(approvalSignatureB)).toBeVisible()
    expect(screen.getByText('Showing 8 of 12 accepted events.')).toBeVisible()
    expect(screen.getByText('4 events are omitted from this bounded chronology; report workflow evidence above remains complete.')).toBeVisible()
  })

  it('uses overflow-safe long value styling and portable base URLs', () => {
    render(<ProofPage manifest={verifiedManifest()} media={defaultMediaConfig} />)

    const receipt = screen.getAllByText(hashA)[0]
    expect(receipt).toHaveClass('code-value')
    expect(receipt).toHaveClass('break-anywhere')
    expect(assetUrl('proof.json', '/matchseal/')).toBe('/matchseal/proof.json')
    expect(assetUrl('matchseal-logo-transparent-v1.png', './')).toBe('./matchseal-logo-transparent-v1.png')
  })
})
