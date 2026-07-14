import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { basename, join } from 'node:path'

import {
  ACCEPT_REPORT_ACTION,
  FixtureSchema,
  approvalTypedData,
  canonicalBytes,
  computeFixtureConfigurationHash,
  computeReportHash,
  deriveSettlementReadiness,
  emptyFixtureState,
  reduceFixture,
  type Fixture,
  type MatchEvent,
  type MatchRole
} from '@matchseal/domain'
import { adaptProofBindings, summarizeProof, type ReceiptEvidence } from '@matchseal/proof'
import {
  snapshotVaultAction,
  type ApprovalEvidence,
  type ApprovalRequest,
  type VaultAction,
  type VerifiedActionEvidence
} from '@matchseal/wallet'
import type { Address, Hex } from 'viem'

import {
  DesktopError,
  type CommandName,
  type EventDraft,
  type RendererEvent,
  type RoleProfile,
  type WorkspaceSnapshot
} from '../shared/contracts.js'

interface SigningIdentityRecord {
  readonly publicKey: string
  readonly signingMaterial: string
}

interface ApprovalContextDetails extends Omit<ApprovalRequest, 'captain' | 'reportHash' | 'nonce' | 'deadline'> {
  readonly chainIdNumber: number
  readonly assetAddress: Address
  readonly runtimeCodeHash: Hex
  readonly organizer: Address
  readonly referee: Address
  readonly homeCaptain: Address
  readonly awayCaptain: Address
  readonly maxTotalFee?: bigint
}

interface RoomSnapshotLike {
  readonly fixtureId: string
  readonly peerId?: string
  readonly networkStatus?: 'connecting' | 'online' | 'offline'
  readonly connectedPeerCount?: number
  readonly connectionEpoch?: string
  readonly eventCount: number
  readonly quarantineCount: number
  readonly convergenceHash: string
  readonly reportHash: string | null
  readonly peerAckCount: number
  readonly freshPeerAckCount?: number
  readonly converged: boolean
  readonly events: readonly MatchEvent[]
  readonly report?: import('@matchseal/domain').MatchReport | null
  readonly peerAcknowledgments?: readonly { readonly writerKey: string; readonly convergenceHash: string }[]
}

interface FinancialRoomGuard {
  readonly fixtureId: string
  readonly convergenceHash: string
  readonly eventCount: number
  readonly connectionEpoch: string | null
}

interface ReservedLocalEventLike {
  readonly eventId: string
  readonly eventType: MatchEvent['eventType']
  readonly lamportTime: number
  readonly previousEventHash: string | null
  materialize(payload?: { readonly transactionHash: string }): Promise<MatchEvent>
}

interface RoomFacade {
  readonly role: MatchRole
  readonly signingPublicKey: string
  append(event: unknown): Promise<void>
  appendLocalEvent(draft: Omit<MatchEvent, 'fixtureId' | 'writerPublicKey' | 'writerRole' | 'signature' | 'lamportTime' | 'previousEventHash'>): Promise<MatchEvent>
  reserveLocalEvents(request: {
    readonly operationKey: string
    readonly operationBaseKey?: string
    readonly attemptGeneration?: number
    readonly walletAction?: Readonly<Record<string, unknown>>
    readonly actionFingerprint: string
    readonly events: ReadonlyArray<{
      readonly eventType: MatchEvent['eventType']
      readonly staticPayload?: Readonly<Record<string, unknown>>
      readonly dynamicTransactionHash?: boolean
    }>
  }): Promise<readonly ReservedLocalEventLike[]>
  cancelLocalEvents(
    operationKey: string,
    actionFingerprint: string,
    walletProof: {
      readonly actionId: string
      readonly operationFingerprint?: string
      readonly state: 'cancelled'
    }
  ): Promise<void>
  failLocalEvents?(operationKey: string, actionFingerprint: string, walletProof: {
    readonly actionId: string
    readonly operationFingerprint: string
    readonly state: 'reverted'
    readonly transactionHash: string
  }): Promise<void>
  loadLocalEventOperation?(operationBaseKey: string): Promise<{
    readonly operationKey: string
    readonly operationBaseKey: string
    readonly attemptGeneration: number
    readonly walletAction: Readonly<Record<string, unknown>>
    readonly actionFingerprint: string
    readonly status: 'pending' | 'completed' | 'cancelled' | 'reverted'
    readonly reservations: readonly ReservedLocalEventLike[]
  } | null>
  snapshot(): Promise<RoomSnapshotLike>
  sign(draft: Omit<MatchEvent, 'fixtureId' | 'writerPublicKey' | 'writerRole' | 'signature'>): MatchEvent
  eventHash(event: MatchEvent): string
  invite(options: { readonly role: Exclude<MatchRole, 'organizer'>; readonly expiresAt: number }): Promise<string>
  close(): Promise<void>
}

interface AssistantFacade {
  load?(): Promise<void>
  draftIncident(note: string): Promise<unknown>
  retrieveRuleCards(query: string): readonly unknown[]
  status(): { readonly lifecycle: string; readonly lastErrorCode?: string | null; readonly modelId?: string | null }
  close(): Promise<void>
}

interface CloseableFacade { close(): Promise<void> }

interface WalletActionState {
  readonly actionId?: Hex
  readonly state: string
  readonly hash?: Hex
  readonly evidence?: VerifiedActionEvidence
}

interface ReservedFinancialOperation {
  readonly operationBaseKey: string
  readonly operationKey: string
  readonly actionFingerprint: Hex
  readonly attemptGeneration: number
  readonly action: VaultAction
  readonly reservations: readonly ReservedLocalEventLike[]
}

interface WalletFacade {
  status(): {
    readonly readiness: string
    readonly address?: Address
    readonly lastTransaction?: null | { readonly hash: Hex; readonly state: string }
  }
  verifyReadiness(): Promise<{
    readonly readiness: 'ready'
    readonly allowance: {
      readonly exact: boolean
      readonly sufficient: boolean
      readonly amount?: bigint
      readonly required?: bigint
    }
  }>
  readBalance?(): Promise<{ readonly native: bigint; readonly token: bigint }>
  readApprovalTerms?(captain: 'home' | 'away'): Promise<{ readonly nonce: bigint; readonly deadline: bigint }>
  estimateVaultAction?(action: VaultAction): Promise<unknown>
  sendVaultAction(action: VaultAction): Promise<WalletActionState>
  waitForReceipt(action: VaultAction, hash: Hex): Promise<WalletActionState>
  reconcileVaultAction(action: VaultAction): Promise<WalletActionState>
  signApproval(input: ApprovalRequest): Promise<ApprovalEvidence>
  close(): Promise<void>
}

interface RoomFactoryOptions {
  readonly mode: 'create' | 'join'
  readonly storage: string
  readonly role: MatchRole
  readonly signingIdentity: SigningIdentityRecord
  readonly fixture?: Fixture
  readonly invite?: string
  readonly signal?: AbortSignal
  readonly onCreated?: (room: CloseableFacade) => void | (() => void)
}

export interface ManagerDependencies {
  readonly userData: string
  readonly createProfile: (role: MatchRole) => Promise<RoleProfile>
  readonly getProfile: (role: MatchRole) => Promise<RoleProfile | null>
  readonly loadSigningIdentity: (role: MatchRole) => Promise<SigningIdentityRecord | null>
  readonly fixtureFromInvite: (invite: string) => Promise<Fixture>
  readonly createRoom: (options: RoomFactoryOptions) => Promise<RoomFacade>
  readonly createAssistant: () => Promise<AssistantFacade>
  readonly createWallet: (
    fixture: Fixture,
    role: MatchRole,
    lifecycle?: { readonly signal: AbortSignal; readonly onCreated: (wallet: CloseableFacade) => void | (() => void) }
  ) => Promise<WalletFacade>
  readonly readProofTemplate: () => Promise<Record<string, unknown>>
  readonly readQvacSmoke: () => Promise<Record<string, unknown> | null>
  readonly p2pHyperswarmVersion: () => Promise<string>
  readonly projectProof: (source: unknown) => unknown
  readonly summarizeProof: typeof summarizeProof
  readonly chooseProofPath: (defaultName: string) => Promise<string | null>
  readonly writeProofAtomic: (path: string, contents: string) => Promise<void>
  readonly assetReadiness: () => Promise<{
    readonly model: 'ready' | 'missing' | 'unavailable' | 'error'
    readonly rules: 'ready' | 'missing' | 'unavailable' | 'error'
  }>
  readonly approvalContext: (fixtureId: string) => ApprovalContextDetails
  readonly recoverApprovalSigner: (request: {
    readonly typedData: Record<string, unknown>
    readonly signature: Hex
  }) => Promise<Address>
  readonly now: () => Date
  readonly nextId: () => string
  readonly closeTimeoutMs?: number
  readonly snapshotPollMs?: number
}

interface VerifiedReceiptRecord {
  readonly purpose: 'funding' | 'settlement' | 'dispute' | 'refund' | 'timeout'
  readonly txHash: Hex
  readonly verifiedAt: string
  readonly evidence?: VerifiedActionEvidence
}

interface FixtureSession {
  readonly fixture: Fixture
  readonly room: RoomFacade
  readonly fee: bigint
  assistant: AssistantFacade | null
  assistantPromise: Promise<AssistantFacade> | null
  wallet: WalletFacade | null
  walletPromise: Promise<WalletFacade> | null
  readonly verifiedReceipts: VerifiedReceiptRecord[]
  transactionCommand: WorkspaceSnapshot['transaction']['command']
  transactionPhase: WorkspaceSnapshot['transaction']['phase']
  transactionHash: Hex | null
  snapshotMonitorTimer: ReturnType<typeof setTimeout> | null
  snapshotMonitorSignature: string | null
  closed: boolean
}

type PublicRole = Exclude<MatchRole, 'organizer'>

type CommandCapability = WorkspaceSnapshot['capabilities']['commands'][CommandName]

function publicAction(state: WalletActionState): { readonly state: string; readonly hash?: string } {
  return { state: state.state, ...(state.hash === undefined ? {} : { hash: state.hash }) }
}

function publicEvents(snapshot: RoomSnapshotLike) {
  return snapshot.events.map((event) => ({
    eventId: event.eventId,
    writerRole: event.writerRole,
    lamportTime: event.lamportTime,
    eventType: event.eventType,
    payload: event.payload,
    createdAt: event.createdAt
  }))
}

function commandForAction(action: VaultAction): WorkspaceSnapshot['transaction']['command'] {
  switch (action.kind) {
    case 'approveFunding':
    case 'fund': return 'fundFixture'
    case 'proposeReport': return 'proposeReport'
    case 'openDispute': return 'openDispute'
    case 'resolveDispute': return 'resolveDispute'
    case 'refund': return 'refundFixture'
    case 'finalizeDisputeTimeout': return 'finalizeDisputeTimeout'
    case 'settle': return 'settleFixture'
  }
}

function publicTransactionPhase(state: string): WorkspaceSnapshot['transaction']['phase'] {
  switch (state) {
    case 'submitted': return 'submitting'
    case 'pending': return 'pending'
    case 'confirmed': return 'confirmed'
    case 'reverted': return 'reverted'
    case 'unknown': return 'unknown'
    case 'cancelled': return 'cancelled'
    default: return 'idle'
  }
}

function roleForCaptain(captain: 'home' | 'away'): 'homeCaptain' | 'awayCaptain' {
  return captain === 'home' ? 'homeCaptain' : 'awayCaptain'
}

function reasonHash(reason: string): Hex {
  return `0x${createHash('sha256').update(reason, 'utf8').digest('hex')}`
}

function actionWithGeneration(action: VaultAction, attemptGeneration: number): VaultAction {
  return snapshotVaultAction({ ...action, attemptGeneration } as VaultAction)
}

function reportHashForStoredAction(action: VaultAction): Hex | undefined {
  switch (action.kind) {
    case 'proposeReport': return action.expectedReportHash ?? action.reportHash
    case 'settle': return action.expectedReportHash ?? action.homeApproval.reportHash
    case 'openDispute':
    case 'resolveDispute':
    case 'finalizeDisputeTimeout': return action.expectedReportHash
    default: return undefined
  }
}

function walletActionMaterial(action: VaultAction): Readonly<Record<string, unknown>> {
  const snapshot = snapshotVaultAction(action)
  return JSON.parse(JSON.stringify(snapshot, (_key, value: unknown) =>
    typeof value === 'bigint' ? value.toString(10) : value)) as Record<string, unknown>
}

function walletActionFromMaterial(material: Readonly<Record<string, unknown>>): VaultAction {
  const generation = material['attemptGeneration']
  const common = { attemptGeneration: generation }
  let candidate: VaultAction
  switch (material['kind']) {
    case 'approveFunding':
      candidate = { kind: 'approveFunding', amount: BigInt(String(material['amount'])), ...common } as VaultAction
      break
    case 'fund':
    case 'refund':
      candidate = { kind: material['kind'], ...common } as VaultAction
      break
    case 'proposeReport':
      candidate = {
        kind: 'proposeReport',
        reportHash: material['reportHash'],
        expectedReportHash: material['expectedReportHash'],
        ...common
      } as VaultAction
      break
    case 'openDispute':
      candidate = {
        kind: 'openDispute', reasonHash: material['reasonHash'],
        expectedReportHash: material['expectedReportHash'], ...common
      } as VaultAction
      break
    case 'resolveDispute':
      candidate = {
        kind: 'resolveDispute', outcome: material['outcome'], reasonHash: material['reasonHash'],
        expectedReportHash: material['expectedReportHash'], ...common
      } as VaultAction
      break
    case 'finalizeDisputeTimeout':
      candidate = {
        kind: 'finalizeDisputeTimeout', expectedReportHash: material['expectedReportHash'], ...common
      } as VaultAction
      break
    case 'settle': {
      const reviveApproval = (value: unknown) => {
        const approval = value as Record<string, unknown>
        return {
          reportHash: approval['reportHash'], nonce: BigInt(String(approval['nonce'])),
          deadline: BigInt(String(approval['deadline'])), signature: approval['signature']
        }
      }
      candidate = {
        kind: 'settle',
        homeApproval: reviveApproval(material['homeApproval']),
        awayApproval: reviveApproval(material['awayApproval']),
        expectedReportHash: material['expectedReportHash'],
        ...common
      } as VaultAction
      break
    }
    default:
      throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'stored-wallet-action-invalid')
  }
  const parsed = snapshotVaultAction(candidate)
  if (Buffer.from(canonicalBytes(walletActionMaterial(parsed))).toString('hex') !==
    Buffer.from(canonicalBytes(material)).toString('hex')) {
    throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'stored-wallet-action-mismatch')
  }
  return parsed
}

function closeWithTimeout(close: () => void | Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timeout = setTimeout(resolve, timeoutMs)
    void Promise.resolve()
      .then(close)
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timeout)
        resolve()
      })
  })
}

function closeWithDeadline(close: () => void | Promise<void>, deadlineMs: number): Promise<void> {
  return closeWithTimeout(close, Math.max(1, deadlineMs - Date.now()))
}

export class DesktopServiceManager {
  readonly #dependencies: ManagerDependencies
  readonly #subscribers = new Set<(event: RendererEvent) => void>()
  #session: FixtureSession | null = null
  #queue: Promise<unknown> = Promise.resolve()
  #closePromise: Promise<void> | null = null
  #terminalState: 'open' | 'closing' | 'closed' = 'open'
  #generation = 0
  readonly #abortController = new AbortController()
  readonly #provisionalRooms = new Set<CloseableFacade>()
  readonly #provisionalWallets = new Set<CloseableFacade>()

  constructor(dependencies: ManagerDependencies) {
    this.#dependencies = dependencies
  }

  #assertOpen(): void {
    if (this.#terminalState !== 'open') throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'closed')
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    this.#assertOpen()
    const run = this.#queue.then(async () => {
      this.#assertOpen()
      return operation()
    })
    this.#queue = run.catch(() => undefined)
    return run
  }

  #sessionFor(fixtureId: string): FixtureSession {
    this.#assertOpen()
    if (this.#session?.fixture.fixtureId !== fixtureId || this.#session.closed) {
      throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'missing')
    }
    return this.#session
  }

  async #workspaceSnapshot(session: FixtureSession): Promise<WorkspaceSnapshot> {
    const [snapshot, assets] = await Promise.all([
      session.room.snapshot(),
      this.#dependencies.assetReadiness()
    ])
    const state = reduceFixture(snapshot.events, emptyFixtureState(session.fixture))
    const context = this.#dependencies.approvalContext(session.fixture.fixtureId)
    if (session.wallet === null && session.walletPromise === null && !session.closed) {
      void this.#walletFor(session)
        .then(() => this.#notifySnapshotBestEffort(session))
        .catch(() => this.#notifySnapshotBestEffort(session))
    }
    if (session.assistant === null && session.assistantPromise === null && !session.closed) {
      void this.#assistantFor(session).catch(() => this.#notifySnapshotBestEffort(session))
    }
    const wallet: WalletFacade | null = session.wallet
    let walletReadiness: Awaited<ReturnType<WalletFacade['verifyReadiness']>> | null = null
    let balance: { readonly native: bigint; readonly token: bigint } | null = null
    if (wallet !== null) try {
      walletReadiness = await wallet.verifyReadiness()
      balance = wallet.readBalance === undefined ? null : await wallet.readBalance()
    } catch {
      walletReadiness = null
    }
    const hasTransactionGas = balance === null ? walletReadiness !== null : balance.native > 0n
    const hasFixtureTokens = balance === null ? walletReadiness !== null : balance.token >= session.fee
    const walletPhase: WorkspaceSnapshot['wallet']['phase'] = wallet === null
      ? (session.walletPromise === null ? 'unavailable' : 'initializing')
      : walletReadiness === null ? 'unavailable'
        : hasTransactionGas && hasFixtureTokens ? 'ready' : 'needs-test-funds'
    const assistantStatus = session.assistant?.status()
    const qvacPhase: WorkspaceSnapshot['qvac']['phase'] = assistantStatus?.lifecycle === 'ready'
      ? 'ready'
      : assistantStatus?.lifecycle === 'loading' ? 'downloading'
        : assistantStatus?.lastErrorCode != null || assets.model === 'error' ? 'error' : 'absent'
    const liveConverged = snapshot.converged && (snapshot.freshPeerAckCount === undefined ||
      snapshot.freshPeerAckCount >= snapshot.peerAckCount)
    const localPendingEventCount = liveConverged
      ? 0
      : snapshot.events.filter((event) => event.writerRole === session.room.role).length
    const networkStatus = snapshot.networkStatus ?? (snapshot.peerId === 'disconnected' ? 'offline' : 'online')
    const syncPhase: WorkspaceSnapshot['sync']['phase'] = session.closed || this.#terminalState === 'closed'
      ? 'closed'
      : networkStatus === 'offline' ? 'offline-unsynced'
        : networkStatus === 'connecting' ? 'connecting'
          : liveConverged ? 'converged' : snapshot.eventCount > 0 ? 'online-unconverged' : 'connecting'
    const unresolvedDisputes = state.unresolvedDisputeEventIds.flatMap((eventId) => {
      const event = state.timeline.find((candidate) => candidate.eventId === eventId)
      if (event?.eventType !== 'reportDispute') return []
      return [{
        eventId,
        raisedBy: event.writerRole === 'homeCaptain' ? 'home' as const : 'away' as const,
        reasonHash: event.payload.reasonHash as Hex
      }]
    })
    const settlementEvent = state.settlementReceiptEventId === null
      ? null
      : state.timeline.find((event) => event.eventId === state.settlementReceiptEventId) ?? null
    const settlement = settlementEvent !== null && 'transactionHash' in settlementEvent.payload
      ? { eventId: settlementEvent.eventId, transactionHash: settlementEvent.payload.transactionHash as Hex }
      : null
    const verifiedReceiptCount = session.verifiedReceipts.filter((receipt) => receipt.evidence !== undefined).length
    const fixtureConfigHash = computeFixtureConfigurationHash(session.fixture)
    const settlementReceiptVerified = settlementEvent?.eventType === 'settlementReceipt' &&
      typeof settlementEvent.payload.transactionHash === 'string' &&
      typeof settlementEvent.payload.reportHash === 'string' &&
      session.verifiedReceipts.some((receipt) => {
        const evidence = receipt.evidence
        if (evidence === undefined ||
          receipt.txHash.toLowerCase() !== settlementEvent.payload.transactionHash.toLowerCase() ||
          evidence.txHash.toLowerCase() !== settlementEvent.payload.transactionHash.toLowerCase() ||
          evidence.destination.toLowerCase() !== context.verifyingContract.toLowerCase() ||
          evidence.contractFixtureId.toLowerCase() !== context.fixtureId.toLowerCase() ||
          evidence.fixtureConfigHash.toLowerCase() !== fixtureConfigHash.toLowerCase() ||
          !('reportHash' in evidence) ||
          evidence.reportHash.toLowerCase() !== settlementEvent.payload.reportHash.toLowerCase()) return false
        if (settlementEvent.payload.action === 'settle') return evidence.kind === 'settle'
        return settlementEvent.payload.action === 'resolveDispute' &&
          settlementEvent.payload.outcome === 'PAY_REFEREE' &&
          typeof settlementEvent.payload.reasonHash === 'string' &&
          evidence.kind === 'resolveDispute' && evidence.outcome === 'PAY_REFEREE' &&
          evidence.reasonHash.toLowerCase() === settlementEvent.payload.reasonHash.toLowerCase()
      })

    const deny = (reason: Extract<CommandCapability, { allowed: false }>['reason']): CommandCapability => ({
      allowed: false,
      reason
    })
    const transactionReview = (
      recipientAddress: Address,
      amountUnits: bigint
    ): Extract<CommandCapability, { allowed: true }>['review'] => ({
      kind: 'transaction',
      role: session.room.role,
      fixtureId: session.fixture.fixtureId,
      chainId: 11_155_111,
      chainName: 'Sepolia',
      contractAddress: context.verifyingContract,
      recipientAddress,
      assetAddress: context.assetAddress,
      amountUnits: amountUnits.toString(10),
      maxNetworkFeeUnits: (context.maxTotalFee ?? 0n).toString(10)
    })
    const allowTransaction = (recipient: Address, amount: bigint): CommandCapability => ({
      allowed: true,
      review: transactionReview(recipient, amount)
    })
    const commonFinancialDenial = (role: MatchRole): CommandCapability | null => {
      if (settlement !== null) return deny('TERMINAL')
      if (syncPhase !== 'converged') return deny(syncPhase === 'connecting'
        ? 'CONNECTING'
        : syncPhase === 'offline-unsynced' ? 'OFFLINE_UNSYNCED' : 'NOT_CONVERGED')
      if (session.transactionPhase === 'submitting' || session.transactionPhase === 'pending') {
        return deny('TRANSACTION_ACTIVE')
      }
      if (session.room.role !== role) return deny('WRONG_ROLE')
      if (wallet === null || wallet.estimateVaultAction === undefined) return deny('WALLET_UNAVAILABLE')
      if (walletReadiness === null) return deny('RPC_UNAVAILABLE')
      if (!hasTransactionGas) return deny('TEST_FUNDS_REQUIRED')
      return null
    }
    const preflight = async (action: VaultAction): Promise<CommandCapability | null> => {
      if (wallet?.estimateVaultAction === undefined) return deny('WALLET_UNAVAILABLE')
      try {
        await wallet.estimateVaultAction(action)
        return null
      } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
        if (code === 'ACTION_NOT_ALLOWED' || code === 'APPROVAL_EXPIRED') return deny('WINDOW_CLOSED')
        if (code === 'RPC_FAILED') return deny('RPC_UNAVAILABLE')
        return deny('WALLET_UNAVAILABLE')
      }
    }
    const allowPreflighted = async (
      command: CommandName,
      action: VaultAction,
      recipient: Address,
      amount: bigint
    ): Promise<CommandCapability> => {
      if (await this.#recoverableActionMatches(session, command, action)) {
        return allowTransaction(recipient, amount)
      }
      return (await preflight(action)) ?? allowTransaction(recipient, amount)
    }
    const proposedIsCurrent = state.proposedReportHash !== null &&
      state.proposedContentRevisionHash === state.currentContentRevisionHash
    const commands = {} as Record<CommandName, CommandCapability>

    const fundDenied = commonFinancialDenial('organizer')
    commands.fundFixture = fundDenied ?? (!state.created || state.funded || state.kickoffEventId !== null
      ? deny('INVALID_CANONICAL_STATE')
      : !hasFixtureTokens ? deny('TEST_FUNDS_REQUIRED')
        : await allowPreflighted('fundFixture', { kind: 'fund' }, context.verifyingContract, session.fee))

    const proposeDenied = commonFinancialDenial('referee')
    commands.proposeReport = proposeDenied ?? (!state.funded || state.fullTimeEventId === null ||
      unresolvedDisputes.length > 0 || snapshot.reportHash === null
      ? deny(snapshot.reportHash === null ? 'REPORT_REQUIRED' : 'INVALID_CANONICAL_STATE')
      : await allowPreflighted('proposeReport', {
          kind: 'proposeReport', reportHash: snapshot.reportHash as Hex, expectedReportHash: snapshot.reportHash as Hex
        }, context.verifyingContract, 0n))

    const approvalCapability = async (captain: 'home' | 'away'): Promise<CommandCapability> => {
      const role = roleForCaptain(captain)
      if (settlement !== null) return deny('TERMINAL')
      if (syncPhase !== 'converged') return deny(syncPhase === 'connecting'
        ? 'CONNECTING'
        : syncPhase === 'offline-unsynced' ? 'OFFLINE_UNSYNCED' : 'NOT_CONVERGED')
      if (session.room.role !== role) return deny('WRONG_ROLE')
      if (wallet === null || wallet.readApprovalTerms === undefined) return deny('WALLET_UNAVAILABLE')
      if (walletReadiness === null) return deny('RPC_UNAVAILABLE')
      if (state.proposedReportHash === null) return deny('REPORT_REQUIRED')
      if (!proposedIsCurrent) return deny('REPORT_STALE')
      if (unresolvedDisputes.length > 0) return deny('DISPUTE_OPEN')
      if (state.reportAcceptances[captain] === state.proposedReportHash) return deny('APPROVAL_ALREADY_RECORDED')
      try {
        const terms = await wallet.readApprovalTerms(captain)
        return {
          allowed: true,
          review: {
            kind: 'signature',
            role,
            fixtureId: session.fixture.fixtureId,
            chainId: 11_155_111,
            contractAddress: context.verifyingContract,
            reportHash: state.proposedReportHash as Hex,
            nonce: terms.nonce.toString(10),
            deadline: terms.deadline.toString(10)
          }
        }
      } catch {
        return deny('WINDOW_CLOSED')
      }
    }
    commands['acceptReport:home'] = await approvalCapability('home')
    commands['acceptReport:away'] = await approvalCapability('away')

    const disputeCapability = async (captain: 'home' | 'away'): Promise<CommandCapability> => {
      const denied = commonFinancialDenial(roleForCaptain(captain))
      if (denied !== null) return denied
      if (state.proposedReportHash === null) return deny('REPORT_REQUIRED')
      if (unresolvedDisputes.length > 0) return deny('DISPUTE_OPEN')
      return allowPreflighted(`openDispute:${captain}`, {
        kind: 'openDispute', reasonHash: `0x${'1'.repeat(64)}`, expectedReportHash: state.proposedReportHash as Hex
      }, context.verifyingContract, 0n)
    }
    commands['openDispute:home'] = await disputeCapability('home')
    commands['openDispute:away'] = await disputeCapability('away')

    const resolveDenied = commonFinancialDenial('organizer')
    commands['resolveDispute:PAY_REFEREE'] = resolveDenied ?? (unresolvedDisputes.length === 0 || state.proposedReportHash === null
      ? deny('INVALID_CANONICAL_STATE') : await allowPreflighted('resolveDispute:PAY_REFEREE', {
          kind: 'resolveDispute', outcome: 'PAY_REFEREE', reasonHash: `0x${'1'.repeat(64)}`,
          expectedReportHash: state.proposedReportHash as Hex
        }, context.referee, session.fee))
    commands['resolveDispute:REFUND_ORGANIZER'] = resolveDenied ?? (unresolvedDisputes.length === 0 || state.proposedReportHash === null
      ? deny('INVALID_CANONICAL_STATE') : await allowPreflighted('resolveDispute:REFUND_ORGANIZER', {
          kind: 'resolveDispute', outcome: 'REFUND_ORGANIZER', reasonHash: `0x${'1'.repeat(64)}`,
          expectedReportHash: state.proposedReportHash as Hex
        }, context.organizer, session.fee))

    const refundDenied = commonFinancialDenial('organizer')
    commands.refundFixture = refundDenied ?? (!state.funded || unresolvedDisputes.length > 0
      ? deny('INVALID_CANONICAL_STATE') : await allowPreflighted('refundFixture', { kind: 'refund' }, context.organizer, session.fee))

    const timeoutDenied = commonFinancialDenial(session.room.role)
    commands.finalizeDisputeTimeout = timeoutDenied ?? (unresolvedDisputes.length === 0 || state.proposedReportHash === null
      ? deny('INVALID_CANONICAL_STATE') : await allowPreflighted('finalizeDisputeTimeout', {
          kind: 'finalizeDisputeTimeout', expectedReportHash: state.proposedReportHash as Hex
        }, context.organizer, session.fee))

    const settleDenied = commonFinancialDenial('organizer')
    if (settleDenied !== null) {
      commands.settleFixture = settleDenied
    } else if (!deriveSettlementReadiness(state).ready) {
      commands.settleFixture = deny('INVALID_CANONICAL_STATE')
    } else {
      try {
        const approvals = await this.#replicatedApprovals(session, context)
        commands.settleFixture = await allowPreflighted('settleFixture', {
          kind: 'settle', homeApproval: approvals.home, awayApproval: approvals.away,
          expectedReportHash: approvals.home.reportHash
        }, context.referee, session.fee)
      } catch {
        commands.settleFixture = deny('INVALID_CANONICAL_STATE')
      }
    }

    const capabilityVersion = `0x${createHash('sha256').update(canonicalBytes({
      fixtureId: session.fixture.fixtureId,
      convergenceHash: snapshot.convergenceHash,
      connectionEpoch: snapshot.connectionEpoch ?? null,
      eventCount: snapshot.eventCount,
      currentContentRevisionHash: state.currentContentRevisionHash,
      proposedReportHash: state.proposedReportHash,
      transactionPhase: session.transactionPhase,
      commands
    })).digest('hex')}` as Hex

    return {
      fixture: {
        fixtureId: session.fixture.fixtureId,
        homeTeamName: session.fixture.homeTeamName,
        awayTeamName: session.fixture.awayTeamName,
        refereeFeeUnits: session.fixture.refereeFeeUnits.toString(10),
        localRole: session.room.role
      },
      canonical: {
        eventCount: snapshot.eventCount,
        quarantineCount: snapshot.quarantineCount,
        score: state.score,
        created: state.created,
        funded: state.funded,
        kickoffEventId: state.kickoffEventId,
        fullTimeEventId: state.fullTimeEventId,
        canonicalReportHash: snapshot.reportHash as Hex | null,
        proposedReportHash: state.proposedReportHash as Hex | null,
        currentContentRevisionHash: state.currentContentRevisionHash as Hex,
        proposedContentRevisionHash: state.proposedContentRevisionHash as Hex | null,
        reportAcceptances: {
          home: state.reportAcceptances.home as Hex | null,
          away: state.reportAcceptances.away as Hex | null
        },
        unresolvedDisputes,
        disputeOutcome: state.disputeOutcome === null ? null : {
          reportHash: state.disputeOutcome.reportHash as Hex,
          settlementApproved: state.disputeOutcome.settlementApproved,
          outcome: state.disputeOutcome.outcome,
          resolutionEventId: state.disputeOutcome.resolutionEventId
        },
        settlement
      },
      events: publicEvents(snapshot),
      sync: {
        phase: syncPhase,
        convergenceHash: snapshot.convergenceHash || null,
        peerAckCount: snapshot.peerAckCount,
        localPendingEventCount
      },
      qvac: {
        phase: qvacPhase,
        modelId: assistantStatus?.modelId ?? null,
        progressPercent: null,
        errorCode: assistantStatus?.lastErrorCode ?? null
      },
      wallet: {
        phase: walletPhase,
        address: wallet?.status().address ?? null,
        chainId: 11_155_111,
        chainName: 'Sepolia',
        vaultAddress: context.verifyingContract,
        assetAddress: context.assetAddress,
        nativeUnits: balance?.native.toString(10) ?? null,
        tokenUnits: balance?.token.toString(10) ?? null,
        hasTransactionGas,
        hasFixtureTokens
      },
      transaction: {
        command: session.transactionCommand,
        phase: session.transactionPhase,
        transactionHash: session.transactionHash
      },
      proof: { verifiedReceiptCount, settlementReceiptVerified },
      capabilities: { version: capabilityVersion, commands }
    }
  }

  async #requireCommandCapability(
    session: FixtureSession,
    command: CommandName,
    expectedVersion?: Hex
  ): Promise<CommandCapability> {
    const workspace = await this.#workspaceSnapshot(session)
    if (expectedVersion !== undefined && workspace.capabilities.version.toLowerCase() !== expectedVersion.toLowerCase()) {
      throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'stale-capability-version')
    }
    const capability = workspace.capabilities.commands[command]
    if (capability.allowed) return capability
    const activeCommand = command.startsWith('openDispute:') ? 'openDispute'
      : command.startsWith('resolveDispute:') ? 'resolveDispute'
        : command.startsWith('acceptReport:') ? null : command
    if (capability.reason === 'TRANSACTION_ACTIVE' && activeCommand !== null &&
      session.transactionCommand === activeCommand &&
      (session.transactionPhase === 'submitting' || session.transactionPhase === 'pending')) return capability
    const status = `capability-${capability.reason.toLowerCase().replaceAll('_', '-')}`
    if (capability.reason === 'WRONG_ROLE') throw new DesktopError('AUTHORIZATION_FAILED', undefined, status)
    if (capability.reason === 'RPC_UNAVAILABLE') throw new DesktopError('RPC_UNAVAILABLE', undefined, status)
    if (capability.reason === 'WALLET_UNAVAILABLE' || capability.reason === 'TEST_FUNDS_REQUIRED') {
      throw new DesktopError('WALLET_UNAVAILABLE', undefined, status)
    }
    throw new DesktopError('ROOM_UNAVAILABLE', undefined, status)
  }

  #financialGuardFromSnapshot(session: FixtureSession, snapshot: RoomSnapshotLike): FinancialRoomGuard {
    const networkStatus = snapshot.networkStatus ?? (snapshot.peerId === 'disconnected' ? 'offline' : 'online')
    const fresh = snapshot.freshPeerAckCount === undefined || snapshot.freshPeerAckCount >= snapshot.peerAckCount
    if (snapshot.fixtureId !== session.fixture.fixtureId || networkStatus !== 'online' || !snapshot.converged || !fresh) {
      throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'room-not-live')
    }
    return {
      fixtureId: snapshot.fixtureId,
      convergenceHash: snapshot.convergenceHash,
      eventCount: snapshot.eventCount,
      connectionEpoch: snapshot.connectionEpoch ?? null
    }
  }

  async #captureFinancialRoomGuard(session: FixtureSession): Promise<FinancialRoomGuard> {
    return this.#financialGuardFromSnapshot(session, await session.room.snapshot())
  }

  async #assertFinancialRoomGuard(session: FixtureSession, expected: FinancialRoomGuard): Promise<void> {
    if (session.closed || this.#terminalState !== 'open' || this.#session !== session) {
      throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'room-generation-changed')
    }
    const current = await session.room.snapshot()
    if (session.closed || this.#terminalState !== 'open' || this.#session !== session) {
      throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'room-generation-changed')
    }
    const observed = this.#financialGuardFromSnapshot(session, current)
    if (observed.fixtureId !== expected.fixtureId || observed.convergenceHash !== expected.convergenceHash ||
      observed.eventCount !== expected.eventCount || observed.connectionEpoch !== expected.connectionEpoch) {
      throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'room-generation-changed')
    }
  }

  async #revalidateBeforeFinancialSideEffect(
    session: FixtureSession,
    command: CommandName,
    guard: FinancialRoomGuard,
    expectedVersion?: Hex
  ): Promise<void> {
    await this.#requireCommandCapability(session, command, expectedVersion)
    await this.#assertFinancialRoomGuard(session, guard)
  }

  async #recoverableActionMatches(
    session: FixtureSession,
    command: CommandName,
    candidate: VaultAction
  ): Promise<boolean> {
    if (session.room.loadLocalEventOperation === undefined) return false
    const expectedKind: VaultAction['kind'] | null = command === 'fundFixture' ? 'fund'
      : command === 'proposeReport' ? 'proposeReport'
        : command.startsWith('openDispute:') ? 'openDispute'
          : command.startsWith('resolveDispute:') ? 'resolveDispute'
            : command === 'refundFixture' ? 'refund'
              : command === 'finalizeDisputeTimeout' ? 'finalizeDisputeTimeout'
                : command === 'settleFixture' ? 'settle' : null
    if (expectedKind === null || candidate.kind !== expectedKind) return false
    const stored = await session.room.loadLocalEventOperation(
      `${session.fixture.fixtureId}:${session.room.role}:${expectedKind}`
    )
    if (stored === null || (stored.status !== 'pending' && stored.status !== 'completed')) return false
    let action: VaultAction
    try {
      action = walletActionFromMaterial(stored.walletAction)
    } catch {
      return false
    }
    if (action.kind !== expectedKind) return false
    const storedReport = reportHashForStoredAction(action)
    const candidateReport = reportHashForStoredAction(candidate)
    if (storedReport?.toLowerCase() !== candidateReport?.toLowerCase()) return false
    if (action.kind === 'resolveDispute') {
      if (!command.endsWith(action.outcome) || candidate.kind !== 'resolveDispute' ||
        candidate.outcome !== action.outcome) return false
    }
    if (action.kind === 'settle' && candidate.kind === 'settle') {
      return Buffer.from(canonicalBytes(walletActionMaterial(action))).toString('hex') ===
        Buffer.from(canonicalBytes(walletActionMaterial(actionWithGeneration(
          candidate, action.attemptGeneration ?? 0
        )))).toString('hex')
    }
    return true
  }

  #isActiveGeneration(generation: number): boolean {
    return this.#terminalState === 'open' && this.#generation === generation
  }

  #closeLateRoom(room: CloseableFacade): void {
    void closeWithTimeout(() => room.close(), this.#dependencies.closeTimeoutMs ?? 5_000)
  }

  #registerProvisionalRoom(room: CloseableFacade): () => void {
    if (this.#terminalState !== 'open') {
      this.#closeLateRoom(room)
      return () => undefined
    }
    this.#provisionalRooms.add(room)
    return () => { this.#provisionalRooms.delete(room) }
  }

  #registerProvisionalWallet(wallet: CloseableFacade): () => void {
    if (this.#terminalState !== 'open') {
      void closeWithTimeout(() => wallet.close(), this.#dependencies.closeTimeoutMs ?? 5_000)
      return () => undefined
    }
    this.#provisionalWallets.add(wallet)
    return () => { this.#provisionalWallets.delete(wallet) }
  }

  async createProfile(input: { readonly role: MatchRole }) {
    return this.#enqueue(async () => this.#dependencies.createProfile(input.role))
  }

  async getProfile(input: { readonly role: MatchRole }) {
    this.#assertOpen()
    return this.#dependencies.getProfile(input.role)
  }

  async createFixture(input: {
    readonly fixtureId: string
    readonly homeTeamName: string
    readonly awayTeamName: string
    readonly refereeFeeUnits: string
    readonly refereeProfile: RoleProfile & { readonly role: 'referee' }
    readonly homeCaptainProfile: RoleProfile & { readonly role: 'homeCaptain' }
    readonly awayCaptainProfile: RoleProfile & { readonly role: 'awayCaptain' }
  }) {
    return this.#enqueue(async () => {
      const generation = this.#generation
      const organizerIdentity = await this.#requireIdentity('organizer')
      await this.#assertFixtureRoleWalletAddresses(input.fixtureId, {
        referee: input.refereeProfile.walletAddress as Address,
        homeCaptain: input.homeCaptainProfile.walletAddress as Address,
        awayCaptain: input.awayCaptainProfile.walletAddress as Address
      })
      const distinct = new Set([
        input.refereeProfile.signingPublicKey.toLowerCase(),
        input.homeCaptainProfile.signingPublicKey.toLowerCase(),
        input.awayCaptainProfile.signingPublicKey.toLowerCase()
      ])
      if (distinct.size !== 3) throw new DesktopError('AUTHORIZATION_FAILED', undefined, 'participant-identity-collision')

      const fixture = FixtureSchema.parse({
        fixtureId: input.fixtureId,
        homeTeamName: input.homeTeamName,
        awayTeamName: input.awayTeamName,
        organizerPublicKey: organizerIdentity.publicKey,
        refereePublicKey: input.refereeProfile.signingPublicKey,
        homeCaptainPublicKey: input.homeCaptainProfile.signingPublicKey,
        awayCaptainPublicKey: input.awayCaptainProfile.signingPublicKey,
        refereeFeeUnits: BigInt(input.refereeFeeUnits)
      })

      const room = await this.#dependencies.createRoom({
        mode: 'create',
        storage: join(this.#dependencies.userData, 'fixtures', input.fixtureId, 'organizer'),
        fixture,
        role: 'organizer',
        signingIdentity: organizerIdentity,
        signal: this.#abortController.signal,
        onCreated: (created) => this.#registerProvisionalRoom(created)
      })
      this.#registerProvisionalRoom(room)
      if (!this.#isActiveGeneration(generation)) {
        this.#closeLateRoom(room)
        throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'stale-room')
      }
      const next = await this.#buildSession({
        fixture,
        room
      })

      try {
        if (!this.#isActiveGeneration(generation)) throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'stale-room')
        const initial = await next.room.snapshot()
        const expectedConfigurationHash = computeFixtureConfigurationHash(fixture)
        const existingCreation = initial.events.find((event) => event.eventType === 'fixtureCreated')
        if (existingCreation === undefined) {
          await this.#appendDerivedEvent(next, 'fixtureCreated', { configurationHash: expectedConfigurationHash })
        } else if (existingCreation.payload.configurationHash !== expectedConfigurationHash) {
          throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'fixture-configuration-mismatch')
        }
        await next.room.snapshot()
        if (!this.#isActiveGeneration(generation)) throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'stale-room')
      } catch (error) {
        await this.#closeSession(next)
        throw error
      }

      await this.#swapSession(next)
      this.#provisionalRooms.delete(room)
      return this.#workspaceSnapshot(next)
    })
  }

  async createRoleInvite(input: { readonly fixtureId: string; readonly role: PublicRole }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      if (session.room.role !== 'organizer') throw new DesktopError('AUTHORIZATION_FAILED')
      const expiresAt = this.#dependencies.now().getTime() + 24 * 60 * 60 * 1_000
      const invite = await session.room.invite({
        role: input.role,
        expiresAt
      })
      return { fixtureId: input.fixtureId, role: input.role, invite, expiresAt: new Date(expiresAt).toISOString() }
    })
  }

  async joinFixture(input: { readonly fixtureId: string; readonly invite: string; readonly role: PublicRole }) {
    return this.#enqueue(async () => {
      const generation = this.#generation
      const fixture = FixtureSchema.parse(await this.#dependencies.fixtureFromInvite(input.invite))
      if (fixture.fixtureId !== input.fixtureId) throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'fixture-mismatch')
      const signingIdentity = await this.#requireIdentity(input.role)
      const room = await this.#dependencies.createRoom({
        mode: 'join',
        storage: join(this.#dependencies.userData, 'fixtures', input.fixtureId, input.role),
        invite: input.invite,
        role: input.role,
        signingIdentity,
        signal: this.#abortController.signal,
        onCreated: (created) => this.#registerProvisionalRoom(created)
      })
      this.#registerProvisionalRoom(room)
      if (!this.#isActiveGeneration(generation)) {
        this.#closeLateRoom(room)
        throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'stale-room')
      }
      const next = await this.#buildSession({
        fixture,
        room
      })

      try {
        if (!this.#isActiveGeneration(generation)) throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'stale-room')
        await next.room.snapshot()
        if (!this.#isActiveGeneration(generation)) throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'stale-room')
      } catch (error) {
        await this.#closeSession(next)
        throw error
      }

      await this.#swapSession(next)
      this.#provisionalRooms.delete(room)
      return this.#workspaceSnapshot(next)
    })
  }

  async appendEvent(input: { readonly fixtureId: string; readonly draft: EventDraft }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      this.#assertDraftAuthorized(session.room.role, input.draft)
      await this.#appendDerivedEvent(session, input.draft.eventType, input.draft.payload)
      return this.#workspaceSnapshot(session)
    })
  }

  async getSnapshot(input: { readonly fixtureId: string }) {
    this.#assertOpen()
    return this.#workspaceSnapshot(this.#sessionFor(input.fixtureId))
  }

  async draftIncident(input: { readonly fixtureId: string; readonly note: string }) {
    return this.#enqueue(async () => {
      this.#sessionFor(input.fixtureId)
      const assistant = await this.#assistantFor(this.#sessionFor(input.fixtureId))
      const draft = await assistant.draftIncident(input.note) as Record<string, unknown>
      if (draft['needsHumanReview'] !== true) throw new DesktopError('MODEL_UNAVAILABLE', undefined, 'unsafe-output')
      return draft
    })
  }

  async fundFixture(input: { readonly fixtureId: string; readonly capabilityVersion?: Hex }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      await this.#requireCommandCapability(session, 'fundFixture', input.capabilityVersion)
      if (session.room.role !== 'organizer') throw new DesktopError('AUTHORIZATION_FAILED')
      const roomGuard = await this.#captureFinancialRoomGuard(session)
      const wallet = await this.#walletFor(session)
      const readiness = await wallet.verifyReadiness()
      const approvalAction = { kind: 'approveFunding', amount: session.fee } as const
      if (!readiness.allowance.exact || !readiness.allowance.sufficient) {
        await this.#revalidateBeforeFinancialSideEffect(session, 'fundFixture', roomGuard, input.capabilityVersion)
        const approval = await wallet.sendVaultAction(approvalAction)
        const approvalResult = await this.#confirmWalletResult(session, wallet, approvalAction, approval, 'funding')
        if (approvalResult.state !== 'confirmed') return publicAction(approvalResult)
      }
      const fundAction = { kind: 'fund' } as const
      const operation = await this.#reserveDerivedEvents(session, fundAction, [
        { eventType: 'fixtureFunded', dynamicTransactionHash: true }
      ])
      const fundedReservation = operation.reservations[0]
      if (fundedReservation === undefined) throw new DesktopError('ROOM_UNAVAILABLE')
      try {
        const funded = await this.#sendOrResumeWalletAction(wallet, operation.action,
          () => this.#revalidateBeforeFinancialSideEffect(session, 'fundFixture', roomGuard))
        const confirmed = await this.#confirmWalletResult(session, wallet, operation.action, funded, 'funding')
        if (confirmed.state !== 'confirmed' || confirmed.hash === undefined) return publicAction(confirmed)
        await this.#materializeReservedEvent(session, fundedReservation, { transactionHash: confirmed.hash })
        return publicAction(confirmed)
      } catch (error) {
        await this.#cancelFinancialOperationIfSafe(session, wallet, fundAction, operation)
        throw error
      }
    })
  }

  async proposeReport(input: { readonly fixtureId: string; readonly capabilityVersion?: Hex }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      await this.#requireCommandCapability(session, 'proposeReport', input.capabilityVersion)
      if (session.room.role !== 'referee') throw new DesktopError('AUTHORIZATION_FAILED')
      const before = await session.room.snapshot()
      const roomGuard = this.#financialGuardFromSnapshot(session, before)
      if (before.report === null || before.report === undefined || before.reportHash === null ||
        computeReportHash(before.report).toLowerCase() !== before.reportHash.toLowerCase()) {
        throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'canonical-report-mismatch')
      }
      const reportHash = before.reportHash as Hex
      const currentState = reduceFixture(before.events, emptyFixtureState(session.fixture))
      const contentRevisionHash = currentState.currentContentRevisionHash as Hex
      const action = {
        kind: 'proposeReport',
        reportHash,
        expectedReportHash: reportHash
      } as const
      const operation = await this.#reserveDerivedEvents(session, action, [{
        eventType: 'reportProposal',
        staticPayload: {
          action: 'proposeReport',
          reportHash,
          contentRevisionHash
        },
        dynamicTransactionHash: true
      }])
      const reservation = operation.reservations[0]
      if (reservation === undefined) throw new DesktopError('ROOM_UNAVAILABLE')
      const wallet = await this.#walletFor(session)
      let confirmed
      try {
        const submitted = await this.#sendOrResumeWalletAction(wallet, operation.action,
          () => this.#revalidateBeforeFinancialSideEffect(session, 'proposeReport', roomGuard, input.capabilityVersion))
        confirmed = await this.#confirmWalletResult(session, wallet, operation.action, submitted, 'dispute')
        if (confirmed.state !== 'confirmed' || confirmed.hash === undefined) return publicAction(confirmed)
        this.#assertVerifiedEvidence(confirmed as { hash: Hex; evidence?: VerifiedActionEvidence }, {
          kind: 'proposeReport', txHash: confirmed.hash, reportHash
        })
        await this.#materializeReservedEvent(session, reservation, { transactionHash: confirmed.hash })
      } catch (error) {
        await this.#cancelFinancialOperationIfSafe(session, wallet, operation.action, operation)
        throw error
      }
      const after = await session.room.snapshot()
      if (after.reportHash === null || after.reportHash.toLowerCase() !== reportHash.toLowerCase()) {
        throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'canonical-report-changed')
      }
      return publicAction(confirmed)
    })
  }

  async acceptReport(input: {
    readonly fixtureId: string
    readonly captain: 'home' | 'away'
    readonly capabilityVersion?: Hex
  }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      const capability = await this.#requireCommandCapability(session, `acceptReport:${input.captain}`, input.capabilityVersion)
      if (!capability.allowed || capability.review?.kind !== 'signature' ||
        capability.review.role !== roleForCaptain(input.captain)) {
        throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'approval-review-missing')
      }
      if (session.room.role !== roleForCaptain(input.captain)) throw new DesktopError('AUTHORIZATION_FAILED')
      const snapshot = await session.room.snapshot()
      const roomGuard = this.#financialGuardFromSnapshot(session, snapshot)
      const state = reduceFixture(snapshot.events, emptyFixtureState(session.fixture))
      if (state.proposedReportHash === null ||
        state.proposedReportHash.toLowerCase() !== capability.review.reportHash.toLowerCase() ||
        state.proposedContentRevisionHash !== state.currentContentRevisionHash ||
        state.unresolvedDisputeEventIds.length > 0) {
        throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'report-not-approvable')
      }
      const wallet = await this.#walletFor(session)
      const context = this.#dependencies.approvalContext(input.fixtureId)
      await this.#revalidateBeforeFinancialSideEffect(
        session, `acceptReport:${input.captain}`, roomGuard, input.capabilityVersion
      )
      const evidence = await wallet.signApproval({
        captain: input.captain,
        chainId: context.chainId,
        verifyingContract: context.verifyingContract,
        fixtureId: context.fixtureId,
        reportHash: capability.review.reportHash as Hex,
        action: context.action,
        nonce: BigInt(capability.review.nonce),
        deadline: BigInt(capability.review.deadline)
      })
      await this.#appendDerivedEvent(session, 'reportAcceptance', {
        reportHash: state.proposedReportHash,
        approval: this.#publicApprovalEvidence(evidence)
      })
      return { captain: evidence.captain, digest: evidence.digest }
    })
  }

  async openDispute(input: { readonly fixtureId: string; readonly captain: 'home' | 'away'; readonly reason: string; readonly capabilityVersion?: Hex }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      await this.#requireCommandCapability(session, `openDispute:${input.captain}`, input.capabilityVersion)
      if (session.room.role !== roleForCaptain(input.captain)) throw new DesktopError('AUTHORIZATION_FAILED')
      const snapshot = await session.room.snapshot()
      const roomGuard = this.#financialGuardFromSnapshot(session, snapshot)
      const state = reduceFixture(snapshot.events, emptyFixtureState(session.fixture))
      if (state.proposedReportHash === null) throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'report-missing')
      const reportHash = state.proposedReportHash as Hex
      const hashedReason = reasonHash(input.reason)
      const wallet = await this.#walletFor(session)
      const action = { kind: 'openDispute', reasonHash: hashedReason, expectedReportHash: reportHash } as const
      const operation = await this.#reserveDerivedEvents(session, action, [{
        eventType: 'reportDispute',
        staticPayload: { reportHash, reasonHash: hashedReason },
        dynamicTransactionHash: true
      }])
      const reservation = operation.reservations[0]
      if (reservation === undefined) throw new DesktopError('ROOM_UNAVAILABLE')
      try {
        const submitted = await this.#sendOrResumeWalletAction(wallet, operation.action,
          () => this.#revalidateBeforeFinancialSideEffect(
            session, `openDispute:${input.captain}`, roomGuard, input.capabilityVersion
          ))
        const confirmed = await this.#confirmWalletResult(session, wallet, operation.action, submitted, 'dispute')
        if (confirmed.state !== 'confirmed' || confirmed.hash === undefined) {
          return { reportHash, ...publicAction(confirmed) }
        }
        this.#assertVerifiedEvidence(confirmed as { hash: Hex; evidence?: VerifiedActionEvidence }, {
          kind: 'openDispute',
          reportHash,
          txHash: confirmed.hash
        })
        await this.#materializeReservedEvent(session, reservation, { transactionHash: confirmed.hash })
        return { reportHash, ...publicAction(confirmed) }
      } catch (error) {
        await this.#cancelFinancialOperationIfSafe(session, wallet, operation.action, operation)
        throw error
      }
    })
  }

  async resolveDispute(input: { readonly fixtureId: string; readonly outcome: 'PAY_REFEREE' | 'REFUND_ORGANIZER'; readonly reason: string; readonly capabilityVersion?: Hex }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      await this.#requireCommandCapability(session, `resolveDispute:${input.outcome}`, input.capabilityVersion)
      if (session.room.role !== 'organizer') throw new DesktopError('AUTHORIZATION_FAILED')
      const hashedReason = reasonHash(input.reason)
      const snapshot = await session.room.snapshot()
      const roomGuard = this.#financialGuardFromSnapshot(session, snapshot)
      const current = reduceFixture(snapshot.events, emptyFixtureState(session.fixture))
      const reportHash = current.proposedReportHash as Hex | null
      if (reportHash === null) throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'report-missing')
      const terminalEventType = input.outcome === 'PAY_REFEREE' ? 'settlementReceipt' : 'organizerRefundReceipt'
      const wallet = await this.#walletFor(session)
      const action = {
        kind: 'resolveDispute', outcome: input.outcome, reasonHash: hashedReason, expectedReportHash: reportHash
      } as const
      const operation = await this.#reserveDerivedEvents(session, action, [{
          eventType: terminalEventType,
          staticPayload: { action: 'resolveDispute', outcome: input.outcome, reasonHash: hashedReason, reportHash },
          dynamicTransactionHash: true
      }])
      const terminalReservation = operation.reservations[0]
      if (terminalReservation === undefined) throw new DesktopError('ROOM_UNAVAILABLE')
      try {
        const submitted = await this.#sendOrResumeWalletAction(wallet, operation.action,
          () => this.#revalidateBeforeFinancialSideEffect(
            session, `resolveDispute:${input.outcome}`, roomGuard, input.capabilityVersion
          ))
        const confirmed = await this.#confirmWalletResult(session, wallet, operation.action, submitted, 'dispute')
        if (confirmed.state !== 'confirmed' || confirmed.hash === undefined) return publicAction(confirmed)
        this.#assertVerifiedEvidence(confirmed as { hash: Hex; evidence?: VerifiedActionEvidence }, {
          kind: 'resolveDispute', txHash: confirmed.hash, reportHash,
          outcome: input.outcome, reasonHash: hashedReason
        })
        await this.#materializeReservedEvent(session, terminalReservation, { transactionHash: confirmed.hash })
        return publicAction(confirmed)
      } catch (error) {
        await this.#cancelFinancialOperationIfSafe(session, wallet, operation.action, operation)
        throw error
      }
    })
  }

  async refundFixture(input: { readonly fixtureId: string; readonly capabilityVersion?: Hex }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      await this.#requireCommandCapability(session, 'refundFixture', input.capabilityVersion)
      if (session.room.role !== 'organizer') throw new DesktopError('AUTHORIZATION_FAILED')
      const roomGuard = await this.#captureFinancialRoomGuard(session)
      const wallet = await this.#walletFor(session)
      const action = { kind: 'refund' } as const
      const operation = await this.#reserveDerivedEvents(session, action, [{
        eventType: 'organizerRefundReceipt',
        staticPayload: { action: 'refund' },
        dynamicTransactionHash: true
      }])
      const reservation = operation.reservations[0]
      if (reservation === undefined) throw new DesktopError('ROOM_UNAVAILABLE')
      try {
        const submitted = await this.#sendOrResumeWalletAction(wallet, operation.action,
          () => this.#revalidateBeforeFinancialSideEffect(session, 'refundFixture', roomGuard, input.capabilityVersion))
        const confirmed = await this.#confirmWalletResult(session, wallet, operation.action, submitted, 'refund')
        if (confirmed.state !== 'confirmed' || confirmed.hash === undefined) return publicAction(confirmed)
        await this.#materializeReservedEvent(session, reservation, { transactionHash: confirmed.hash })
        return publicAction(confirmed)
      } catch (error) {
        await this.#cancelFinancialOperationIfSafe(session, wallet, operation.action, operation)
        throw error
      }
    })
  }

  async finalizeDisputeTimeout(input: { readonly fixtureId: string; readonly capabilityVersion?: Hex }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      await this.#requireCommandCapability(session, 'finalizeDisputeTimeout', input.capabilityVersion)
      if (!['organizer', 'referee', 'homeCaptain', 'awayCaptain'].includes(session.room.role)) throw new DesktopError('AUTHORIZATION_FAILED')
      const wallet = await this.#walletFor(session)
      const snapshot = await session.room.snapshot()
      const roomGuard = this.#financialGuardFromSnapshot(session, snapshot)
      const state = reduceFixture(snapshot.events, emptyFixtureState(session.fixture))
      if (state.proposedReportHash === null) throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'report-missing')
      const action = { kind: 'finalizeDisputeTimeout', expectedReportHash: state.proposedReportHash as Hex } as const
      const operation = await this.#reserveDerivedEvents(session, action, [{
        eventType: 'disputeTimeoutReceipt',
        staticPayload: { action: 'finalizeDisputeTimeout', reportHash: state.proposedReportHash },
        dynamicTransactionHash: true
      }])
      const reservation = operation.reservations[0]
      if (reservation === undefined) throw new DesktopError('ROOM_UNAVAILABLE')
      try {
        const submitted = await this.#sendOrResumeWalletAction(wallet, operation.action,
          () => this.#revalidateBeforeFinancialSideEffect(
            session, 'finalizeDisputeTimeout', roomGuard, input.capabilityVersion
          ))
        const confirmed = await this.#confirmWalletResult(session, wallet, operation.action, submitted, 'timeout')
        if (confirmed.state !== 'confirmed' || confirmed.hash === undefined) return publicAction(confirmed)
        this.#assertVerifiedEvidence(confirmed as { hash: Hex; evidence?: VerifiedActionEvidence }, {
          kind: 'finalizeDisputeTimeout', txHash: confirmed.hash,
          reportHash: state.proposedReportHash as Hex
        })
        await this.#materializeReservedEvent(session, reservation, { transactionHash: confirmed.hash })
        return publicAction(confirmed)
      } catch (error) {
        await this.#cancelFinancialOperationIfSafe(session, wallet, operation.action, operation)
        throw error
      }
    })
  }

  async settleFixture(input: { readonly fixtureId: string; readonly capabilityVersion?: Hex }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      await this.#requireCommandCapability(session, 'settleFixture', input.capabilityVersion)
      if (session.room.role !== 'organizer') throw new DesktopError('AUTHORIZATION_FAILED')
      const roomGuard = await this.#captureFinancialRoomGuard(session)
      const context = this.#dependencies.approvalContext(input.fixtureId)
      const approvals = await this.#replicatedApprovals(session, context)
      const wallet = await this.#walletFor(session)
      const action = {
        kind: 'settle',
        homeApproval: approvals.home,
        awayApproval: approvals.away,
        expectedReportHash: approvals.home.reportHash
      } as const
      const operation = await this.#reserveDerivedEvents(session, action, [{
        eventType: 'settlementReceipt',
        staticPayload: { action: 'settle', reportHash: approvals.home.reportHash },
        dynamicTransactionHash: true
      }])
      const reservation = operation.reservations[0]
      if (reservation === undefined) throw new DesktopError('ROOM_UNAVAILABLE')
      try {
        const submitted = await this.#sendOrResumeWalletAction(wallet, operation.action,
          () => this.#revalidateBeforeFinancialSideEffect(session, 'settleFixture', roomGuard, input.capabilityVersion))
        const confirmed = await this.#confirmWalletResult(session, wallet, operation.action, submitted, 'settlement')
        if (confirmed.state !== 'confirmed' || confirmed.hash === undefined) return publicAction(confirmed)
        this.#assertVerifiedEvidence(confirmed as { hash: Hex; evidence?: VerifiedActionEvidence }, {
          kind: 'settle', txHash: confirmed.hash, reportHash: approvals.home.reportHash
        })
        await this.#materializeReservedEvent(session, reservation, { transactionHash: confirmed.hash })
        return publicAction(confirmed)
      } catch (error) {
        await this.#cancelFinancialOperationIfSafe(session, wallet, operation.action, operation)
        throw error
      }
    })
  }

  async exportProof(input: { readonly fixtureId: string }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      const snapshot = await session.room.snapshot()
      if (snapshot.fixtureId !== input.fixtureId) throw new DesktopError('PROOF_EXPORT_FAILED', undefined, 'fixture-mismatch')

      const projected = this.#dependencies.projectProof(await this.#buildProofSource(session, snapshot))
      const defaultName = `matchseal-${session.fixture.fixtureId}-proof.json`
      const path = await this.#dependencies.chooseProofPath(defaultName)
      if (path === null) return { canceled: true }
      await this.#dependencies.writeProofAtomic(path, `${JSON.stringify(projected, null, 2)}\n`)
      const projectedReceipts = typeof projected === 'object' && projected !== null &&
        Array.isArray((projected as { readonly receipts?: unknown }).receipts)
        ? (projected as { readonly receipts: readonly unknown[] }).receipts
        : []
      const verifiedReceiptCount = projectedReceipts.filter((receipt) =>
        typeof receipt === 'object' && receipt !== null &&
        (receipt as { readonly verificationStatus?: unknown }).verificationStatus === 'verified').length
      return {
        canceled: false,
        fileName: basename(path),
        verifiedReceiptCount
      }
    })
  }

  async readiness() {
    const assets = await this.#dependencies.assetReadiness()
    const assistantStatus = this.#session?.assistant?.status()
    const model = assistantStatus?.lifecycle === 'ready' ? 'ready'
      : assistantStatus?.lastErrorCode != null ? 'error' : assets.model
    const walletStatus = this.#session?.wallet?.status()
    return {
      room: this.#terminalState === 'closed'
        ? 'closed'
        : this.#session === null ? 'missing' : 'ready',
      model,
      rules: assets.rules,
      wallet: this.#session?.walletPromise !== null && this.#session?.wallet === null
        ? 'initializing'
        : walletStatus?.readiness === 'ready' ? 'ready' : 'missing',
      rpc: walletStatus?.readiness === 'ready' ? 'ready' : 'unavailable'
    } as const
  }

  subscribe(callback: (event: RendererEvent) => void): () => void {
    this.#subscribers.add(callback)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.#subscribers.delete(callback)
    }
  }

  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise
    this.#generation += 1
    this.#terminalState = 'closing'
    this.#abortController.abort()
    this.#subscribers.clear()
    this.#closePromise = (async () => {
      const deadlineMs = Date.now() + (this.#dependencies.closeTimeoutMs ?? 5_000)
      const session = this.#session
      this.#session = null
      const provisional = [
        ...this.#provisionalWallets,
        ...this.#provisionalRooms
      ]
      this.#provisionalWallets.clear()
      this.#provisionalRooms.clear()
      await Promise.all([
        session === null ? Promise.resolve() : this.#closeSession(session, deadlineMs),
        ...provisional.map((service) => closeWithDeadline(() => service.close(), deadlineMs))
      ])
      this.#terminalState = 'closed'
    })()
    return this.#closePromise
  }

  async #buildSession(input: { readonly fixture: Fixture; readonly room: RoomFacade }): Promise<FixtureSession> {
    return {
      fixture: input.fixture,
      room: input.room,
      fee: input.fixture.refereeFeeUnits,
      assistant: null,
      assistantPromise: null,
      wallet: null,
      walletPromise: null,
      verifiedReceipts: [],
      transactionCommand: null,
      transactionPhase: 'idle',
      transactionHash: null,
      snapshotMonitorTimer: null,
      snapshotMonitorSignature: null,
      closed: false
    }
  }

  async #swapSession(next: FixtureSession): Promise<void> {
    const previous = this.#session
    this.#session = next
    this.#provisionalRooms.delete(next.room)
    if (previous !== null) await this.#closeSession(previous)
    await this.#startSnapshotMonitor(next).catch(() => undefined)
  }

  async #requireIdentity(role: MatchRole): Promise<SigningIdentityRecord> {
    const identity = await this.#dependencies.loadSigningIdentity(role)
    if (identity === null) throw new DesktopError('PROFILE_UNAVAILABLE', undefined, role)
    return identity
  }

  async #assertFixtureRoleWalletAddresses(
    fixtureId: string,
    participants: {
      readonly referee: Address
      readonly homeCaptain: Address
      readonly awayCaptain: Address
    }
  ): Promise<void> {
    const [organizerProfile, context] = await Promise.all([
      this.#dependencies.getProfile('organizer'),
      Promise.resolve(this.#dependencies.approvalContext(fixtureId))
    ])
    if (organizerProfile === null) throw new DesktopError('PROFILE_UNAVAILABLE', undefined, 'organizer')
    const expected = {
      organizer: context.organizer,
      referee: context.referee,
      homeCaptain: context.homeCaptain,
      awayCaptain: context.awayCaptain
    } as const
    const actual = {
      organizer: organizerProfile.walletAddress,
      ...participants
    } as const
    for (const role of ['organizer', 'referee', 'homeCaptain', 'awayCaptain'] as const) {
      if (actual[role].toLowerCase() !== expected[role].toLowerCase()) {
        throw new DesktopError('AUTHORIZATION_FAILED', undefined, `${role}-wallet-address-mismatch`)
      }
    }
  }

  async #assistantFor(session: FixtureSession): Promise<AssistantFacade> {
    if (session.assistant !== null) return session.assistant
    if (session.assistantPromise !== null) return session.assistantPromise
    session.assistantPromise = this.#dependencies.createAssistant()
      .then((assistant) => {
        if (session.closed || this.#terminalState !== 'open') {
          void closeWithTimeout(() => assistant.close(), this.#dependencies.closeTimeoutMs ?? 5_000)
          throw new DesktopError('SERVICE_INITIALIZATION_FAILED')
        }
        session.assistant = assistant
        void this.#notifySnapshotBestEffort(session)
        if (assistant.load !== undefined) {
          void assistant.load()
            .then(() => this.#notifySnapshotBestEffort(session))
            .catch(() => this.#notifySnapshotBestEffort(session))
        }
        return assistant
      })
      .finally(() => { session.assistantPromise = null })
    return session.assistantPromise
  }

  async #walletFor(session: FixtureSession): Promise<WalletFacade> {
    if (session.wallet !== null) return session.wallet
    if (session.walletPromise !== null) return session.walletPromise
    session.walletPromise = this.#dependencies.createWallet(session.fixture, session.room.role, {
      signal: this.#abortController.signal,
      onCreated: (wallet) => this.#registerProvisionalWallet(wallet)
    })
      .then(async (wallet) => {
        this.#registerProvisionalWallet(wallet)
        try {
          await wallet.verifyReadiness()
        } catch (error) {
          void closeWithTimeout(() => wallet.close(), this.#dependencies.closeTimeoutMs ?? 5_000)
          throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'readiness-verification-failed')
        }
        if (session.closed || this.#terminalState !== 'open') {
          void closeWithTimeout(() => wallet.close(), this.#dependencies.closeTimeoutMs ?? 5_000)
          throw new DesktopError('SERVICE_INITIALIZATION_FAILED')
        }
        session.wallet = wallet
        this.#provisionalWallets.delete(wallet)
        return wallet
      })
      .finally(() => { session.walletPromise = null })
    return session.walletPromise
  }

  #snapshotMonitorKey(session: FixtureSession, snapshot: RoomSnapshotLike): string {
    const assistant = session.assistant?.status()
    const wallet = session.wallet?.status()
    return createHash('sha256').update(canonicalBytes({
      assistant: assistant === undefined ? null : {
        lifecycle: assistant.lifecycle,
        modelId: assistant.modelId ?? null,
        errorCode: assistant.lastErrorCode ?? null
      },
      convergenceHash: snapshot.convergenceHash,
      connectionEpoch: snapshot.connectionEpoch ?? null,
      eventCount: snapshot.eventCount,
      peerAckCount: snapshot.peerAckCount,
      freshPeerAckCount: snapshot.freshPeerAckCount ?? null,
      peerId: snapshot.peerId ?? null,
      networkStatus: snapshot.networkStatus ?? null,
      connectedPeerCount: snapshot.connectedPeerCount ?? null,
      wallet: wallet === undefined ? null : {
        address: wallet.address ?? null,
        readiness: wallet.readiness,
        transactionHash: wallet.lastTransaction?.hash ?? null,
        transactionState: wallet.lastTransaction?.state ?? null
      }
    })).digest('hex')
  }

  async #startSnapshotMonitor(session: FixtureSession): Promise<void> {
    const initial = await session.room.snapshot()
    session.snapshotMonitorSignature = this.#snapshotMonitorKey(session, initial)
    const delay = Math.max(5, this.#dependencies.snapshotPollMs ?? 1_000)
    const schedule = () => {
      if (session.closed || this.#terminalState !== 'open' || this.#session !== session) return
      const timer = setTimeout(() => { void tick() }, delay)
      timer.unref?.()
      session.snapshotMonitorTimer = timer
    }
    const tick = async () => {
      session.snapshotMonitorTimer = null
      if (session.closed || this.#terminalState !== 'open' || this.#session !== session) return
      try {
        const snapshot = await session.room.snapshot()
        if (session.closed || this.#terminalState !== 'open' || this.#session !== session) return
        const signature = this.#snapshotMonitorKey(session, snapshot)
        if (signature !== session.snapshotMonitorSignature) {
          session.snapshotMonitorSignature = signature
          this.#publishSnapshotHint(snapshot)
        }
      } catch {
        // A transient replication read failure is retried on the next bounded poll.
      } finally {
        schedule()
      }
    }
    schedule()
  }

  async #closeSession(
    session: FixtureSession,
    deadlineMs = Date.now() + (this.#dependencies.closeTimeoutMs ?? 5_000)
  ): Promise<void> {
    if (session.closed) return
    session.closed = true
    if (session.snapshotMonitorTimer !== null) {
      clearTimeout(session.snapshotMonitorTimer)
      session.snapshotMonitorTimer = null
    }
    const timeoutMs = this.#dependencies.closeTimeoutMs ?? 5_000
    const resolvePending = async <Service extends WalletFacade | AssistantFacade>(
      current: Service | null,
      pending: Promise<Service> | null
    ): Promise<Service | null> => {
      if (current !== null) return current
      if (pending === null) return null
      let timer: ReturnType<typeof setTimeout> | undefined
      let timedOut = false
      const resolved = await Promise.race([
        pending.catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true
            resolve(null)
          }, Math.max(1, deadlineMs - Date.now()))
        })
      ])
      if (timer !== undefined) clearTimeout(timer)
      if (timedOut) {
        void pending
          .then((service) => closeWithTimeout(() => service.close(), timeoutMs))
          .catch(() => undefined)
      }
      return resolved
    }
    const [wallet, assistant] = await Promise.all([
      resolvePending(session.wallet, session.walletPromise),
      resolvePending(session.assistant, session.assistantPromise)
    ])
    session.wallet = null
    session.assistant = null
    if (wallet !== null) this.#provisionalWallets.delete(wallet)
    this.#provisionalRooms.delete(session.room)
    for (const service of [wallet, assistant, session.room].filter((value): value is WalletFacade | AssistantFacade | RoomFacade => value !== null)) {
      await closeWithDeadline(() => service.close(), deadlineMs)
    }
  }

  #assertDraftAuthorized(role: MatchRole, draft: EventDraft): void {
    const allowed = role === 'referee'
      ? new Set(['kickoff', 'fullTime', 'goal', 'yellowCard', 'redCard', 'substitution', 'incident', 'correction'])
      : role === 'homeCaptain' || role === 'awayCaptain'
        ? new Set(['correctionRequest'])
        : new Set<string>()
    if (!allowed.has(draft.eventType)) throw new DesktopError('AUTHORIZATION_FAILED', undefined, role)
  }

  async #appendDerivedEvent(
    session: FixtureSession,
    eventType: MatchEvent['eventType'],
    payload: MatchEvent['payload']
  ): Promise<void> {
    const draft = {
      eventId: this.#dependencies.nextId(),
      eventType,
      payload,
      createdAt: this.#dependencies.now().toISOString()
    } as Omit<MatchEvent, 'fixtureId' | 'writerPublicKey' | 'writerRole' | 'signature' | 'lamportTime' | 'previousEventHash'>
    await session.room.appendLocalEvent(draft)
    await this.#notifySnapshotBestEffort(session)
  }

  async #reserveDerivedEvents(
    session: FixtureSession,
    action: VaultAction,
    events: ReadonlyArray<{
      readonly eventType: MatchEvent['eventType']
      readonly staticPayload?: Readonly<Record<string, unknown>>
      readonly dynamicTransactionHash?: boolean
    }>
  ): Promise<ReservedFinancialOperation> {
    const operationBaseKey = `${session.fixture.fixtureId}:${session.room.role}:${action.kind}`
    const prior = await session.room.loadLocalEventOperation?.(operationBaseKey) ?? null
    if (prior !== null && (prior.status === 'pending' || prior.status === 'completed')) {
      const storedAction = walletActionFromMaterial(prior.walletAction)
      const requestedAction = actionWithGeneration(action, prior.attemptGeneration)
      if (Buffer.from(canonicalBytes(walletActionMaterial(storedAction))).toString('hex') !==
        Buffer.from(canonicalBytes(walletActionMaterial(requestedAction))).toString('hex')) {
        throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'durable-action-conflict')
      }
      return {
        operationBaseKey,
        operationKey: prior.operationKey,
        actionFingerprint: prior.actionFingerprint as Hex,
        attemptGeneration: prior.attemptGeneration,
        action: storedAction,
        reservations: prior.reservations
      }
    }
    const attemptGeneration = prior === null ? 0 : prior.attemptGeneration + 1
    const attemptAction = actionWithGeneration(action, attemptGeneration)
    const operationKey = `${operationBaseKey}:attempt:${attemptGeneration}`
    const actionFingerprint = `0x${createHash('sha256').update(canonicalBytes({
      action: walletActionMaterial(attemptAction),
      attemptGeneration,
      events,
      fixtureId: session.fixture.fixtureId,
      role: session.room.role
    })).digest('hex')}` as Hex
    const reservations = await session.room.reserveLocalEvents({
      operationKey,
      operationBaseKey,
      attemptGeneration,
      walletAction: walletActionMaterial(attemptAction),
      actionFingerprint,
      events
    })
    return {
      operationBaseKey,
      operationKey,
      actionFingerprint,
      attemptGeneration,
      action: attemptAction,
      reservations
    }
  }

  async #cancelFinancialOperationIfSafe(
    session: FixtureSession,
    wallet: WalletFacade,
    _action: VaultAction,
    operation: ReservedFinancialOperation
  ): Promise<void> {
    let reconciled: WalletActionState | null
    try {
      reconciled = await wallet.reconcileVaultAction(operation.action)
    } catch {
      reconciled = null
    }
    if (reconciled?.state === 'cancelled' && reconciled.actionId !== undefined) {
      await session.room.cancelLocalEvents(operation.operationKey, operation.actionFingerprint, {
        actionId: reconciled.actionId,
        operationFingerprint: operation.actionFingerprint,
        state: 'cancelled'
      })
    } else if (reconciled?.state === 'reverted' && reconciled.actionId !== undefined && reconciled.hash !== undefined) {
      await session.room.failLocalEvents?.(operation.operationKey, operation.actionFingerprint, {
        actionId: reconciled.actionId,
        operationFingerprint: operation.actionFingerprint,
        state: 'reverted',
        transactionHash: reconciled.hash
      })
    }
  }

  async #materializeReservedEvent(
    session: FixtureSession,
    reservation: ReservedLocalEventLike,
    payload?: { readonly transactionHash: string }
  ): Promise<MatchEvent> {
    const event = await reservation.materialize(payload)
    await this.#notifySnapshotBestEffort(session)
    return event
  }

  async #notifySnapshotBestEffort(session: FixtureSession): Promise<void> {
    try {
      await this.#notifySnapshot(session)
    } catch {
      // Durable room and wallet state is authoritative; renderer delivery is best effort.
    }
  }

  async #notifySnapshot(session: FixtureSession): Promise<void> {
    const snapshot = await session.room.snapshot()
    session.snapshotMonitorSignature = this.#snapshotMonitorKey(session, snapshot)
    this.#publishSnapshotHint(snapshot)
  }

  #publishSnapshotHint(snapshot: RoomSnapshotLike): void {
    const message: RendererEvent = {
      type: 'snapshot-changed',
      fixtureId: snapshot.fixtureId,
      eventCount: snapshot.eventCount
    }
    for (const subscriber of [...this.#subscribers]) {
      try {
        subscriber(message)
      } catch {
        this.#subscribers.delete(subscriber)
      }
    }
  }

  #publicApprovalEvidence(evidence: ApprovalEvidence) {
    const typedData = evidence.typedData as {
      readonly domain: {
        readonly name: string
        readonly version: string
        readonly chainId: bigint
        readonly verifyingContract: Address
      }
      readonly primaryType: string
      readonly types: {
        readonly MatchApproval: ReadonlyArray<{ readonly name: string; readonly type: string }>
      }
      readonly message: {
        readonly fixtureId: Hex
        readonly reportHash: Hex
        readonly action: Hex
        readonly nonce: bigint
        readonly deadline: bigint
      }
    }
    return {
      signer: evidence.signer,
      captain: evidence.captain,
      signature: evidence.signature,
      typedData: {
        domain: {
          name: 'MatchSeal MatchVault' as const,
          version: '1' as const,
          chainId: typedData.domain.chainId.toString(10),
          verifyingContract: typedData.domain.verifyingContract
        },
        primaryType: 'MatchApproval' as const,
        types: {
          MatchApproval: [
            { name: 'fixtureId', type: 'bytes32' },
            { name: 'reportHash', type: 'bytes32' },
            { name: 'action', type: 'bytes32' },
            { name: 'nonce', type: 'uint256' },
            { name: 'deadline', type: 'uint256' }
          ] as const
        },
        message: {
          fixtureId: typedData.message.fixtureId,
          reportHash: typedData.message.reportHash,
          action: typedData.message.action,
          nonce: typedData.message.nonce.toString(10),
          deadline: typedData.message.deadline.toString(10)
        }
      }
    }
  }

  async #replicatedApprovals(session: FixtureSession, context: ApprovalContextDetails, reportHashOverride?: Hex) {
    const snapshot = await session.room.snapshot()
    const state = reduceFixture(snapshot.events, emptyFixtureState(session.fixture))
    const readiness = deriveSettlementReadiness(state)
    const reportHash = reportHashOverride ?? (readiness.ready ? readiness.reportHash as Hex : undefined)
    if (reportHash === undefined) throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'approvals-missing')

    const collect = async (
      captain: 'home' | 'away',
      writerRole: 'homeCaptain' | 'awayCaptain',
      configuredCaptain: Address
    ) => {
      const event = [...snapshot.events].reverse().find((candidate) =>
        candidate.eventType === 'reportAcceptance' &&
        candidate.writerRole === writerRole &&
        candidate.payload.reportHash === reportHash &&
        'approval' in candidate.payload
      )
      if (event === undefined || !('approval' in event.payload)) {
        throw new DesktopError('WALLET_UNAVAILABLE', undefined, `${captain}-approval-missing`)
      }

      const approval = event.payload.approval
      if (approval.captain !== captain) throw new DesktopError('WALLET_UNAVAILABLE', undefined, `${captain}-approval-captain-mismatch`)
      const typedData = approvalTypedData({
        chainId: BigInt(approval.typedData.domain.chainId),
        verifyingContract: approval.typedData.domain.verifyingContract as Address,
        fixtureId: approval.typedData.message.fixtureId as Hex,
        reportHash: approval.typedData.message.reportHash as Hex,
        action: 'ACCEPT_REPORT',
        nonce: BigInt(approval.typedData.message.nonce),
        deadline: BigInt(approval.typedData.message.deadline)
      })
      if (typedData.domain.chainId !== context.chainId ||
        typedData.domain.verifyingContract.toLowerCase() !== context.verifyingContract.toLowerCase() ||
        typedData.message.fixtureId.toLowerCase() !== context.fixtureId.toLowerCase() ||
        typedData.message.reportHash.toLowerCase() !== reportHash.toLowerCase() ||
        typedData.message.action.toLowerCase() !== ACCEPT_REPORT_ACTION.toLowerCase()) {
        throw new DesktopError('WALLET_UNAVAILABLE', undefined, `${captain}-approval-stale`)
      }
      const recovered = await this.#dependencies.recoverApprovalSigner({
        typedData: typedData as unknown as Record<string, unknown>,
        signature: approval.signature as Hex
      })
      if (recovered.toLowerCase() !== approval.signer.toLowerCase() ||
        recovered.toLowerCase() !== configuredCaptain.toLowerCase()) {
        throw new DesktopError('WALLET_UNAVAILABLE', undefined, `${captain}-approval-signer-mismatch`)
      }
      return {
        reportHash,
        nonce: BigInt(approval.typedData.message.nonce),
        deadline: BigInt(approval.typedData.message.deadline),
        signature: approval.signature as Hex
      }
    }

    const home = await collect('home', 'homeCaptain', context.homeCaptain)
    const away = await collect('away', 'awayCaptain', context.awayCaptain)
    if (context.homeCaptain.toLowerCase() === context.awayCaptain.toLowerCase()) {
      throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'captains-not-distinct')
    }
    return { home, away }
  }

  async #sendOrResumeWalletAction(
    wallet: WalletFacade,
    action: VaultAction,
    beforeSend: () => Promise<void>
  ): Promise<WalletActionState> {
    const reconciled = await wallet.reconcileVaultAction(action)
    if (reconciled !== undefined && reconciled.state !== 'unknown') return reconciled
    await beforeSend()
    return wallet.sendVaultAction(action)
  }

  #recordTransaction(session: FixtureSession, action: VaultAction, state: WalletActionState): void {
    session.transactionCommand = commandForAction(action)
    session.transactionPhase = publicTransactionPhase(state.state)
    session.transactionHash = state.hash ?? null
  }

  async #confirmWalletResult(
    session: FixtureSession,
    wallet: WalletFacade,
    action: VaultAction,
    submitted: WalletActionState,
    purpose: VerifiedReceiptRecord['purpose']
  ): Promise<{ readonly state: string; readonly hash?: Hex; readonly evidence?: VerifiedActionEvidence }> {
    this.#recordTransaction(session, action, submitted)
    if (submitted.state === 'cancelled' || submitted.state === 'unknown') {
      return { state: submitted.state }
    }
    if (submitted.state === 'reverted') {
      return { state: 'reverted', ...(submitted.hash === undefined ? {} : { hash: submitted.hash }) }
    }
    if (submitted.hash === undefined) throw new DesktopError('WALLET_UNAVAILABLE', undefined, `${purpose}-hash-missing`)
    let confirmed: WalletActionState
    try {
      confirmed = await wallet.waitForReceipt(action, submitted.hash)
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { readonly code?: string }).code : ''
      if (code === 'TRANSACTION_PENDING') {
        this.#recordTransaction(session, action, { state: 'pending', hash: submitted.hash })
        return { state: 'pending', hash: submitted.hash }
      }
      throw error
    }
    if (confirmed.hash === undefined || confirmed.hash.toLowerCase() !== submitted.hash.toLowerCase()) {
      throw new DesktopError('WALLET_UNAVAILABLE', undefined, `${purpose}-receipt-mismatch`)
    }
    this.#recordTransaction(session, action, confirmed)
    if (confirmed.state === 'pending' || confirmed.state === 'submitted') {
      return { state: 'pending', hash: confirmed.hash }
    }
    if (confirmed.state === 'reverted') return { state: 'reverted', hash: confirmed.hash }
    if (confirmed.state !== 'confirmed') throw new DesktopError('WALLET_UNAVAILABLE', undefined, `${purpose}-receipt-mismatch`)
    const evidenceKey = confirmed.evidence?.actionId.toLowerCase() ?? ''
    const exists = session.verifiedReceipts.some((receipt) =>
      receipt.txHash.toLowerCase() === confirmed.hash!.toLowerCase() &&
      (evidenceKey === '' || receipt.evidence?.actionId.toLowerCase() === evidenceKey)
    )
    if (!exists) {
      session.verifiedReceipts.push({
        purpose,
        txHash: confirmed.hash,
        verifiedAt: this.#dependencies.now().toISOString(),
        ...(confirmed.evidence === undefined ? {} : { evidence: confirmed.evidence })
      })
    }
    return { state: confirmed.state, hash: confirmed.hash, ...(confirmed.evidence === undefined ? {} : { evidence: confirmed.evidence }) }
  }

  #assertVerifiedEvidence(
    confirmed: { readonly hash: Hex; readonly evidence?: VerifiedActionEvidence },
    expected: {
      readonly kind: VaultAction['kind']
      readonly txHash: Hex
      readonly reportHash?: Hex
      readonly outcome?: 'PAY_REFEREE' | 'REFUND_ORGANIZER'
      readonly reasonHash?: Hex
    }
  ): VerifiedActionEvidence {
    const evidence = confirmed.evidence
    if (evidence === undefined ||
      evidence.kind !== expected.kind ||
      evidence.txHash.toLowerCase() !== expected.txHash.toLowerCase() ||
      confirmed.hash.toLowerCase() !== expected.txHash.toLowerCase()) {
      throw new DesktopError('WALLET_UNAVAILABLE', undefined, `${expected.kind}-evidence-mismatch`)
    }
    if (expected.reportHash !== undefined) {
      if (!('reportHash' in evidence) || evidence.reportHash.toLowerCase() !== expected.reportHash.toLowerCase()) {
        throw new DesktopError('WALLET_UNAVAILABLE', undefined, `${expected.kind}-report-mismatch`)
      }
    }
    if (expected.kind === 'resolveDispute' &&
      (evidence.kind !== 'resolveDispute' || evidence.outcome !== expected.outcome ||
        evidence.reasonHash.toLowerCase() !== expected.reasonHash?.toLowerCase())) {
      throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'resolveDispute-action-mismatch')
    }
    return evidence
  }

  async #settlementActionsForProof(
    session: FixtureSession,
    snapshot: RoomSnapshotLike,
    context: ApprovalContextDetails,
    reportHash: Hex
  ) {
    const terminalReceipts = snapshot.events.filter((event) =>
      event.eventType === 'settlementReceipt' ||
      (event.eventType === 'organizerRefundReceipt' && event.payload.action === 'resolveDispute'))
    if (terminalReceipts.length === 0) return []
    if (terminalReceipts.length > 1) throw new DesktopError('PROOF_EXPORT_FAILED', undefined, 'duplicate-terminal-receipt')
    const terminalReceipt = terminalReceipts[0]!
    const terminalPayload = terminalReceipt.payload as
      | { readonly action: 'settle'; readonly reportHash: Hex; readonly transactionHash: Hex }
      | {
          readonly action: 'resolveDispute'
          readonly outcome: 'PAY_REFEREE' | 'REFUND_ORGANIZER'
          readonly reasonHash: Hex
          readonly reportHash: Hex
          readonly transactionHash: Hex
        }
    const txHash = terminalPayload.transactionHash
    const terminalReportHash = terminalPayload.reportHash
    if (terminalReportHash.toLowerCase() !== reportHash.toLowerCase()) {
      throw new DesktopError('PROOF_EXPORT_FAILED', undefined, 'settlement-terminal-report-mismatch')
    }
    const actionKind = terminalPayload.action === 'resolveDispute' ? 'resolveDispute' : 'settle'
    const operationBaseKey = `${session.fixture.fixtureId}:${session.room.role}:${actionKind}`
    const stored = await session.room.loadLocalEventOperation?.(operationBaseKey) ?? null
    if (stored === null || stored.status !== 'completed') {
      throw new DesktopError('PROOF_EXPORT_FAILED', undefined, 'terminal-outbox-missing')
    }
    const action = walletActionFromMaterial(stored.walletAction)
    if (action.kind !== actionKind || reportHashForStoredAction(action)?.toLowerCase() !== reportHash.toLowerCase()) {
      throw new DesktopError('PROOF_EXPORT_FAILED', undefined, 'terminal-action-mismatch')
    }
    const expected = action.kind === 'resolveDispute' && terminalPayload.action === 'resolveDispute'
      ? {
          kind: 'resolveDispute' as const,
          txHash,
          reportHash,
          outcome: terminalPayload.outcome,
          reasonHash: terminalPayload.reasonHash
        }
      : { kind: 'settle' as const, txHash, reportHash }
    if (action.kind === 'resolveDispute' && terminalPayload.action === 'resolveDispute' &&
      (action.outcome !== terminalPayload.outcome ||
        action.reasonHash.toLowerCase() !== terminalPayload.reasonHash.toLowerCase())) {
      throw new DesktopError('PROOF_EXPORT_FAILED', undefined, 'terminal-action-mismatch')
    }
    const inMemory = session.verifiedReceipts.find((receipt) =>
      receipt.txHash.toLowerCase() === txHash.toLowerCase() && receipt.evidence?.kind === actionKind)
    let evidence = inMemory?.evidence
    if (evidence === undefined) {
      const reconciled = await (await this.#walletFor(session)).reconcileVaultAction(action)
      if (reconciled.hash === undefined || reconciled.state !== 'confirmed') {
        throw new DesktopError('PROOF_EXPORT_FAILED', undefined, 'terminal-reconciliation-incomplete')
      }
      evidence = this.#assertVerifiedEvidence({
        hash: reconciled.hash,
        ...(reconciled.evidence === undefined ? {} : { evidence: reconciled.evidence })
      }, expected)
    }
    const finalEvidence = this.#assertVerifiedEvidence({ hash: txHash, evidence }, expected) as Extract<
      VerifiedActionEvidence,
      { readonly kind: 'settle' | 'resolveDispute' }
    >
    if (finalEvidence.fixtureConfigHash.toLowerCase() !== computeFixtureConfigurationHash(session.fixture).toLowerCase() ||
      finalEvidence.contractFixtureId.toLowerCase() !== context.fixtureId.toLowerCase()) {
      throw new DesktopError('PROOF_EXPORT_FAILED', undefined, 'terminal-config-mismatch')
    }
    if (!session.verifiedReceipts.some((receipt) =>
      receipt.txHash.toLowerCase() === txHash.toLowerCase() && receipt.evidence?.actionId === finalEvidence.actionId)) {
      session.verifiedReceipts.push({
        purpose: finalEvidence.kind === 'resolveDispute' && finalEvidence.outcome === 'REFUND_ORGANIZER'
          ? 'refund'
          : 'settlement',
        txHash,
        verifiedAt: this.#dependencies.now().toISOString(),
        evidence: finalEvidence
      })
    }
    return [{
      chainId: 11_155_111 as const,
      runtimeCodeHash: context.runtimeCodeHash,
      expectedTokenAddress: context.assetAddress,
      evidence: finalEvidence
    }]
  }

  async #buildProofSource(session: FixtureSession, snapshot: RoomSnapshotLike): Promise<Record<string, unknown>> {
    const template = await this.#dependencies.readProofTemplate()
    if (snapshot.report === null || snapshot.report === undefined || snapshot.reportHash === null) {
      throw new DesktopError('PROOF_EXPORT_FAILED', undefined, 'canonical-report-missing')
    }
    const report = snapshot.report
    const computedReportHash = computeReportHash(report)
    if (snapshot.reportHash.toLowerCase() !== computedReportHash.toLowerCase()) {
      throw new DesktopError('PROOF_EXPORT_FAILED', undefined, 'stale-report')
    }

    const qvacSmoke = await this.#dependencies.readQvacSmoke()
    const qvac = qvacSmoke !== null &&
      qvacSmoke['schemaValid'] === true &&
      qvacSmoke['needsHumanReview'] === true &&
      qvacSmoke['cacheAssetConfirmed'] === true &&
      qvacSmoke['closedCleanly'] === true &&
      qvacSmoke['containsRawInputOutputOrPrompt'] === false
      ? {
          status: 'verified',
          sdkVersion: String(qvacSmoke['sdkVersion']),
          modelId: String(qvacSmoke['modelConstant']),
          evidenceHash: `0x${String(qvacSmoke['outputSha256'])}`
        }
      : { status: 'pending' }

    const pears = snapshot.converged && snapshot.reportHash !== null && snapshot.peerAckCount >= 2
      ? {
          status: 'verified',
          hyperswarmVersion: await this.#dependencies.p2pHyperswarmVersion(),
          peerCount: snapshot.peerAckCount,
          converged: true,
          reportHash: snapshot.reportHash
        }
      : { status: 'pending' }

    const context = this.#dependencies.approvalContext(session.fixture.fixtureId)
    const settlementActions = await this.#settlementActionsForProof(session, snapshot, context, computedReportHash as Hex)
    const bindings = adaptProofBindings({
      liveFixture: {
        fixtureId: session.fixture.fixtureId,
        report,
        reportHash: computedReportHash,
        convergenceHash: snapshot.convergenceHash,
        acceptedEventEvidence: [...snapshot.events],
        peerAcknowledgments: (snapshot.peerAcknowledgments ?? []).map(({ writerKey, convergenceHash }) => ({
          writerKey,
          convergenceHash
        }))
      },
      settlementActions
    })
    const receipts: ReceiptEvidence[] = bindings.receipts

    const claims = {
      qvac,
      pears,
      matchVault: { status: 'pending', chainId: context.chainIdNumber },
      receipts
    }

    return {
      ...template,
      schemaVersion: 1,
      generatedAt: this.#dependencies.now().toISOString(),
      qvac,
      pears,
      matchVault: claims.matchVault,
      receipts,
      summary: this.#dependencies.summarizeProof(claims),
      liveFixture: bindings.liveFixture
    }
  }
}
