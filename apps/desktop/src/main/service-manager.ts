import { basename, join } from 'node:path'

import {
  ACCEPT_REPORT_ACTION,
  FixtureSchema,
  approvalTypedData,
  buildMatchReport,
  computeFixtureConfigurationHash,
  computeReportHash,
  deriveSettlementReadiness,
  emptyFixtureState,
  reduceFixture,
  type Fixture,
  type MatchEvent,
  type MatchRole
} from '@matchseal/domain'
import { summarizeProof, type ReceiptEvidence } from '@matchseal/proof'
import type { ApprovalEvidence, ApprovalRequest, VaultAction } from '@matchseal/wallet'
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
  readonly peerAcknowledgments?: readonly unknown[]
}

interface RoomFacade {
  readonly role: MatchRole
  readonly signingPublicKey: string
  append(event: unknown): Promise<void>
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

interface WalletActionState {
  readonly state: string
  readonly hash?: Hex
}

interface WalletFacade {
  status(): { readonly readiness: string }
  sendVaultAction(action: VaultAction): Promise<WalletActionState>
  waitForReceipt(hash: Hex): Promise<WalletActionState>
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
}

export interface ManagerDependencies {
  readonly userData: string
  readonly createProfile: (role: MatchRole, walletAddress?: Address) => Promise<RoleProfile>
  readonly getProfile: (role: MatchRole) => Promise<RoleProfile | null>
  readonly loadSigningIdentity: (role: MatchRole) => Promise<SigningIdentityRecord | null>
  readonly fixtureFromInvite: (invite: string) => Promise<Fixture>
  readonly createRoom: (options: RoomFactoryOptions) => Promise<RoomFacade>
  readonly createAssistant: () => Promise<AssistantFacade>
  readonly createWallet: (fixture: Fixture) => Promise<WalletFacade>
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
  readonly purpose: 'funding' | 'settlement'
  readonly txHash: Hex
  readonly verifiedAt: string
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

export class DesktopServiceManager {
  readonly #dependencies: ManagerDependencies
  readonly #subscribers = new Set<(event: RendererEvent) => void>()
  #session: FixtureSession | null = null
  #queue: Promise<unknown> = Promise.resolve()
  #closePromise: Promise<void> | null = null
  #terminalState: 'open' | 'closing' | 'closed' = 'open'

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

  async createProfile(input: { readonly role: MatchRole; readonly walletAddress?: Address }) {
    return this.#enqueue(async () => this.#dependencies.createProfile(input.role, input.walletAddress))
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
      const organizerIdentity = await this.#requireIdentity('organizer')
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

      const next = await this.#buildSession({
        fixture,
        room: await this.#dependencies.createRoom({
          mode: 'create',
          storage: join(this.#dependencies.userData, 'fixtures', input.fixtureId, 'organizer'),
          fixture,
          role: 'organizer',
          signingIdentity: organizerIdentity
        })
      })

      try {
        await this.#appendDerivedEvent(next, 'fixtureCreated', {
          configurationHash: computeFixtureConfigurationHash(fixture)
        })
        await next.room.snapshot()
      } catch (error) {
        await this.#closeSession(next)
        throw error
      }

      await this.#swapSession(next)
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
      const fixture = FixtureSchema.parse(await this.#dependencies.fixtureFromInvite(input.invite))
      if (fixture.fixtureId !== input.fixtureId) throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'fixture-mismatch')
      const signingIdentity = await this.#requireIdentity(input.role)
      const next = await this.#buildSession({
        fixture,
        room: await this.#dependencies.createRoom({
          mode: 'join',
          storage: join(this.#dependencies.userData, 'fixtures', input.fixtureId, input.role),
          invite: input.invite,
          role: input.role,
          signingIdentity
        })
      })

      try {
        await next.room.snapshot()
      } catch (error) {
        await this.#closeSession(next)
        throw error
      }

      await this.#swapSession(next)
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
      await wallet.sendVaultAction({ kind: 'approveFunding', amount: session.fee })
      const funded = await wallet.sendVaultAction({ kind: 'fund' })
      const confirmed = await this.#confirmWalletResult(session, wallet, funded, 'funding')
      await this.#appendDerivedEvent(session, 'fixtureFunded', { transactionHash: confirmed.hash })
      return publicAction(confirmed)
    })
  }

  async proposeReport(input: { readonly fixtureId: string; readonly reportHash: Hex; readonly contentRevisionHash: Hex }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      if (session.room.role !== 'referee') throw new DesktopError('AUTHORIZATION_FAILED')
      const submitted = await (await this.#walletFor(session)).sendVaultAction({
        kind: 'proposeReport',
        reportHash: input.reportHash
      })
      await this.#appendDerivedEvent(session, 'reportProposal', {
        reportHash: input.reportHash,
        contentRevisionHash: input.contentRevisionHash
      })
      return publicAction(submitted)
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

  async settleFixture(input: { readonly fixtureId: string }) {
    return this.#enqueue(async () => {
      const session = this.#sessionFor(input.fixtureId)
      if (session.room.role !== 'organizer') throw new DesktopError('AUTHORIZATION_FAILED')
      const context = this.#dependencies.approvalContext(input.fixtureId)
      const approvals = await this.#replicatedApprovals(session, context)
      const wallet = await this.#walletFor(session)
      const submitted = await wallet.sendVaultAction({
        kind: 'settle',
        homeApproval: approvals.home,
        awayApproval: approvals.away
      })
      const confirmed = await this.#confirmWalletResult(session, wallet, submitted, 'settlement')
      await this.#appendDerivedEvent(session, 'settlementReceipt', { transactionHash: confirmed.hash })
      return publicAction(confirmed)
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
    this.#terminalState = 'closing'
    this.#subscribers.clear()
    this.#closePromise = (async () => {
      await this.#queue.catch(() => undefined)
      const session = this.#session
      this.#session = null
      if (session !== null) await this.#closeSession(session)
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
    if (previous !== null) await this.#closeSession(previous)
  }

  async #requireIdentity(role: MatchRole): Promise<SigningIdentityRecord> {
    const identity = await this.#dependencies.loadSigningIdentity(role)
    if (identity === null) throw new DesktopError('PROFILE_UNAVAILABLE', undefined, role)
    return identity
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
    session.walletPromise = this.#dependencies.createWallet(session.fixture)
      .then((wallet) => {
        if (session.closed || this.#terminalState !== 'open') {
          void closeWithTimeout(() => wallet.close(), this.#dependencies.closeTimeoutMs ?? 5_000)
          throw new DesktopError('SERVICE_INITIALIZATION_FAILED')
        }
        session.wallet = wallet
        return wallet
      })
      .finally(() => { session.walletPromise = null })
    return session.walletPromise
  }

  async #closeSession(session: FixtureSession): Promise<void> {
    if (session.closed) return
    session.closed = true
    const timeoutMs = this.#dependencies.closeTimeoutMs ?? 5_000
    const [walletResult, assistantResult] = await Promise.allSettled([
      session.walletPromise ?? Promise.resolve(session.wallet),
      session.assistantPromise ?? Promise.resolve(session.assistant)
    ])
    const wallet = session.wallet ?? (walletResult.status === 'fulfilled' ? walletResult.value : null)
    const assistant = session.assistant ?? (assistantResult.status === 'fulfilled' ? assistantResult.value : null)
    session.wallet = null
    session.assistant = null
    for (const service of [wallet, assistant, session.room].filter((value): value is WalletFacade | AssistantFacade | RoomFacade => value !== null)) {
      await closeWithTimeout(() => service.close(), timeoutMs)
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
    const snapshot = await session.room.snapshot()
    const previous = snapshot.events.at(-1)
    const draft = {
      eventId: this.#dependencies.nextId(),
      lamportTime: Math.max(0, ...snapshot.events.map((event) => event.lamportTime)) + 1,
      eventType,
      payload,
      previousEventHash: previous === undefined ? null : session.room.eventHash(previous),
      createdAt: this.#dependencies.now().toISOString()
    } as Omit<MatchEvent, 'fixtureId' | 'writerPublicKey' | 'writerRole' | 'signature'>
    await session.room.append(session.room.sign(draft))
    await this.#notifySnapshot(session)
  }

  async #notifySnapshot(session: FixtureSession): Promise<void> {
    const snapshot = await session.room.snapshot()
    const message: RendererEvent = {
      type: 'snapshot-changed',
      fixtureId: snapshot.fixtureId,
      eventCount: snapshot.eventCount
    }
    for (const subscriber of this.#subscribers) subscriber(message)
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

  async #replicatedApprovals(session: FixtureSession, context: ApprovalContextDetails) {
    const snapshot = await session.room.snapshot()
    const state = reduceFixture(snapshot.events, emptyFixtureState(session.fixture))
    const readiness = deriveSettlementReadiness(state)
    if (!readiness.ready) throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'approvals-missing')

    const collect = async (
      captain: 'home' | 'away',
      writerRole: 'homeCaptain' | 'awayCaptain',
      configuredCaptain: Address
    ) => {
      const event = [...snapshot.events].reverse().find((candidate) =>
        candidate.eventType === 'reportAcceptance' &&
        candidate.writerRole === writerRole &&
        candidate.payload.reportHash === readiness.reportHash &&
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
        typedData.message.reportHash.toLowerCase() !== readiness.reportHash.toLowerCase() ||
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
        reportHash: readiness.reportHash as Hex,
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

  async #confirmWalletResult(
    session: FixtureSession,
    wallet: WalletFacade,
    submitted: WalletActionState,
    purpose: VerifiedReceiptRecord['purpose']
  ): Promise<{ readonly state: string; readonly hash: Hex }> {
    if (submitted.hash === undefined) throw new DesktopError('WALLET_UNAVAILABLE', undefined, `${purpose}-hash-missing`)
    let confirmed: WalletActionState
    try {
      confirmed = await wallet.waitForReceipt(submitted.hash)
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { readonly code?: string }).code : ''
      if (code === 'TRANSACTION_PENDING') throw new DesktopError('WALLET_UNAVAILABLE', undefined, `${purpose}-pending`)
      throw error
    }
    if (confirmed.hash === undefined || confirmed.hash.toLowerCase() !== submitted.hash.toLowerCase() || confirmed.state !== 'confirmed') {
      throw new DesktopError('WALLET_UNAVAILABLE', undefined, `${purpose}-receipt-mismatch`)
    }
    session.verifiedReceipts.push({
      purpose,
      txHash: confirmed.hash,
      verifiedAt: this.#dependencies.now().toISOString()
    })
    return { state: confirmed.state, hash: confirmed.hash }
  }

  async #buildProofSource(session: FixtureSession, snapshot: RoomSnapshotLike): Promise<Record<string, unknown>> {
    const template = await this.#dependencies.readProofTemplate()
    const report = buildMatchReport(session.fixture, snapshot.events)
    const computedReportHash = computeReportHash(report)
    if (snapshot.reportHash !== null && snapshot.reportHash.toLowerCase() !== computedReportHash.toLowerCase()) {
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
    const receipts: ReceiptEvidence[] = session.verifiedReceipts
      .filter((receipt) => receipt.purpose === 'settlement')
      .map((receipt) => ({
        kind: 'transaction',
        purpose: 'settlement',
        verificationStatus: 'verified',
        transactionStatus: 'success',
        chainId: context.chainIdNumber,
        txHash: receipt.txHash,
        expectedContractAddress: context.verifyingContract,
        expectedTokenAddress: context.assetAddress,
        runtimeCodeHash: context.runtimeCodeHash
      }))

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
      liveFixture: {
        fixtureId: session.fixture.fixtureId,
        convergenceHash: snapshot.convergenceHash,
        peerAckCount: snapshot.peerAckCount,
        converged: snapshot.converged,
        reportHash: computedReportHash
      }
    }
  }
}
