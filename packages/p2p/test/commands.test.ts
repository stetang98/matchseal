import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Autobase from 'autobase'
import c from 'compact-encoding'
import Corestore from 'corestore'
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalBytes, computeFixtureConfigurationHash, type Fixture, type MatchEvent } from '@matchseal/domain'
import { createSigningIdentity, signEvent } from '../src/crypto.js'
import { parseAdmissionRequest } from '../src/invite.js'
import { RecoveringSerialQueue } from '../src/queue.js'
import { applyRoomCommands, openMatchView, serializeFixture, type MatchView, type MaterializedState } from '../src/view.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.allSettled(roots.splice(0).map(async (root) => rm(root, { force: true, recursive: true })))
})

function eventHash(event: MatchEvent): string {
  return `0x${createHash('sha256').update(canonicalBytes(event)).digest('hex')}`
}

describe('total replicated command handling', () => {
  it('quarantines a schema-valid init with collided referee and captain identities', async () => {
    const root = await mkdtemp(join(tmpdir(), 'matchseal-command-'))
    roots.push(root)
    const organizer = createSigningIdentity()
    const collided = createSigningIdentity()
    const fixture: Fixture = {
      fixtureId: 'fixture-invalid-init', homeTeamName: 'Home', awayTeamName: 'Away',
      organizerPublicKey: organizer.publicKey, refereePublicKey: collided.publicKey,
      homeCaptainPublicKey: collided.publicKey, awayCaptainPublicKey: createSigningIdentity().publicKey,
      refereeFeeUnits: 1n
    }
    const store = new Corestore(root)
    const base = new Autobase<unknown, MatchView>(store, null, {
      valueEncoding: c.json, open: openMatchView, apply: applyRoomCommands
    })
    try {
      await base.ready()
      await base.append({ kind: 'init', fixture: serializeFixture(fixture), hostWriterKey: base.local.key.toString('hex') })
      await base.update()
      await base.view.core.update()

      expect(await base.view.get('meta/init')).toBeNull()
      const materialized = await base.view.get('meta/materialized')
      expect(materialized).toBeNull()
      const records = []
      for await (const entry of base.view.createReadStream({ gte: 'quarantine/', lt: 'quarantine0' })) records.push(entry.value)
      expect(records).toEqual([expect.objectContaining({ reason: 'INIT_INVALID', sourceWriterKey: base.local.key.toString('hex') })])
      expect(JSON.stringify(records)).not.toContain(collided.publicKey)
    } finally {
      await Promise.allSettled([base.close()])
      await Promise.allSettled([store.close()])
    }
  })

  it('continues applying a valid init and event after quarantining an invalid init', async () => {
    const root = await mkdtemp(join(tmpdir(), 'matchseal-command-'))
    roots.push(root)
    const organizer = createSigningIdentity()
    const captain = createSigningIdentity()
    const validFixture: Fixture = {
      fixtureId: 'fixture-valid-follow-up', homeTeamName: 'Home', awayTeamName: 'Away',
      organizerPublicKey: organizer.publicKey, refereePublicKey: createSigningIdentity().publicKey,
      homeCaptainPublicKey: captain.publicKey, awayCaptainPublicKey: createSigningIdentity().publicKey,
      refereeFeeUnits: 1n
    }
    const invalidFixture = { ...validFixture, refereePublicKey: captain.publicKey }
    const store = new Corestore(root)
    const base = new Autobase<unknown, MatchView>(store, null, {
      valueEncoding: c.json, open: openMatchView, apply: applyRoomCommands
    })
    try {
      await base.ready()
      const writerKey = base.local.key.toString('hex')
      await base.append({ kind: 'init', fixture: serializeFixture(invalidFixture), hostWriterKey: writerKey })
      await base.append({ kind: 'init', fixture: serializeFixture(validFixture), hostWriterKey: writerKey })
      const event = signEvent({
        eventId: 'valid-after-invalid-init', fixtureId: validFixture.fixtureId, writerPublicKey: organizer.publicKey,
        writerRole: 'organizer', lamportTime: 0, previousEventHash: null,
        createdAt: '2026-07-12T00:00:00.000Z', eventType: 'fixtureCreated',
        payload: { configurationHash: computeFixtureConfigurationHash(validFixture) }
      }, organizer)
      await base.append({ kind: 'event', event })
      await base.update()
      await base.view.core.update()

      const materialized = (await base.view.get('meta/materialized'))?.value as MaterializedState
      expect(materialized.events).toEqual([event])
      expect(materialized.quarantine).toEqual([expect.objectContaining({ reason: 'INIT_INVALID' })])
      expect((await base.view.get('meta/init'))?.value).toMatchObject({ fixture: serializeFixture(validFixture) })
    } finally {
      await Promise.allSettled([base.close()])
      await Promise.allSettled([store.close()])
    }
  })

  it('quarantines every malformed JSON command and applies a valid follow-up without wedging', async () => {
    const root = await mkdtemp(join(tmpdir(), 'matchseal-command-'))
    roots.push(root)
    const organizer = createSigningIdentity()
    const fixture: Fixture = {
      fixtureId: 'fixture-command', homeTeamName: 'Home', awayTeamName: 'Away',
      organizerPublicKey: organizer.publicKey, refereePublicKey: createSigningIdentity().publicKey,
      homeCaptainPublicKey: createSigningIdentity().publicKey, awayCaptainPublicKey: createSigningIdentity().publicKey,
      refereeFeeUnits: 1n
    }
    const store = new Corestore(root)
    const base = new Autobase<unknown, MatchView>(store, null, {
      valueEncoding: c.json, open: openMatchView, apply: applyRoomCommands
    })
    try {
      await base.ready()
      await base.append({ kind: 'init', fixture: serializeFixture(fixture), hostWriterKey: base.local.key.toString('hex') })
      for (const command of [[], 3, 'bad', { kind: 'unknown', nested: { value: '雪' } }, { kind: 'event' }]) {
        if (Array.isArray(command)) await base.append([command])
        else await base.append(command)
      }
      const event = signEvent({
        eventId: 'valid-follow-up', fixtureId: fixture.fixtureId, writerPublicKey: organizer.publicKey,
        writerRole: 'organizer', lamportTime: 0, previousEventHash: null,
        createdAt: '2026-07-12T00:00:00.000Z', eventType: 'fixtureCreated',
        payload: { configurationHash: computeFixtureConfigurationHash(fixture) }
      }, organizer)
      await base.append({ kind: 'event', event })
      await base.update()
      await base.view.core.update()
      const entry = await base.view.get('meta/materialized')
      const materialized = entry?.value as MaterializedState
      expect(materialized.events).toEqual([event])
      expect(materialized.quarantine).toHaveLength(5)
      expect(materialized.quarantine.every((record) => record.sourceWriterKey === base.local.key.toString('hex'))).toBe(true)
      expect(JSON.stringify(materialized.quarantine)).not.toContain('雪')
    } finally {
      await Promise.allSettled([base.close()])
      await Promise.allSettled([store.close()])
    }
  })

  it('persists canonical writer heads and max Lamport from chain validation even when domain rules reject an event', async () => {
    const root = await mkdtemp(join(tmpdir(), 'matchseal-command-'))
    roots.push(root)
    const organizer = createSigningIdentity()
    const fixture: Fixture = {
      fixtureId: 'fixture-chain-state', homeTeamName: 'Home', awayTeamName: 'Away',
      organizerPublicKey: organizer.publicKey, refereePublicKey: createSigningIdentity().publicKey,
      homeCaptainPublicKey: createSigningIdentity().publicKey, awayCaptainPublicKey: createSigningIdentity().publicKey,
      refereeFeeUnits: 1n
    }
    const store = new Corestore(root)
    const base = new Autobase<unknown, MatchView>(store, null, {
      valueEncoding: c.json, open: openMatchView, apply: applyRoomCommands
    })
    try {
      await base.ready()
      const writerKey = base.local.key.toString('hex')
      await base.append({ kind: 'init', fixture: serializeFixture(fixture), hostWriterKey: writerKey })
      const rejected = signEvent({
        eventId: 'funded-before-create', fixtureId: fixture.fixtureId, writerPublicKey: organizer.publicKey,
        writerRole: 'organizer', lamportTime: 0, previousEventHash: null,
        createdAt: '2026-07-12T00:00:00.000Z', eventType: 'fixtureFunded',
        payload: { transactionHash: '0x0000000000000000000000000000000000000000000000000000000000000000' }
      }, organizer)
      const created = signEvent({
        eventId: 'created-after-rejection', fixtureId: fixture.fixtureId, writerPublicKey: organizer.publicKey,
        writerRole: 'organizer', lamportTime: 1, previousEventHash: eventHash(rejected),
        createdAt: '2026-07-12T00:01:00.000Z', eventType: 'fixtureCreated',
        payload: { configurationHash: computeFixtureConfigurationHash(fixture) }
      }, organizer)
      await base.append({ kind: 'event', event: rejected })
      await base.append({ kind: 'event', event: created })
      await base.update()
      await base.view.core.update()

      const materialized = (await base.view.get('meta/materialized'))?.value as MaterializedState
      expect(materialized.events).toEqual([created])
      expect(materialized.quarantine).toEqual([
        expect.objectContaining({ eventId: 'funded-before-create', reason: 'FIXTURE_NOT_CREATED', sourceWriterKey: writerKey })
      ])
      expect(materialized.maxLamportTime).toBe(1)
      expect(materialized.writerChainHeads).toEqual([
        { writerKey, headEventHash: eventHash(created), maxLamportTime: 1 }
      ])
    } finally {
      await Promise.allSettled([base.close()])
      await Promise.allSettled([store.close()])
    }
  })

  it('recovers the admission queue before processing the next valid envelope', async () => {
    const queue = new RecoveringSerialQueue()
    const handled: string[] = []
    await expect(queue.enqueue(() => { throw new Error('MALFORMED_ADMISSION') })).rejects.toThrow('MALFORMED_ADMISSION')
    await queue.enqueue(() => {
      expect(parseAdmissionRequest(null)).toBeNull()
      handled.push('valid-follow-up')
    })
    expect(handled).toEqual(['valid-follow-up'])
  })
})
