import { Buffer } from 'node:buffer'
import Autobase from 'autobase'
import c from 'compact-encoding'
import Corestore from 'corestore'
import Hyperbee from 'hyperbee'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import Hyperswarm from 'hyperswarm'
import { MatchEventSchema, computeFixtureConfigurationHash, type Fixture, type MatchEvent } from '@matchseal/domain'
import {
  MatchRoom,
  createLocalP2PTestnet,
  createSigningIdentity,
  signEvent,
  type LocalP2PTestnet,
  type SigningIdentity
} from '../src/index.js'
import { isBoundedJson } from '../src/safe.js'
import { applyRoomCommands, openMatchView, type MaterializedState, type MatchView } from '../src/view.js'

type ClosableMatchView = MatchView & { close(): Promise<void> }

interface Harness {
  readonly root: string
  readonly fixture: Fixture
  readonly organizer: SigningIdentity
  readonly referee: SigningIdentity
  readonly home: SigningIdentity
  readonly away: SigningIdentity
}

const rooms: MatchRoom[] = []
const roots: string[] = []
const testnets: LocalP2PTestnet[] = []
const extraSwarms: Hyperswarm[] = []

async function harness(): Promise<Harness> {
  const organizer = createSigningIdentity()
  const referee = createSigningIdentity()
  const home = createSigningIdentity()
  const away = createSigningIdentity()
  const root = await mkdtemp(join(tmpdir(), 'matchseal-p2p-'))
  roots.push(root)
  return {
    root,
    organizer,
    referee,
    home,
    away,
    fixture: {
      fixtureId: 'fixture-p2p',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      organizerPublicKey: organizer.publicKey,
      refereePublicKey: referee.publicKey,
      homeCaptainPublicKey: home.publicKey,
      awayCaptainPublicKey: away.publicKey,
      refereeFeeUnits: 1n
    }
  }
}

afterEach(async () => {
  await Promise.allSettled(rooms.splice(0).map(async (room) => room.close()))
  await Promise.allSettled(testnets.splice(0).map(async (testnet) => testnet.close()))
  await Promise.allSettled(extraSwarms.splice(0).map(async (swarm) => swarm.destroy()))
  await Promise.allSettled(roots.splice(0).map(async (root) => rm(root, { force: true, recursive: true })))
})

async function openWritableMaterializedView(base: Autobase<unknown, MatchView>): Promise<{
  readonly readSession: ClosableMatchView
  readonly view: ClosableMatchView
}> {
  const internalStore = (base as unknown as {
    _viewStore: {
      get(options: { name: string; valueEncoding: 'json' }): MatchView
      getViewByName(name: string): { batch: { ready(): Promise<void>; update(): Promise<number> } }
    }
  })._viewStore
  const readSession = internalStore.get({ name: 'matchseal-view', valueEncoding: 'json' }) as ClosableMatchView
  await readSession.ready()
  const writableCore = internalStore.getViewByName('matchseal-view').batch
  await writableCore.ready()
  await writableCore.update()
  const view = new Hyperbee(writableCore as ConstructorParameters<typeof Hyperbee>[0], {
    keyEncoding: 'utf-8',
    valueEncoding: 'json'
  }) as ClosableMatchView
  await view.ready()
  return { readSession, view }
}

async function rewritePersistedMaterializedState(
  storage: string,
  transform: (current: MaterializedState) => unknown
): Promise<void> {
  const store = new Corestore(storage)
  const base = new Autobase<unknown, MatchView>(store, null, {
    valueEncoding: c.json,
    open: openMatchView,
    apply: applyRoomCommands
  })
  let writable: Awaited<ReturnType<typeof openWritableMaterializedView>> | null = null
  try {
    await base.ready()
    await base.update()
    await base.view.core.update()
    writable = await openWritableMaterializedView(base)
    const entry = await writable.view.get('meta/materialized')
    if (entry === null) throw new Error('MATERIALIZED_STATE_MISSING')
    await writable.view.put('meta/materialized', transform(entry.value as MaterializedState))
  } finally {
    if (writable !== null) {
      await Promise.allSettled([writable.view.close(), writable.readSession.close()])
    }
    await Promise.allSettled([base.close(), store.close()])
  }
}

describe('MatchRoom admission over real Hyperswarm replication', () => {
  it('creates a host room and admits a distinct guest Autobase writer from a scoped invite', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage: join(setup.root, 'host')
    })
    rooms.push(host)
    const invite = await host.invite({ role: 'referee', expiresAt: Date.now() + 60_000 })
    const guest = await MatchRoom.join({
      invite,
      signingIdentity: setup.referee,
      storage: join(setup.root, 'guest'),
      timeoutMs: 30_000
    })
    rooms.push(guest)

    const [hostSnapshot, guestSnapshot] = await Promise.all([host.snapshot(), guest.snapshot()])
    expect(hostSnapshot.fixtureId).toBe(setup.fixture.fixtureId)
    expect(guestSnapshot.fixtureId).toBe(setup.fixture.fixtureId)
    expect(hostSnapshot.admittedWriters).toEqual(guestSnapshot.admittedWriters)
    expect(hostSnapshot.admittedWriters.map(({ role }) => role)).toEqual(['organizer', 'referee'])
    expect(hostSnapshot.peerId).not.toBe(guestSnapshot.peerId)
    expect(JSON.stringify(hostSnapshot)).not.toContain(invite)
  }, 60_000)

  it('quarantines malformed, forged, and signer-role mismatched events with stable reasons', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage: join(setup.root, 'host')
    })
    rooms.push(host)
    const valid = host.sign({
      eventId: 'created',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:00:00.000Z',
      lamportTime: 0,
      previousEventHash: null
    })
    await host.append(valid)
    await host.append({ nope: true })
    await host.append({ ...valid, eventId: 'forged' })
    await host.append({ ...valid, eventId: 'wrong-role', writerRole: 'referee' })
    const { signature: _signature, ...unsignedValid } = valid
    await host.append(signEvent({ ...unsignedValid, eventId: 'wrong-fixture', fixtureId: 'other-fixture' }, setup.organizer))
    await host.append(host.sign({ eventId: 'broken-chain', eventType: 'fixtureFunded', payload: { transactionHash: '0xbroken' }, createdAt: '2026-07-12T00:01:00.000Z', lamportTime: 1, previousEventHash: '0xwrong' }))

    const snapshot = await host.waitForLocalStability({ eventCount: 1, quarantineCount: 5, timeoutMs: 5_000 })
    expect(snapshot.eventCount).toBe(1)
    expect(snapshot.quarantineReasons).toMatchObject({
      SCHEMA_INVALID: 1,
      SIGNATURE_INVALID: 1,
      SIGNER_ROLE_MISMATCH: 1,
      FIXTURE_MISMATCH: 1,
      PREVIOUS_HASH_MISMATCH: 1
    })
    expect(snapshot.events).toEqual([valid])
  }, 20_000)

  it('totally handles arbitrary malformed input, redacts bearer material, and accepts a valid follow-up', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({ bootstrap: testnet.bootstrap, fixture: setup.fixture, role: 'organizer', signingIdentity: setup.organizer, storage: join(setup.root, 'host') })
    rooms.push(host)
    const token = await host.invite({ role: 'referee', expiresAt: Date.now() + 60_000 })
    const [payload, proof] = token.split('.')
    const circular: Record<string, unknown> = { invite: token, mac: proof, proof, capability: payload, metadata: { bearer: token } }
    circular['self'] = circular
    const deep: Record<string, unknown> = {}
    let cursor = deep
    for (let index = 0; index < 100; index += 1) {
      const next: Record<string, unknown> = {}
      cursor['next'] = next
      cursor = next
    }
    const captured: string[] = []
    const originalError = console.error
    const originalLog = console.log
    console.error = (...values: unknown[]) => { captured.push(values.join(' ')) }
    console.log = (...values: unknown[]) => { captured.push(values.join(' ')) }
    try {
      for (const malformed of [undefined, null, [], 7, 'text', deep, circular, { huge: 'x'.repeat(200_000) }]) {
        await host.append(malformed)
      }
    } finally {
      console.error = originalError
      console.log = originalLog
    }
    const valid = host.sign({ eventId: 'created-after-malformed', eventType: 'fixtureCreated', payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) }, createdAt: '2026-07-12T00:00:00.000Z', lamportTime: 0, previousEventHash: null })
    await host.append(valid)

    const snapshot = await host.waitForLocalStability({ eventCount: 1, quarantineCount: 8, timeoutMs: 5_000 })
    const exposed = JSON.stringify({ snapshot, captured })
    expect(snapshot.events).toEqual([valid])
    expect(snapshot.quarantine).toHaveLength(8)
    expect(snapshot.quarantine.every((record) => Object.keys(record).every((key) => ['eventId', 'inputHash', 'reason', 'sourceWriterKey'].includes(key)))).toBe(true)
    for (const component of [token, payload, proof]) expect(exposed).not.toContain(component)
  }, 20_000)

  it('uses fixed byte ordering for Unicode quarantine and ignores append permutations', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({ bootstrap: testnet.bootstrap, fixture: setup.fixture, role: 'organizer', signingIdentity: setup.organizer, storage: join(setup.root, 'host') })
    rooms.push(host)
    const malformed = [{ eventId: 'é', value: '雪' }, { eventId: 'e\u0301', value: '☃' }]
    const originalLocaleCompare = String.prototype.localeCompare
    String.prototype.localeCompare = () => { throw new Error('LOCALE_COMPARE_FORBIDDEN') }
    try {
      await host.append(malformed[0])
      await host.append(malformed[1])
      const first = await host.waitForLocalStability({ quarantineCount: 2, timeoutMs: 5_000 })
      await host.append(malformed[1])
      await host.append(malformed[0])
      const second = await host.waitForLocalStability({ quarantineCount: 2, timeoutMs: 5_000 })
      expect(second.quarantine).toEqual(first.quarantine)
      expect(second.convergenceHash).toBe(first.convergenceHash)
    } finally {
      String.prototype.localeCompare = originalLocaleCompare
    }
  }, 15_000)

  it('converges deterministic signed event state after independent offline writes and swarm reconnect', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage: join(setup.root, 'host')
    })
    rooms.push(host)
    const invite = await host.invite({ role: 'referee', expiresAt: Date.now() + 60_000 })
    const guest = await MatchRoom.join({
      invite,
      signingIdentity: setup.referee,
      storage: join(setup.root, 'guest'),
      timeoutMs: 15_000
    })
    rooms.push(guest)
    const created = host.sign({
      eventId: 'created',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:00:00.000Z',
      lamportTime: 0,
      previousEventHash: null
    })
    await host.append(created)
    const [initial, initialGuest] = await Promise.all([
      host.waitForConvergence({ eventCount: 1, peerAckCount: 2, timeoutMs: 10_000 }),
      guest.waitForConvergence({ eventCount: 1, peerAckCount: 2, timeoutMs: 10_000 })
    ])
    expect(initialGuest.convergenceHash).toBe(initial.convergenceHash)
    const hostPeerId = initial.peerId
    await Promise.all([host.disconnect(), guest.disconnect()])

    await host.append(host.sign({
      eventId: 'funded',
      eventType: 'fixtureFunded',
      payload: { transactionHash: '0xfunded' },
      createdAt: '2026-07-12T00:01:00.000Z',
      lamportTime: 1,
      previousEventHash: host.eventHash(created)
    }))
    await guest.append(guest.sign({
      eventId: 'kickoff',
      eventType: 'kickoff',
      payload: { minute: 0 },
      createdAt: '2026-07-12T00:02:00.000Z',
      lamportTime: 1,
      previousEventHash: null
    }))
    await Promise.all([host.reconnect(), guest.reconnect()])

    const [first, second] = await Promise.all([
      host.waitForConvergence({ eventCount: 3, peerAckCount: 2, timeoutMs: 15_000 }),
      guest.waitForConvergence({ eventCount: 3, peerAckCount: 2, timeoutMs: 15_000 })
    ])
    expect(first.peerId).toBe(hostPeerId)
    expect(second.events).toEqual(first.events)
    expect(second.events.map((event: MatchEvent) => event.eventId).toSorted()).toEqual(['created', 'funded', 'kickoff'])
    expect(second.convergenceHash).toBe(first.convergenceHash)
    expect(first.peerAckCount).toBeGreaterThanOrEqual(2)
    expect(new Set(first.peerAcknowledgments.map(({ writerKey }) => writerKey)).size).toBeGreaterThanOrEqual(2)
  }, 45_000)

  it('deduplicates identical delivery and deterministically quarantines conflicting event IDs', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({ bootstrap: testnet.bootstrap, fixture: setup.fixture, role: 'organizer', signingIdentity: setup.organizer, storage: join(setup.root, 'host') })
    rooms.push(host)
    const valid = host.sign({ eventId: 'same-id', eventType: 'fixtureCreated', payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) }, createdAt: '2026-07-12T00:00:00.000Z', lamportTime: 0, previousEventHash: null })
    await host.append(valid)
    await host.append(valid)
    expect((await host.waitForLocalStability({ eventCount: 1, timeoutMs: 3_000 })).quarantineCount).toBe(0)
    const conflict = host.sign({ eventId: 'same-id', eventType: 'fixtureCreated', payload: { configurationHash: 'altered' }, createdAt: '2026-07-12T00:00:00.000Z', lamportTime: 0, previousEventHash: null })
    await host.append(conflict)
    const snapshot = await host.waitForLocalStability({ eventCount: 0, quarantineCount: 2, timeoutMs: 3_000 })
    expect(snapshot.quarantineReasons).toEqual({ DUPLICATE_EVENT_ID_CONFLICT: 2 })
    expect(snapshot.converged).toBe(false)
  }, 15_000)

  it('does not report count-only convergence after a multi-peer room disconnects', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({ bootstrap: testnet.bootstrap, fixture: setup.fixture, role: 'organizer', signingIdentity: setup.organizer, storage: join(setup.root, 'host') })
    rooms.push(host)
    const invite = await host.invite({ role: 'referee', expiresAt: Date.now() + 60_000 })
    const guest = await MatchRoom.join({ invite, signingIdentity: setup.referee, storage: join(setup.root, 'guest'), timeoutMs: 10_000 })
    rooms.push(guest)
    await Promise.all([host.disconnect(), guest.disconnect()])
    await expect(host.waitForConvergence({ eventCount: 0, timeoutMs: 250 })).rejects.toMatchObject({ code: 'CONVERGENCE_TIMEOUT' })
    await Promise.all([host.close(), host.close(), guest.close(), guest.close()])
  }, 15_000)

  it('never reports one-writer network convergence or accepts a threshold below two', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage: join(setup.root, 'host')
    })
    rooms.push(host)

    const local = await host.waitForLocalStability({ eventCount: 0, timeoutMs: 3_000 })
    expect(new Set(local.admittedWriters.map(({ writerKey }) => writerKey)).size).toBe(1)
    expect(local.peerAckCount).toBe(1)
    expect(local.converged).toBe(false)
    for (const peerAckCount of [0, 1]) {
      await expect(host.waitForConvergence({ eventCount: 0, peerAckCount, timeoutMs: 250 }))
        .rejects.toMatchObject({ code: 'PEER_ACK_THRESHOLD_TOO_LOW' })
    }
  }, 15_000)

  it('does not count an unrelated live swarm connection as a peer acknowledgment', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({ bootstrap: testnet.bootstrap, fixture: setup.fixture, role: 'organizer', signingIdentity: setup.organizer, storage: join(setup.root, 'host') })
    rooms.push(host)
    const guest = await MatchRoom.join({ invite: await host.invite({ role: 'referee', expiresAt: Date.now() + 60_000 }), signingIdentity: setup.referee, storage: join(setup.root, 'guest'), timeoutMs: 10_000 })
    rooms.push(guest)
    const created = host.sign({ eventId: 'created-before-unrelated', eventType: 'fixtureCreated', payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) }, createdAt: '2026-07-12T00:00:00.000Z', lamportTime: 0, previousEventHash: null })
    await host.append(created)
    const [initial] = await Promise.all([
      host.waitForConvergence({ eventCount: 1, peerAckCount: 2, timeoutMs: 10_000 }),
      guest.waitForConvergence({ eventCount: 1, peerAckCount: 2, timeoutMs: 10_000 })
    ])
    await guest.disconnect()
    await host.append(host.sign({ eventId: 'funded-with-unrelated', eventType: 'fixtureFunded', payload: { transactionHash: '0xunrelated' }, createdAt: '2026-07-12T00:00:01.000Z', lamportTime: 1, previousEventHash: host.eventHash(created) }))
    const unrelated = new Hyperswarm({ bootstrap: testnet.bootstrap })
    extraSwarms.push(unrelated)
    unrelated.on('error', () => {})
    const connected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('UNRELATED_CONNECTION_TIMEOUT')), 5_000)
      unrelated.on('connection', (connection: { on(event: string, listener: () => void): void }) => {
        clearTimeout(timer)
        connection.on('error', () => {})
        resolve()
      })
    })
    unrelated.joinPeer(Buffer.from(initial.peerId, 'hex'))
    await connected
    await expect(host.waitForConvergence({ eventCount: 2, peerAckCount: 2, timeoutMs: 250 })).rejects.toMatchObject({ code: 'CONVERGENCE_TIMEOUT' })
  }, 20_000)

  it('does not accept equal-count divergent branches or stale acknowledgments before real synchronization', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({ bootstrap: testnet.bootstrap, fixture: setup.fixture, role: 'organizer', signingIdentity: setup.organizer, storage: join(setup.root, 'host') })
    rooms.push(host)
    const guest = await MatchRoom.join({ invite: await host.invite({ role: 'referee', expiresAt: Date.now() + 60_000 }), signingIdentity: setup.referee, storage: join(setup.root, 'guest'), timeoutMs: 10_000 })
    rooms.push(guest)
    const created = host.sign({ eventId: 'created-before-branch', eventType: 'fixtureCreated', payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) }, createdAt: '2026-07-12T00:00:00.000Z', lamportTime: 0, previousEventHash: null })
    await host.append(created)
    const [initialHost] = await Promise.all([
      host.waitForConvergence({ eventCount: 1, peerAckCount: 2, timeoutMs: 10_000 }),
      guest.waitForConvergence({ eventCount: 1, peerAckCount: 2, timeoutMs: 10_000 })
    ])
    await Promise.all([host.disconnect(), guest.disconnect()])
    await host.append(host.sign({ eventId: 'host-only', eventType: 'fixtureFunded', payload: { transactionHash: '0xhost' }, createdAt: '2026-07-12T00:00:01.000Z', lamportTime: 1, previousEventHash: host.eventHash(created) }))
    await guest.append(guest.sign({ eventId: 'guest-only', eventType: 'kickoff', payload: { minute: 0 }, createdAt: '2026-07-12T00:00:02.000Z', lamportTime: 1, previousEventHash: null }))
    const [hostBranch, guestBranch] = await Promise.all([host.snapshot(), guest.snapshot()])
    expect(hostBranch.eventCount).toBe(guestBranch.eventCount)
    expect(hostBranch.convergenceHash).not.toBe(guestBranch.convergenceHash)
    expect(hostBranch.convergenceHash).not.toBe(initialHost.convergenceHash)
    await expect(host.waitForConvergence({ eventCount: 2, peerAckCount: 2, timeoutMs: 250 })).rejects.toMatchObject({ code: 'CONVERGENCE_TIMEOUT' })
    await Promise.all([host.reconnect(), guest.reconnect()])
    const [syncedHost, syncedGuest] = await Promise.all([
      host.waitForConvergence({ eventCount: 3, peerAckCount: 2, timeoutMs: 15_000 }),
      guest.waitForConvergence({ eventCount: 3, peerAckCount: 2, timeoutMs: 15_000 })
    ])
    expect(syncedGuest.events).toEqual(syncedHost.events)
    expect(syncedGuest.convergenceHash).toBe(syncedHost.convergenceHash)
    expect(syncedHost.peerAcknowledgments.every(({ convergenceHash }) => convergenceHash === syncedHost.convergenceHash)).toBe(true)
  }, 35_000)

  it('converges three peers while retaining correction audit history', async () => {
    const setup = await harness()
    const home = createSigningIdentity()
    const fixture = { ...setup.fixture, homeCaptainPublicKey: home.publicKey }
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({ bootstrap: testnet.bootstrap, fixture, role: 'organizer', signingIdentity: setup.organizer, storage: join(setup.root, 'host') })
    rooms.push(host)
    const referee = await MatchRoom.join({ invite: await host.invite({ role: 'referee', expiresAt: Date.now() + 60_000 }), signingIdentity: setup.referee, storage: join(setup.root, 'referee'), timeoutMs: 10_000 })
    rooms.push(referee)
    const captain = await MatchRoom.join({ invite: await host.invite({ role: 'homeCaptain', expiresAt: Date.now() + 60_000 }), signingIdentity: home, storage: join(setup.root, 'captain'), timeoutMs: 10_000 })
    rooms.push(captain)
    const created = host.sign({ eventId: 'created', eventType: 'fixtureCreated', payload: { configurationHash: computeFixtureConfigurationHash(fixture) }, createdAt: '2026-07-12T00:00:00.000Z', lamportTime: 0, previousEventHash: null })
    const kickoff = referee.sign({ eventId: 'kickoff', eventType: 'kickoff', payload: { minute: 0 }, createdAt: '2026-07-12T00:01:00.000Z', lamportTime: 1, previousEventHash: null })
    const goal = referee.sign({ eventId: 'goal', eventType: 'goal', payload: { minute: 10, side: 'home', scorer: 'Player' }, createdAt: '2026-07-12T00:02:00.000Z', lamportTime: 2, previousEventHash: referee.eventHash(kickoff) })
    const correction = referee.sign({ eventId: 'correction', eventType: 'correction', payload: { targetEventId: 'goal', reason: 'No goal' }, createdAt: '2026-07-12T00:03:00.000Z', lamportTime: 3, previousEventHash: referee.eventHash(goal) })
    await host.append(created)
    await referee.append(kickoff)
    await referee.append(goal)
    await referee.append(correction)
    const [expected, refereeSnapshot, captainSnapshot] = await Promise.all([
      host.waitForConvergence({ eventCount: 4, peerAckCount: 3, timeoutMs: 15_000 }),
      referee.waitForConvergence({ eventCount: 4, peerAckCount: 3, timeoutMs: 15_000 }),
      captain.waitForConvergence({ eventCount: 4, peerAckCount: 3, timeoutMs: 15_000 })
    ])
    expect(refereeSnapshot.events).toEqual(captainSnapshot.events)
    expect(refereeSnapshot.convergenceHash).toBe(expected.convergenceHash)
    expect(refereeSnapshot.events.at(-1)?.eventType).toBe('correction')
    expect(refereeSnapshot.admittedWriters).toHaveLength(3)
  }, 45_000)

  it('derives local predecessors per writer across four-peer interleaving and accepts each append only after materialization', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage: join(setup.root, 'host')
    })
    rooms.push(host)
    const referee = await MatchRoom.join({
      invite: await host.invite({ role: 'referee', expiresAt: Date.now() + 60_000 }),
      signingIdentity: setup.referee,
      storage: join(setup.root, 'referee'),
      timeoutMs: 10_000
    })
    rooms.push(referee)
    const homeCaptain = await MatchRoom.join({
      invite: await host.invite({ role: 'homeCaptain', expiresAt: Date.now() + 60_000 }),
      signingIdentity: setup.home,
      storage: join(setup.root, 'home-captain'),
      timeoutMs: 10_000
    })
    rooms.push(homeCaptain)
    const awayCaptain = await MatchRoom.join({
      invite: await host.invite({ role: 'awayCaptain', expiresAt: Date.now() + 60_000 }),
      signingIdentity: setup.away,
      storage: join(setup.root, 'away-captain'),
      timeoutMs: 10_000
    })
    rooms.push(awayCaptain)

    const created = await host.appendLocalEvent({
      eventId: 'created-safe',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:00:00.000Z'
    })
    await Promise.all([
      host.waitForConvergence({ eventCount: 1, peerAckCount: 4, timeoutMs: 20_000 }),
      referee.waitForConvergence({ eventCount: 1, peerAckCount: 4, timeoutMs: 20_000 }),
      homeCaptain.waitForConvergence({ eventCount: 1, peerAckCount: 4, timeoutMs: 20_000 }),
      awayCaptain.waitForConvergence({ eventCount: 1, peerAckCount: 4, timeoutMs: 20_000 })
    ])
    const kickoff = await referee.appendLocalEvent({
      eventId: 'kickoff-safe',
      eventType: 'kickoff',
      payload: { minute: 0 },
      createdAt: '2026-07-12T00:01:00.000Z'
    })
    const homeAppeal = await homeCaptain.appendLocalEvent({
      eventId: 'home-appeal-safe',
      eventType: 'correctionRequest',
      payload: { targetEventId: 'kickoff-safe', reason: 'Check added time' },
      createdAt: '2026-07-12T00:02:00.000Z'
    })
    const awayAppeal = await awayCaptain.appendLocalEvent({
      eventId: 'away-appeal-safe',
      eventType: 'correctionRequest',
      payload: { targetEventId: 'kickoff-safe', reason: 'Check player position' },
      createdAt: '2026-07-12T00:03:00.000Z'
    })
    const funded = await host.appendLocalEvent({
      eventId: 'funded-safe',
      eventType: 'fixtureFunded',
      payload: { transactionHash: '0xfunded-safe' },
      createdAt: '2026-07-12T00:04:00.000Z'
    })
    const goal = await referee.appendLocalEvent({
      eventId: 'goal-safe',
      eventType: 'goal',
      payload: { minute: 12, side: 'home', scorer: 'Player One' },
      createdAt: '2026-07-12T00:05:00.000Z'
    })
    const homeFollowUp = await homeCaptain.appendLocalEvent({
      eventId: 'home-follow-up-safe',
      eventType: 'correctionRequest',
      payload: { targetEventId: 'goal-safe', reason: 'Confirm scorer identity' },
      createdAt: '2026-07-12T00:06:00.000Z'
    })
    const awayFollowUp = await awayCaptain.appendLocalEvent({
      eventId: 'away-follow-up-safe',
      eventType: 'correctionRequest',
      payload: { targetEventId: 'goal-safe', reason: 'Confirm defensive touch' },
      createdAt: '2026-07-12T00:07:00.000Z'
    })

    const [snapshot] = await Promise.all([
      host.waitForConvergence({ eventCount: 8, peerAckCount: 4, timeoutMs: 25_000 }),
      referee.waitForConvergence({ eventCount: 8, peerAckCount: 4, timeoutMs: 25_000 }),
      homeCaptain.waitForConvergence({ eventCount: 8, peerAckCount: 4, timeoutMs: 25_000 }),
      awayCaptain.waitForConvergence({ eventCount: 8, peerAckCount: 4, timeoutMs: 25_000 })
    ])
    expect(snapshot.quarantineReasons['PREVIOUS_HASH_MISMATCH']).toBeUndefined()
    expect(snapshot.events).toEqual(expect.arrayContaining([
      created,
      kickoff,
      homeAppeal,
      awayAppeal,
      funded,
      goal,
      homeFollowUp,
      awayFollowUp
    ]))
    expect(funded.previousEventHash).toBe(host.eventHash(created))
    expect(goal.previousEventHash).toBe(referee.eventHash(kickoff))
    expect(homeFollowUp.previousEventHash).toBe(homeCaptain.eventHash(homeAppeal))
    expect(awayFollowUp.previousEventHash).toBe(awayCaptain.eventHash(awayAppeal))
  }, 60_000)

  it('fails local append before signing an unsafe Lamport increment when the accepted maximum is exhausted', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage: join(setup.root, 'host')
    })
    rooms.push(host)

    await host.append(host.sign({
      eventId: 'created-max-lamport',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:00:00.000Z',
      lamportTime: Number.MAX_SAFE_INTEGER,
      previousEventHash: null
    }))
    await host.waitForLocalStability({ eventCount: 1, timeoutMs: 5_000 })

    await expect(host.appendLocalEvent({
      eventId: 'funded-overflow',
      eventType: 'fixtureFunded',
      payload: { transactionHash: '0xoverflow' },
      createdAt: '2026-07-12T00:01:00.000Z'
    })).rejects.toMatchObject({ code: 'LOCAL_APPEND_LAMPORT_EXHAUSTED' })

    const snapshot = await host.snapshot()
    expect(snapshot.eventCount).toBe(1)
    expect(snapshot.quarantineCount).toBe(0)
    expect(snapshot.events[0]?.lamportTime).toBe(Number.MAX_SAFE_INTEGER)
  }, 20_000)

  it('throws a bounded rejection when a local append is quarantined instead of reporting success', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage: join(setup.root, 'host')
    })
    rooms.push(host)

    await expect(host.appendLocalEvent({
      eventId: 'funded-before-create',
      eventType: 'fixtureFunded',
      payload: { transactionHash: '0xtoo-early' },
      createdAt: '2026-07-12T00:00:00.000Z'
    })).rejects.toMatchObject({ code: 'LOCAL_APPEND_QUARANTINED', reason: 'FIXTURE_NOT_CREATED' })

    const snapshot = await host.waitForLocalStability({ eventCount: 0, quarantineCount: 1, timeoutMs: 5_000 })
    expect(snapshot.events).toEqual([])
    expect(snapshot.quarantineReasons).toMatchObject({ FIXTURE_NOT_CREATED: 1 })
  }, 20_000)

  it('keeps a domain-rejected event with the bounded-input maximum event ID readable across a real restart', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const storage = join(setup.root, 'host')
    const createOptions = {
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer' as const,
      signingIdentity: setup.organizer,
      storage
    }
    const host = await MatchRoom.create(createOptions)
    rooms.push(host)
    const eventId = 'e'.repeat(4_096)
    const rejected = host.sign({
      eventId,
      eventType: 'fixtureFunded',
      payload: { transactionHash: '0xmax-event-id' },
      createdAt: '2026-07-12T00:00:00.000Z',
      lamportTime: 0,
      previousEventHash: null
    })

    expect(eventId.length).toBeGreaterThan(128)
    expect(MatchEventSchema.safeParse(rejected).success).toBe(true)
    expect(isBoundedJson(rejected)).toBe(true)
    await expect(host.appendLocalEvent({
      eventId,
      eventType: 'fixtureFunded',
      payload: { transactionHash: '0xmax-event-id' },
      createdAt: '2026-07-12T00:00:00.000Z'
    })).rejects.toMatchObject({ code: 'LOCAL_APPEND_QUARANTINED', reason: 'FIXTURE_NOT_CREATED' })

    const snapshot = await host.snapshot()
    expect(snapshot.quarantine).toHaveLength(1)
    expect(snapshot.quarantine[0]?.eventId).toBe(eventId)

    await host.close()
    const restarted = await MatchRoom.create(createOptions)
    rooms.push(restarted)
    const restartedSnapshot = await restarted.snapshot()

    expect(restartedSnapshot.quarantine).toHaveLength(1)
    expect(restartedSnapshot.quarantine[0]?.eventId).toBe(eventId)
    expect(restartedSnapshot.maxLamportTime).toBe(0)
  }, 20_000)

  it('serializes same-writer local append derive/sign/append/materialize across Promise.all', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage: join(setup.root, 'host')
    })
    rooms.push(host)

    const [created, funded] = await Promise.all([
      host.appendLocalEvent({
        eventId: 'created-concurrent',
        eventType: 'fixtureCreated',
        payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
        createdAt: '2026-07-12T00:00:00.000Z'
      }),
      host.appendLocalEvent({
        eventId: 'funded-concurrent',
        eventType: 'fixtureFunded',
        payload: { transactionHash: '0xconcurrent' },
        createdAt: '2026-07-12T00:01:00.000Z'
      })
    ])

    const snapshot = await host.waitForLocalStability({ eventCount: 2, quarantineCount: 0, timeoutMs: 5_000 })
    expect(snapshot.events).toEqual([created, funded])
    expect(created.lamportTime).toBe(0)
    expect(created.previousEventHash).toBeNull()
    expect(funded.lamportTime).toBe(1)
    expect(funded.previousEventHash).toBe(host.eventHash(created))
  }, 20_000)

  it('persists the canonical same-writer chain head and max Lamport across restart after a domain rejection', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const storage = join(setup.root, 'host')
    const createOptions = {
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer' as const,
      signingIdentity: setup.organizer,
      storage
    }
    const host = await MatchRoom.create(createOptions)
    rooms.push(host)
    const rejectedDraft = {
      eventId: 'funded-before-create-restart',
      eventType: 'fixtureFunded',
      payload: { transactionHash: '0xrestart' },
      createdAt: '2026-07-12T00:00:00.000Z'
    } as const
    const rejected = host.sign({
      ...rejectedDraft,
      lamportTime: 0,
      previousEventHash: null
    })

    await expect(host.appendLocalEvent({
      ...rejectedDraft
    })).rejects.toMatchObject({ code: 'LOCAL_APPEND_QUARANTINED', reason: 'FIXTURE_NOT_CREATED' })

    const rejectedSnapshot = await host.snapshot()
    expect(rejectedSnapshot.maxLamportTime).toBe(0)
    expect(rejectedSnapshot.writerChainHeads).toEqual([
      { writerKey: rejectedSnapshot.writerId, headEventHash: host.eventHash(rejected), maxLamportTime: 0 }
    ])

    await host.close()
    const restarted = await MatchRoom.create(createOptions)
    rooms.push(restarted)
    const created = await restarted.appendLocalEvent({
      eventId: 'created-after-restart-rejection',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:01:00.000Z'
    })

    const snapshot = await restarted.waitForLocalStability({ eventCount: 1, quarantineCount: 1, timeoutMs: 5_000 })
    expect(created.lamportTime).toBe(1)
    expect(created.previousEventHash).toBe(host.eventHash(rejected))
    expect(snapshot.maxLamportTime).toBe(1)
    expect(snapshot.writerChainHeads).toEqual([
      { writerKey: snapshot.writerId, headEventHash: restarted.eventHash(created), maxLamportTime: 1 }
    ])
  }, 20_000)

  it('upgrades a legacy persisted materialized view before append and preserves the rejected-chain predecessor', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const storage = join(setup.root, 'host')
    const createOptions = {
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer' as const,
      signingIdentity: setup.organizer,
      storage
    }
    const host = await MatchRoom.create(createOptions)
    rooms.push(host)
    const rejectedDraft = {
      eventId: 'legacy-funded-before-create',
      eventType: 'fixtureFunded',
      payload: { transactionHash: '0xlegacy' },
      createdAt: '2026-07-12T00:00:00.000Z'
    } as const
    const rejected = host.sign({
      ...rejectedDraft,
      lamportTime: 0,
      previousEventHash: null
    })

    await expect(host.appendLocalEvent(rejectedDraft)).rejects.toMatchObject({
      code: 'LOCAL_APPEND_QUARANTINED',
      reason: 'FIXTURE_NOT_CREATED'
    })
    await host.close()

    await rewritePersistedMaterializedState(storage, (current) => {
      const { version: _version, writerChainHeads: _heads, maxLamportTime: _maxLamportTime, ...legacy } = current
      return legacy
    })

    const restarted = await MatchRoom.create(createOptions)
    rooms.push(restarted)
    const created = await restarted.appendLocalEvent({
      eventId: 'legacy-created-after-upgrade',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:01:00.000Z'
    })

    const snapshot = await restarted.waitForLocalStability({ eventCount: 1, quarantineCount: 1, timeoutMs: 5_000 })
    expect(created.lamportTime).toBe(1)
    expect(created.previousEventHash).toBe(host.eventHash(rejected))
    expect(snapshot.writerChainHeads).toEqual([
      { writerKey: snapshot.writerId, headEventHash: restarted.eventHash(created), maxLamportTime: 1 }
    ])
  }, 20_000)

  it('reconstructs stale v2 empty writer heads before appending after a quarantined chain-valid event', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const storage = join(setup.root, 'host')
    const createOptions = {
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer' as const,
      signingIdentity: setup.organizer,
      storage
    }
    const host = await MatchRoom.create(createOptions)
    rooms.push(host)
    const rejected = host.sign({
      eventId: 'stale-empty-head-rejected',
      eventType: 'fixtureFunded',
      payload: { transactionHash: '0xstale-empty-head' },
      createdAt: '2026-07-12T00:00:00.000Z',
      lamportTime: 0,
      previousEventHash: null
    })

    await expect(host.appendLocalEvent({
      eventId: 'stale-empty-head-rejected',
      eventType: 'fixtureFunded',
      payload: { transactionHash: '0xstale-empty-head' },
      createdAt: '2026-07-12T00:00:00.000Z'
    })).rejects.toMatchObject({ code: 'LOCAL_APPEND_QUARANTINED', reason: 'FIXTURE_NOT_CREATED' })
    await host.close()

    await rewritePersistedMaterializedState(storage, (current) => ({
      ...current,
      writerChainHeads: [],
      maxLamportTime: -1
    }))

    const restarted = await MatchRoom.create(createOptions)
    rooms.push(restarted)
    const created = await restarted.appendLocalEvent({
      eventId: 'created-after-stale-empty-head',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:01:00.000Z'
    })

    const snapshot = await restarted.snapshot()
    expect(created.lamportTime).toBe(1)
    expect(created.previousEventHash).toBe(restarted.eventHash(rejected))
    expect(snapshot.quarantineReasons).toMatchObject({ FIXTURE_NOT_CREATED: 1 })
    expect(snapshot.writerChainHeads).toEqual([
      { writerKey: snapshot.writerId, headEventHash: restarted.eventHash(created), maxLamportTime: 1 }
    ])
    expect(snapshot.maxLamportTime).toBe(1)
  }, 20_000)

  it('ignores a stale v2 maximum Lamport value instead of reporting false exhaustion', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const storage = join(setup.root, 'host')
    const createOptions = {
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer' as const,
      signingIdentity: setup.organizer,
      storage
    }
    const host = await MatchRoom.create(createOptions)
    rooms.push(host)

    const created = await host.appendLocalEvent({
      eventId: 'created-before-stale-max',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:00:00.000Z'
    })
    await host.close()

    await rewritePersistedMaterializedState(storage, (current) => ({
      ...current,
      maxLamportTime: Number.MAX_SAFE_INTEGER
    }))

    const restarted = await MatchRoom.create(createOptions)
    rooms.push(restarted)
    const funded = await restarted.appendLocalEvent({
      eventId: 'funded-after-stale-max',
      eventType: 'fixtureFunded',
      payload: { transactionHash: '0xstale-max' },
      createdAt: '2026-07-12T00:01:00.000Z'
    })

    const snapshot = await restarted.snapshot()
    expect(funded.lamportTime).toBe(1)
    expect(funded.previousEventHash).toBe(restarted.eventHash(created))
    expect(snapshot.maxLamportTime).toBe(1)
    expect(snapshot.eventCount).toBe(2)
  }, 20_000)

  it('fails closed on reopen when meta/materialized has a malformed future shape', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const storage = join(setup.root, 'host')
    const createOptions = {
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer' as const,
      signingIdentity: setup.organizer,
      storage
    }
    const host = await MatchRoom.create(createOptions)
    rooms.push(host)

    await host.appendLocalEvent({
      eventId: 'created-before-corruption',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:00:00.000Z'
    })
    await host.close()

    await rewritePersistedMaterializedState(storage, (current) => ({
      ...current,
      version: 2,
      writerChainHeads: [{ writerKey: 'zz', headEventHash: '0x1234', maxLamportTime: 0, extra: true }]
    }))

    const restarted = await MatchRoom.create(createOptions)
    rooms.push(restarted)

    await expect(restarted.appendLocalEvent({
      eventId: 'created-after-corruption',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:01:00.000Z'
    })).rejects.toThrow('MATERIALIZED_STATE_INVALID')
  }, 20_000)

  it('waits through delayed local materialization instead of failing after three stable samples', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    let hiddenSamples = 0
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage: join(setup.root, 'host'),
      testHooks: {
        observeLocalAppendSnapshot: (snapshot, context) => {
          if (context.event.eventId === 'created-delayed-materialization' && context.sample <= 4) {
            hiddenSamples = context.sample
            return {
              ...snapshot,
              events: snapshot.events.filter(({ eventId }) => eventId !== context.event.eventId)
            }
          }
          return snapshot
        }
      }
    })
    rooms.push(host)

    const created = await host.appendLocalEvent({
      eventId: 'created-delayed-materialization',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:00:00.000Z'
    }, { timeoutMs: 500 })

    expect(hiddenSamples).toBe(4)
    expect(created.eventId).toBe('created-delayed-materialization')
  }, 20_000)

  it('observes materialization in one final deadline refresh without oversleeping', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    let now = 10_000
    const observedAt: number[] = []
    const sleepDurations: number[] = []
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage: join(setup.root, 'host'),
      testHooks: {
        localAppendNow: () => now,
        localAppendSleep: async (durationMs) => {
          sleepDurations.push(durationMs)
          now += durationMs
        },
        observeLocalAppendSnapshot: (snapshot, context) => {
          if (context.event.eventId !== 'created-at-final-observation') return snapshot
          observedAt.push(now)
          if (now >= 10_125) return snapshot
          return {
            ...snapshot,
            events: snapshot.events.filter(({ eventId }) => eventId !== context.event.eventId)
          }
        }
      }
    })
    rooms.push(host)

    const created = await host.appendLocalEvent({
      eventId: 'created-at-final-observation',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:00:00.000Z'
    }, { timeoutMs: 125 })

    expect(created.eventId).toBe('created-at-final-observation')
    expect(sleepDurations).toEqual([50, 50, 25])
    expect(observedAt).toEqual([10_000, 10_050, 10_100, 10_125])
  }, 20_000)

  it('takes a fresh bounded observation when a pre-deadline snapshot finishes after the deadline', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    let now = 20_000
    const observedAt: number[] = []
    const sleepDurations: number[] = []
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage: join(setup.root, 'host'),
      testHooks: {
        localAppendNow: () => now,
        localAppendSleep: async (durationMs) => {
          sleepDurations.push(durationMs)
          now += durationMs
        },
        observeLocalAppendSnapshot: (snapshot, context) => {
          if (context.event.eventId !== 'created-after-stale-deadline-read') return snapshot
          observedAt.push(now)
          if (context.sample === 3) now = 20_126
          if (context.sample <= 3) {
            return {
              ...snapshot,
              events: snapshot.events.filter(({ eventId }) => eventId !== context.event.eventId)
            }
          }
          return snapshot
        }
      }
    })
    rooms.push(host)

    const created = await host.appendLocalEvent({
      eventId: 'created-after-stale-deadline-read',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:00:00.000Z'
    }, { timeoutMs: 125 })

    expect(created.eventId).toBe('created-after-stale-deadline-read')
    expect(sleepDurations).toEqual([50, 50])
    expect(observedAt).toEqual([20_000, 20_050, 20_100, 20_126])
  }, 20_000)

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 60_001])(
    'rejects invalid local append timeout %s before enqueueing another action',
    async (timeoutMs) => {
      const setup = await harness()
      const testnet = await createLocalP2PTestnet()
      testnets.push(testnet)
      const host = await MatchRoom.create({
        bootstrap: testnet.bootstrap,
        fixture: setup.fixture,
        role: 'organizer',
        signingIdentity: setup.organizer,
        storage: join(setup.root, 'host')
      })
      rooms.push(host)

      await expect(host.appendLocalEvent({
        eventId: 'invalid-timeout-event',
        eventType: 'fixtureCreated',
        payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
        createdAt: '2026-07-12T00:00:00.000Z'
      }, { timeoutMs })).rejects.toMatchObject({
        code: 'LOCAL_APPEND_INVALID_TIMEOUT',
        reason: 'INVALID_TIMEOUT'
      })

      const created = await host.appendLocalEvent({
        eventId: 'valid-after-invalid-timeout',
        eventType: 'fixtureCreated',
        payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
        createdAt: '2026-07-12T00:00:01.000Z'
      }, { timeoutMs: 500 })
      expect(created.eventId).toBe('valid-after-invalid-timeout')
    },
    20_000
  )

  it('waits until the full deadline before reporting a stable local append as missing', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    let observedSamples = 0
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage: join(setup.root, 'host'),
      testHooks: {
        observeLocalAppendSnapshot: (snapshot, context) => {
          if (context.event.eventId === 'created-missing-deadline') {
            observedSamples = context.sample
            return {
              ...snapshot,
              events: snapshot.events.filter(({ eventId }) => eventId !== context.event.eventId)
            }
          }
          return snapshot
        }
      }
    })
    rooms.push(host)

    await expect(host.appendLocalEvent({
      eventId: 'created-missing-deadline',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:00:00.000Z'
    }, { timeoutMs: 275 })).rejects.toMatchObject({ code: 'LOCAL_APPEND_MISSING' })

    expect(observedSamples).toBeGreaterThan(3)
  }, 20_000)

  it('rejects duplicate local event IDs, recovers for the next queued append, and preserves the timeout branch', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    let timeoutSamples = 0
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage: join(setup.root, 'host'),
      testHooks: {
        observeLocalAppendSnapshot: (snapshot, context) => {
          if (context.event.eventId === 'created-timeout-branch') {
            timeoutSamples = context.sample
            return {
              ...snapshot,
              convergenceHash: `pending-${context.sample}`,
              events: snapshot.events.filter(({ eventId }) => eventId !== context.event.eventId)
            }
          }
          return snapshot
        }
      }
    })
    rooms.push(host)

    const created = await host.appendLocalEvent({
      eventId: 'duplicate-local-id',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:00:00.000Z'
    })

    await expect(host.appendLocalEvent({
      eventId: 'duplicate-local-id',
      eventType: 'fixtureFunded',
      payload: { transactionHash: '0xduplicate' },
      createdAt: '2026-07-12T00:01:00.000Z'
    })).rejects.toMatchObject({ code: 'LOCAL_APPEND_CONFLICT', reason: 'DUPLICATE_EVENT_ID_CONFLICT' })

    const recovered = await host.appendLocalEvent({
      eventId: 'created-after-conflict',
      eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) },
      createdAt: '2026-07-12T00:02:00.000Z'
    })

    await expect(host.appendLocalEvent({
      eventId: 'created-timeout-branch',
      eventType: 'fixtureFunded',
      payload: { transactionHash: '0xtimeout' },
      createdAt: '2026-07-12T00:03:00.000Z'
    }, { timeoutMs: 275 })).rejects.toMatchObject({ code: 'LOCAL_APPEND_TIMEOUT' })

    const snapshot = await host.waitForLocalStability({ eventCount: 2, quarantineCount: 2, timeoutMs: 5_000 })
    expect(created.eventId).toBe('duplicate-local-id')
    expect(recovered.eventId).toBe('created-after-conflict')
    expect(snapshot.events).toEqual(expect.arrayContaining([
      recovered,
      expect.objectContaining({ eventId: 'created-timeout-branch', eventType: 'fixtureFunded' })
    ]))
    expect(snapshot.quarantineReasons).toMatchObject({ DUPLICATE_EVENT_ID_CONFLICT: 2 })
    expect(timeoutSamples).toBeGreaterThan(3)
  }, 20_000)

  it('rejects replay of a consumed invite by a distinct Autobase writer', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const host = await MatchRoom.create({ bootstrap: testnet.bootstrap, fixture: setup.fixture, role: 'organizer', signingIdentity: setup.organizer, storage: join(setup.root, 'host') })
    rooms.push(host)
    const invite = await host.invite({ role: 'referee', expiresAt: Date.now() + 60_000 })
    const guest = await MatchRoom.join({ invite, signingIdentity: setup.referee, storage: join(setup.root, 'guest-1'), timeoutMs: 10_000 })
    rooms.push(guest)
    await expect(MatchRoom.join({ invite, signingIdentity: setup.referee, storage: join(setup.root, 'guest-2'), timeoutMs: 500 }))
      .rejects.toMatchObject({ code: 'CONVERGENCE_TIMEOUT' })
    expect((await host.snapshot()).admittedWriters).toHaveLength(2)
  }, 20_000)

  it('reopens an admitted guest after invite expiry, appends, and converges while a fresh store is rejected', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const hostStorage = join(setup.root, 'host')
    const guestStorage = join(setup.root, 'guest')
    const createOptions = { bootstrap: testnet.bootstrap, fixture: setup.fixture, role: 'organizer' as const, signingIdentity: setup.organizer, storage: hostStorage }
    const host = await MatchRoom.create(createOptions)
    rooms.push(host)
    const expiresAt = Date.now() + 2_000
    const invite = await host.invite({ role: 'referee', expiresAt })
    const guest = await MatchRoom.join({ invite, signingIdentity: setup.referee, storage: guestStorage, timeoutMs: 10_000 })
    rooms.push(guest)
    const created = host.sign({ eventId: 'created', eventType: 'fixtureCreated', payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) }, createdAt: '2026-07-12T00:00:00.000Z', lamportTime: 0, previousEventHash: null })
    await host.append(created)
    const [before] = await Promise.all([
      host.waitForConvergence({ eventCount: 1, peerAckCount: 2, timeoutMs: 10_000 }),
      guest.waitForConvergence({ eventCount: 1, peerAckCount: 2, timeoutMs: 10_000 })
    ])
    const hostWriter = (await host.snapshot()).writerId
    await Promise.all([host.close(), guest.close()])
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiresAt - Date.now() + 25)))
    const restartedHost = await MatchRoom.create(createOptions)
    rooms.push(restartedHost)
    const restartedGuest = await MatchRoom.join({ invite, signingIdentity: setup.referee, storage: guestStorage, timeoutMs: 10_000 })
    await expect(MatchRoom.join({
      invite,
      signingIdentity: setup.referee,
      storage: join(setup.root, 'fresh-expired-guest'),
      timeoutMs: 500
    })).rejects.toMatchObject({ code: 'INVITE_EXPIRED' })
    rooms.push(restartedGuest)
    const kickoff = restartedGuest.sign({ eventId: 'kickoff-after-expiry', eventType: 'kickoff', payload: { minute: 0 }, createdAt: '2026-07-12T00:01:00.000Z', lamportTime: 1, previousEventHash: null })
    await restartedGuest.append(kickoff)
    const [afterHost, after] = await Promise.all([
      restartedHost.waitForConvergence({ eventCount: 2, peerAckCount: 2, timeoutMs: 15_000 }),
      restartedGuest.waitForConvergence({ eventCount: 2, peerAckCount: 2, timeoutMs: 15_000 })
    ])
    expect((await restartedHost.snapshot()).writerId).toBe(hostWriter)
    expect(after.events).toEqual(afterHost.events)
    expect(after.reportHash).toBe(afterHost.reportHash)
    expect(after.convergenceHash).toBe(afterHost.convergenceHash)
    expect(after.peerAckCount).toBeGreaterThanOrEqual(2)
    expect(after.events.map(({ eventId }) => eventId)).toContain('kickoff-after-expiry')
    expect(after.convergenceHash).not.toBe(before.convergenceHash)
  }, 30_000)

  it.each(['afterMetadata', 'afterInitialize', 'beforeReconnect'] as const)('releases Corestore resources when create fails at %s', async (failurePoint) => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const storage = join(setup.root, 'host')
    await expect(MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture: setup.fixture,
      role: 'organizer',
      signingIdentity: setup.organizer,
      storage,
      testHooks: { [failurePoint]: () => { throw new Error('INJECTED_CREATE_FAILURE') } }
    })).rejects.toThrow('INJECTED_CREATE_FAILURE')
    const reopened = await MatchRoom.create({ bootstrap: testnet.bootstrap, fixture: setup.fixture, role: 'organizer', signingIdentity: setup.organizer, storage })
    rooms.push(reopened)
    expect((await reopened.snapshot()).fixtureId).toBe(setup.fixture.fixtureId)
  }, 15_000)
})
