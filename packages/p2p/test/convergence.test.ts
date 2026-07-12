import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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

    const snapshot = await host.waitForConvergence({ eventCount: 1, quarantineCount: 5, timeoutMs: 5_000 })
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
    const initial = await host.waitForConvergence({ eventCount: 1, timeoutMs: 5_000 })
    await guest.waitForConvergence({ convergenceHash: initial.convergenceHash, timeoutMs: 5_000 })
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

    const first = await host.waitForConvergence({ eventCount: 3, timeoutMs: 15_000 })
    const second = await guest.waitForConvergence({ convergenceHash: first.convergenceHash, timeoutMs: 15_000 })
    expect(first.peerId).toBe(hostPeerId)
    expect(second.events).toEqual(first.events)
    expect(second.events.map((event: MatchEvent) => event.eventId).toSorted()).toEqual(['created', 'funded', 'kickoff'])
    expect(second.convergenceHash).toBe(first.convergenceHash)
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
    expect((await host.waitForConvergence({ eventCount: 1, timeoutMs: 3_000 })).quarantineCount).toBe(0)
    const conflict = host.sign({ eventId: 'same-id', eventType: 'fixtureCreated', payload: { configurationHash: 'altered' }, createdAt: '2026-07-12T00:00:00.000Z', lamportTime: 0, previousEventHash: null })
    await host.append(conflict)
    const snapshot = await host.waitForConvergence({ eventCount: 0, quarantineCount: 2, timeoutMs: 3_000 })
    expect(snapshot.quarantineReasons).toEqual({ DUPLICATE_EVENT_ID_CONFLICT: 2 })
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
    const expected = await host.waitForConvergence({ eventCount: 4, timeoutMs: 15_000 })
    const [refereeSnapshot, captainSnapshot] = await Promise.all([
      referee.waitForConvergence({ convergenceHash: expected.convergenceHash, timeoutMs: 15_000 }),
      captain.waitForConvergence({ convergenceHash: expected.convergenceHash, timeoutMs: 15_000 })
    ])
    expect(refereeSnapshot.events).toEqual(captainSnapshot.events)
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

  it('restarts from the same Corestore paths and preserves converged state', async () => {
    const setup = await harness()
    const testnet = await createLocalP2PTestnet()
    testnets.push(testnet)
    const hostStorage = join(setup.root, 'host')
    const guestStorage = join(setup.root, 'guest')
    const createOptions = { bootstrap: testnet.bootstrap, fixture: setup.fixture, role: 'organizer' as const, signingIdentity: setup.organizer, storage: hostStorage }
    const host = await MatchRoom.create(createOptions)
    rooms.push(host)
    const invite = await host.invite({ role: 'referee', expiresAt: Date.now() + 60_000 })
    const guest = await MatchRoom.join({ invite, signingIdentity: setup.referee, storage: guestStorage, timeoutMs: 10_000 })
    rooms.push(guest)
    const created = host.sign({ eventId: 'created', eventType: 'fixtureCreated', payload: { configurationHash: computeFixtureConfigurationHash(setup.fixture) }, createdAt: '2026-07-12T00:00:00.000Z', lamportTime: 0, previousEventHash: null })
    await host.append(created)
    const before = await guest.waitForConvergence({ eventCount: 1, timeoutMs: 10_000 })
    const hostWriter = (await host.snapshot()).writerId
    await Promise.all([host.close(), guest.close()])
    const restartedHost = await MatchRoom.create(createOptions)
    rooms.push(restartedHost)
    const restartedGuest = await MatchRoom.join({ invite, signingIdentity: setup.referee, storage: guestStorage, timeoutMs: 10_000 })
    rooms.push(restartedGuest)
    const after = await restartedGuest.waitForConvergence({ convergenceHash: before.convergenceHash, timeoutMs: 10_000 })
    expect((await restartedHost.snapshot()).writerId).toBe(hostWriter)
    expect(after.events).toEqual([created])
  }, 30_000)
})
