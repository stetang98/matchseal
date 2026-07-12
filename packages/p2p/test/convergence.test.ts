import { Buffer } from 'node:buffer'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import Hyperswarm from 'hyperswarm'
import { computeFixtureConfigurationHash, type Fixture, type MatchEvent } from '@matchseal/domain'
import {
  MatchRoom,
  createLocalP2PTestnet,
  createSigningIdentity,
  signEvent,
  type LocalP2PTestnet,
  type SigningIdentity
} from '../src/index.js'

interface Harness {
  readonly root: string
  readonly fixture: Fixture
  readonly organizer: SigningIdentity
  readonly referee: SigningIdentity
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
