import { basename, join } from 'node:path'

import {
  FixtureSchema,
  MatchEventSchema,
  type Fixture,
  type MatchEvent,
  type MatchRole
} from '@matchseal/domain'
import type { ApprovalEvidence, ApprovalRequest, VaultAction } from '@matchseal/wallet'

import { DesktopError, type RendererEvent } from '../shared/contracts.js'

interface SigningIdentityRecord {
  readonly publicKey: string
  readonly signingMaterial: string
}

type FixtureIdentities = Readonly<Record<MatchRole, SigningIdentityRecord>>

interface RoomSnapshotLike {
  readonly fixtureId: string
  readonly eventCount: number
  readonly quarantineCount: number
  readonly convergenceHash: string
  readonly reportHash: string | null
  readonly peerAckCount: number
  readonly converged: boolean
  readonly events: readonly MatchEvent[]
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

interface WalletFacade {
  status(): { readonly readiness: string }
  sendVaultAction(action: VaultAction): Promise<{ readonly state: string; readonly hash?: string }>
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
  readonly loadIdentities: (fixtureId: string) => Promise<FixtureIdentities>
  readonly fixtureFromInvite: (invite: string) => Promise<Fixture>
  readonly createRoom: (options: RoomFactoryOptions) => Promise<RoomFacade>
  readonly createAssistant: () => Promise<AssistantFacade>
  readonly createWallet: (fixture: Fixture) => Promise<WalletFacade>
  readonly proofSource: (fixtureId: string) => Promise<unknown>
  readonly projectProof: (source: unknown) => unknown
  readonly chooseProofPath: (defaultName: string) => Promise<string | null>
  readonly writeProofAtomic: (path: string, contents: string) => Promise<void>
  readonly assetReadiness: () => Promise<{
    readonly model: 'ready' | 'missing' | 'unavailable' | 'error'
    readonly rules: 'ready' | 'missing' | 'unavailable' | 'error'
  }>
  readonly approvalContext: (fixtureId: string) => Omit<ApprovalRequest, 'captain' | 'reportHash' | 'nonce' | 'deadline'>
  readonly now: () => Date
  readonly nextId: () => string
  readonly closeTimeoutMs?: number
}

interface FixtureSession {
  readonly fixture: Fixture
  readonly room: RoomFacade
  readonly fee: bigint
}

function publicAction(state: { readonly state: string; readonly hash?: string }): { readonly state: string; readonly hash?: string } {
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

export class DesktopServiceManager {
  readonly #dependencies: ManagerDependencies
  readonly #subscribers = new Set<(event: RendererEvent) => void>()
  readonly #approvals = new Map<'home' | 'away', ApprovalEvidence & {
    readonly reportHash: `0x${string}`
    readonly nonce: bigint
    readonly deadline: bigint
  }>()
  #session: FixtureSession | null = null
  #assistant: AssistantFacade | null = null
  #wallet: WalletFacade | null = null
  #closePromise: Promise<void> | null = null

  constructor(dependencies: ManagerDependencies) {
    this.#dependencies = dependencies
  }

  #sessionFor(fixtureId: string): FixtureSession {
    if (this.#session?.fixture.fixtureId !== fixtureId) throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'missing')
    return this.#session
  }

  async createFixture(input: {
    readonly fixtureId: string
    readonly homeTeamName: string
    readonly awayTeamName: string
    readonly refereeFeeUnits: string
  }) {
    if (this.#session !== null) await this.#session.room.close()
    const identities = await this.#dependencies.loadIdentities(input.fixtureId)
    const fixture = FixtureSchema.parse({
      fixtureId: input.fixtureId,
      homeTeamName: input.homeTeamName,
      awayTeamName: input.awayTeamName,
      organizerPublicKey: identities.organizer.publicKey,
      refereePublicKey: identities.referee.publicKey,
      homeCaptainPublicKey: identities.homeCaptain.publicKey,
      awayCaptainPublicKey: identities.awayCaptain.publicKey,
      refereeFeeUnits: BigInt(input.refereeFeeUnits)
    })
    const room = await this.#dependencies.createRoom({
      mode: 'create',
      storage: join(this.#dependencies.userData, 'fixtures', input.fixtureId, 'organizer'),
      fixture,
      role: 'organizer',
      signingIdentity: identities.organizer
    })
    this.#session = { fixture, room, fee: fixture.refereeFeeUnits }
    this.#approvals.clear()
    try {
      const expiresAt = this.#dependencies.now().getTime() + 24 * 60 * 60 * 1_000
      const invites = {
        referee: await room.invite({ role: 'referee', expiresAt }),
        homeCaptain: await room.invite({ role: 'homeCaptain', expiresAt }),
        awayCaptain: await room.invite({ role: 'awayCaptain', expiresAt })
      }
      return { fixtureId: fixture.fixtureId, invites, readiness: await this.readiness() }
    } catch {
      await this.close()
      throw new DesktopError('SERVICE_INITIALIZATION_FAILED')
    }
  }

  async joinFixture(input: { readonly fixtureId: string; readonly invite: string; readonly role: Exclude<MatchRole, 'organizer'> }) {
    if (this.#session !== null) await this.#session.room.close()
    const fixture = FixtureSchema.parse(await this.#dependencies.fixtureFromInvite(input.invite))
    if (fixture.fixtureId !== input.fixtureId) throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'fixture-mismatch')
    const identities = await this.#dependencies.loadIdentities(input.fixtureId)
    const room = await this.#dependencies.createRoom({
      mode: 'join',
      storage: join(this.#dependencies.userData, 'fixtures', input.fixtureId, input.role),
      invite: input.invite,
      role: input.role,
      signingIdentity: identities[input.role]
    })
    const snapshot = await room.snapshot()
    this.#session = { fixture, room, fee: fixture.refereeFeeUnits }
    return { ...publicSnapshot(snapshot), readiness: await this.readiness() }
  }

  async appendEvent(input: { readonly fixtureId: string; readonly event: unknown }) {
    const session = this.#sessionFor(input.fixtureId)
    const event = MatchEventSchema.parse(input.event)
    if (event.writerRole !== session.room.role || event.writerPublicKey !== session.room.signingPublicKey) {
      throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'role-mismatch')
    }
    await session.room.append(event)
    return this.#snapshotAndNotify(session)
  }

  async getSnapshot(input: { readonly fixtureId: string }) {
    return {
      ...publicSnapshot(await this.#sessionFor(input.fixtureId).room.snapshot()),
      readiness: await this.readiness()
    }
  }

  async draftIncident(input: { readonly fixtureId: string; readonly note: string }) {
    this.#sessionFor(input.fixtureId)
    if (this.#assistant === null) {
      try { this.#assistant = await this.#dependencies.createAssistant() } catch {
        await this.close()
        throw new DesktopError('SERVICE_INITIALIZATION_FAILED')
      }
    }
    const draft = await this.#assistant.draftIncident(input.note) as Record<string, unknown>
    if (draft['needsHumanReview'] !== true) throw new DesktopError('MODEL_UNAVAILABLE', undefined, 'unsafe-output')
    return draft
  }

  async #walletFor(session: FixtureSession): Promise<WalletFacade> {
    if (this.#wallet === null) {
      try { this.#wallet = await this.#dependencies.createWallet(session.fixture) } catch {
        await this.close()
        throw new DesktopError('SERVICE_INITIALIZATION_FAILED')
      }
    }
    return this.#wallet
  }

  async fundFixture(input: { readonly fixtureId: string }) {
    const session = this.#sessionFor(input.fixtureId)
    const wallet = await this.#walletFor(session)
    await wallet.sendVaultAction({ kind: 'approveFunding', amount: session.fee })
    const funded = await wallet.sendVaultAction({ kind: 'fund' })
    return publicAction(funded)
  }

  async proposeReport(input: { readonly fixtureId: string; readonly reportHash: `0x${string}`; readonly contentRevisionHash: string }) {
    const session = this.#sessionFor(input.fixtureId)
    const wallet = await this.#walletFor(session)
    const submitted = await wallet.sendVaultAction({ kind: 'proposeReport', reportHash: input.reportHash })
    if (session.room.role === 'referee') {
      await this.#appendLocal(session, 'reportProposal', {
        reportHash: input.reportHash,
        contentRevisionHash: input.contentRevisionHash
      })
    }
    return publicAction(submitted)
  }

  async acceptReport(input: {
    readonly fixtureId: string
    readonly captain: 'home' | 'away'
    readonly reportHash: `0x${string}`
    readonly nonce: string
    readonly deadline: string
  }) {
    const session = this.#sessionFor(input.fixtureId)
    const nonce = BigInt(input.nonce)
    const deadline = BigInt(input.deadline)
    const evidence = await (await this.#walletFor(session)).signApproval({
      ...this.#dependencies.approvalContext(input.fixtureId),
      captain: input.captain,
      reportHash: input.reportHash,
      nonce,
      deadline
    })
    this.#approvals.set(input.captain, { ...evidence, reportHash: input.reportHash, nonce, deadline })
    const expectedRole = input.captain === 'home' ? 'homeCaptain' : 'awayCaptain'
    if (session.room.role === expectedRole) {
      await this.#appendLocal(session, 'reportAcceptance', { reportHash: input.reportHash })
    }
    return { captain: evidence.captain, digest: evidence.digest }
  }

  async settleFixture(input: { readonly fixtureId: string }) {
    const session = this.#sessionFor(input.fixtureId)
    const home = this.#approvals.get('home')
    const away = this.#approvals.get('away')
    if (home === undefined || away === undefined) throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'approvals-missing')
    const state = await (await this.#walletFor(session)).sendVaultAction({
      kind: 'settle',
      homeApproval: { reportHash: home.reportHash, nonce: home.nonce, deadline: home.deadline, signature: home.signature },
      awayApproval: { reportHash: away.reportHash, nonce: away.nonce, deadline: away.deadline, signature: away.signature }
    })
    return publicAction(state)
  }

  async exportProof(input: { readonly fixtureId: string }) {
    this.#sessionFor(input.fixtureId)
    const defaultName = `matchseal-${input.fixtureId}-proof.json`
    const path = await this.#dependencies.chooseProofPath(defaultName)
    if (path === null) return { canceled: true }
    try {
      const projected = this.#dependencies.projectProof(await this.#dependencies.proofSource(input.fixtureId))
      await this.#dependencies.writeProofAtomic(path, `${JSON.stringify(projected, null, 2)}\n`)
      return { canceled: false, fileName: basename(path) }
    } catch {
      throw new DesktopError('PROOF_EXPORT_FAILED')
    }
  }

  async readiness() {
    const assets = await this.#dependencies.assetReadiness()
    const assistantStatus = this.#assistant?.status()
    const model = assistantStatus?.lifecycle === 'ready' ? 'ready'
      : assistantStatus?.lastErrorCode != null ? 'error' : assets.model
    const walletStatus = this.#wallet?.status()
    return {
      room: this.#session === null ? 'missing' : 'ready',
      model,
      rules: assets.rules,
      wallet: walletStatus?.readiness === 'ready' ? 'ready' : 'missing',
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

  async #appendLocal(session: FixtureSession, eventType: MatchEvent['eventType'], payload: MatchEvent['payload']): Promise<void> {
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
    await session.room.append(MatchEventSchema.parse(session.room.sign(draft)))
    await this.#snapshotAndNotify(session)
  }

  async #snapshotAndNotify(session: FixtureSession) {
    const snapshot = await session.room.snapshot()
    const message: RendererEvent = {
      type: 'snapshot-changed', fixtureId: snapshot.fixtureId, eventCount: snapshot.eventCount
    }
    for (const subscriber of this.#subscribers) subscriber(message)
    return { ...publicSnapshot(snapshot), readiness: await this.readiness() }
  }

  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise
    const services = [this.#wallet, this.#assistant, this.#session?.room].filter((service): service is WalletFacade | AssistantFacade | RoomFacade => service !== null && service !== undefined)
    this.#wallet = null
    this.#assistant = null
    this.#session = null
    this.#subscribers.clear()
    this.#approvals.clear()
    this.#closePromise = (async () => {
      for (const service of services) {
        let closeOperation: Promise<unknown>
        try { closeOperation = Promise.resolve(service.close()) } catch { closeOperation = Promise.resolve() }
        await new Promise<void>((resolve) => {
          const timeout = setTimeout(resolve, this.#dependencies.closeTimeoutMs ?? 5_000)
          void closeOperation.finally(() => { clearTimeout(timeout); resolve() }).catch(() => undefined)
        })
      }
    })()
    return this.#closePromise
  }
}
