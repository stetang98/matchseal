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
  type EventDraft,
  type RendererEvent,
  type RoleProfile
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
}

interface RoomSnapshotLike {
  readonly fixtureId: string
  readonly eventCount: number
  readonly quarantineCount: number
  readonly convergenceHash: string
  readonly reportHash: string | null
  readonly peerAckCount: number
  readonly converged: boolean
  readonly events: readonly MatchEvent[]
  readonly report?: import('@matchseal/domain').MatchReport | null
  readonly peerAcknowledgments?: readonly { readonly writerKey: string; readonly convergenceHash: string }[]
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
  draftIncident(note: string): Promise<unknown>
  retrieveRuleCards(query: string): readonly unknown[]
  status(): { readonly lifecycle: string; readonly lastErrorCode?: string | null }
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
  status(): { readonly readiness: string; readonly address?: Address }
  verifyReadiness(): Promise<{
    readonly readiness: 'ready'
    readonly allowance: {
      readonly exact: boolean
      readonly sufficient: boolean
      readonly amount?: bigint
      readonly required?: bigint
    }
  }>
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
  readonly p2pSdkVersion: () => Promise<string>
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
  closed: boolean
}

type PublicRole = Exclude<MatchRole, 'organizer'>

function publicAction(state: WalletActionState): { readonly state: string; readonly hash?: string } {
  return { state: state.state, ...(state.hash === undefined ? {} : { hash: state.hash }) }
}

function publicSnapshot(snapshot: RoomSnapshotLike) {
  return {
    fixtureId: snapshot.fixtureId,
    eventCount: snapshot.eventCount,
    quarantineCount: snapshot.quarantineCount,
    convergenceHash: snapshot.convergenceHash,
    reportHash: snapshot.reportHash,
    peerAckCount: snapshot.peerAckCount,
    converged: snapshot.converged,
    events: snapshot.events.map((event) => ({
      eventId: event.eventId,
      writerRole: event.writerRole,
      lamportTime: event.lamportTime,
      eventType: event.eventType,
      payload: event.payload,
      createdAt: event.createdAt
    }))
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
      return {
        ...publicSnapshot(await next.room.snapshot()),
        readiness: await this.readiness()
      }
    })
  }

  async createRoleInvite(input: { readonly fixtureId: string; readonly role: PublicRole }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      if (session.room.role !== 'organizer') throw new DesktopError('AUTHORIZATION_FAILED')
      const invite = await session.room.invite({
        role: input.role,
        expiresAt: this.#dependencies.now().getTime() + 24 * 60 * 60 * 1_000
      })
      return { fixtureId: input.fixtureId, role: input.role, invite }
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
      return {
        readiness: await this.readiness(),
        ...publicSnapshot(await next.room.snapshot())
      }
    })
  }

  async appendEvent(input: { readonly fixtureId: string; readonly draft: EventDraft }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      this.#assertDraftAuthorized(session.room.role, input.draft)
      await this.#appendDerivedEvent(session, input.draft.eventType, input.draft.payload)
      return { ...publicSnapshot(await session.room.snapshot()), readiness: await this.readiness() }
    })
  }

  async getSnapshot(input: { readonly fixtureId: string }) {
    this.#assertOpen()
    return {
      ...publicSnapshot(await this.#sessionFor(input.fixtureId).room.snapshot()),
      readiness: await this.readiness()
    }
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

  async fundFixture(input: { readonly fixtureId: string }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      if (session.room.role !== 'organizer') throw new DesktopError('AUTHORIZATION_FAILED')
      const wallet = await this.#walletFor(session)
      const readiness = await wallet.verifyReadiness()
      const approvalAction = { kind: 'approveFunding', amount: session.fee } as const
      if (!readiness.allowance.exact || !readiness.allowance.sufficient) {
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
        const funded = await this.#sendOrResumeWalletAction(wallet, operation.action)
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

  async proposeReport(input: { readonly fixtureId: string; readonly reportHash: Hex; readonly contentRevisionHash: Hex }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      if (session.room.role !== 'referee') throw new DesktopError('AUTHORIZATION_FAILED')
      const before = await session.room.snapshot()
      if (before.report === null || before.report === undefined || before.reportHash === null ||
        before.reportHash.toLowerCase() !== input.reportHash.toLowerCase() ||
        computeReportHash(before.report).toLowerCase() !== input.reportHash.toLowerCase()) {
        throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'canonical-report-mismatch')
      }
      const action = {
        kind: 'proposeReport',
        reportHash: input.reportHash,
        expectedReportHash: input.reportHash
      } as const
      const operation = await this.#reserveDerivedEvents(session, action, [{
        eventType: 'reportProposal',
        staticPayload: {
          action: 'proposeReport',
          reportHash: input.reportHash,
          contentRevisionHash: input.contentRevisionHash
        },
        dynamicTransactionHash: true
      }])
      const reservation = operation.reservations[0]
      if (reservation === undefined) throw new DesktopError('ROOM_UNAVAILABLE')
      const wallet = await this.#walletFor(session)
      let confirmed
      try {
        const submitted = await this.#sendOrResumeWalletAction(wallet, operation.action)
        confirmed = await this.#confirmWalletResult(session, wallet, operation.action, submitted, 'dispute')
        if (confirmed.state !== 'confirmed' || confirmed.hash === undefined) return publicAction(confirmed)
        this.#assertVerifiedEvidence(confirmed as { hash: Hex; evidence?: VerifiedActionEvidence }, {
          kind: 'proposeReport', txHash: confirmed.hash, reportHash: input.reportHash
        })
        await this.#materializeReservedEvent(session, reservation, { transactionHash: confirmed.hash })
      } catch (error) {
        await this.#cancelFinancialOperationIfSafe(session, wallet, operation.action, operation)
        throw error
      }
      const after = await session.room.snapshot()
      if (after.reportHash === null || after.reportHash.toLowerCase() !== input.reportHash.toLowerCase()) {
        throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'canonical-report-changed')
      }
      return publicAction(confirmed)
    })
  }

  async acceptReport(input: {
    readonly fixtureId: string
    readonly captain: 'home' | 'away'
    readonly reportHash: Hex
    readonly nonce: string
    readonly deadline: string
  }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      if (session.room.role !== roleForCaptain(input.captain)) throw new DesktopError('AUTHORIZATION_FAILED')
      const evidence = await (await this.#walletFor(session)).signApproval({
        ...this.#dependencies.approvalContext(input.fixtureId),
        captain: input.captain,
        reportHash: input.reportHash,
        nonce: BigInt(input.nonce),
        deadline: BigInt(input.deadline)
      })
      await this.#appendDerivedEvent(session, 'reportAcceptance', {
        reportHash: input.reportHash,
        approval: this.#publicApprovalEvidence(evidence)
      })
      return { captain: evidence.captain, digest: evidence.digest }
    })
  }

  async openDispute(input: { readonly fixtureId: string; readonly captain: 'home' | 'away'; readonly reportHash: Hex; readonly reason: string }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      if (session.room.role !== roleForCaptain(input.captain)) throw new DesktopError('AUTHORIZATION_FAILED')
      const hashedReason = reasonHash(input.reason)
      const wallet = await this.#walletFor(session)
      const action = { kind: 'openDispute', reasonHash: hashedReason, expectedReportHash: input.reportHash } as const
      const operation = await this.#reserveDerivedEvents(session, action, [{
        eventType: 'reportDispute',
        staticPayload: { reportHash: input.reportHash, reasonHash: hashedReason },
        dynamicTransactionHash: true
      }])
      const reservation = operation.reservations[0]
      if (reservation === undefined) throw new DesktopError('ROOM_UNAVAILABLE')
      try {
        const submitted = await this.#sendOrResumeWalletAction(wallet, operation.action)
        const confirmed = await this.#confirmWalletResult(session, wallet, operation.action, submitted, 'dispute')
        if (confirmed.state !== 'confirmed' || confirmed.hash === undefined) {
          return { reportHash: input.reportHash, ...publicAction(confirmed) }
        }
        this.#assertVerifiedEvidence(confirmed as { hash: Hex; evidence?: VerifiedActionEvidence }, {
          kind: 'openDispute',
          reportHash: input.reportHash,
          txHash: confirmed.hash
        })
        await this.#materializeReservedEvent(session, reservation, { transactionHash: confirmed.hash })
        return { reportHash: input.reportHash, ...publicAction(confirmed) }
      } catch (error) {
        await this.#cancelFinancialOperationIfSafe(session, wallet, operation.action, operation)
        throw error
      }
    })
  }

  async resolveDispute(input: { readonly fixtureId: string; readonly outcome: 'PAY_REFEREE' | 'REFUND_ORGANIZER'; readonly reason: string }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      if (session.room.role !== 'organizer') throw new DesktopError('AUTHORIZATION_FAILED')
      const hashedReason = reasonHash(input.reason)
      const current = reduceFixture((await session.room.snapshot()).events, emptyFixtureState(session.fixture))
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
        const submitted = await this.#sendOrResumeWalletAction(wallet, operation.action)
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

  async refundFixture(input: { readonly fixtureId: string }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      if (session.room.role !== 'organizer') throw new DesktopError('AUTHORIZATION_FAILED')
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
        const submitted = await this.#sendOrResumeWalletAction(wallet, operation.action)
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

  async finalizeDisputeTimeout(input: { readonly fixtureId: string }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      if (!['organizer', 'referee', 'homeCaptain', 'awayCaptain'].includes(session.room.role)) throw new DesktopError('AUTHORIZATION_FAILED')
      const wallet = await this.#walletFor(session)
      const state = reduceFixture((await session.room.snapshot()).events, emptyFixtureState(session.fixture))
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
        const submitted = await this.#sendOrResumeWalletAction(wallet, operation.action)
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

  async settleFixture(input: { readonly fixtureId: string }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      if (session.room.role !== 'organizer') throw new DesktopError('AUTHORIZATION_FAILED')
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
        const submitted = await this.#sendOrResumeWalletAction(wallet, operation.action)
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
      return { canceled: false, fileName: basename(path) }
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
      closed: false
    }
  }

  async #swapSession(next: FixtureSession): Promise<void> {
    const previous = this.#session
    this.#session = next
    this.#provisionalRooms.delete(next.room)
    if (previous !== null) await this.#closeSession(previous)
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

  async #closeSession(
    session: FixtureSession,
    deadlineMs = Date.now() + (this.#dependencies.closeTimeoutMs ?? 5_000)
  ): Promise<void> {
    if (session.closed) return
    session.closed = true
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
      return {
        operationBaseKey,
        operationKey: prior.operationKey,
        actionFingerprint: prior.actionFingerprint as Hex,
        attemptGeneration: prior.attemptGeneration,
        action: walletActionFromMaterial(prior.walletAction),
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

  async #sendOrResumeWalletAction(wallet: WalletFacade, action: VaultAction): Promise<WalletActionState> {
    const reconciled = await wallet.reconcileVaultAction(action)
    if (reconciled !== undefined && reconciled.state !== 'unknown') return reconciled
    return wallet.sendVaultAction(action)
  }

  async #confirmWalletResult(
    session: FixtureSession,
    wallet: WalletFacade,
    action: VaultAction,
    submitted: WalletActionState,
    purpose: VerifiedReceiptRecord['purpose']
  ): Promise<{ readonly state: string; readonly hash?: Hex; readonly evidence?: VerifiedActionEvidence }> {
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
      if (code === 'TRANSACTION_PENDING') return { state: 'pending', hash: submitted.hash }
      throw error
    }
    if (confirmed.hash === undefined || confirmed.hash.toLowerCase() !== submitted.hash.toLowerCase()) {
      throw new DesktopError('WALLET_UNAVAILABLE', undefined, `${purpose}-receipt-mismatch`)
    }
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
          sdkVersion: await this.#dependencies.p2pSdkVersion(),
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
        peerAcknowledgments: [...(snapshot.peerAcknowledgments ?? [])]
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
