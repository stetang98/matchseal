import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Autobase from 'autobase'
import c from 'compact-encoding'
import Corestore from 'corestore'
import { afterEach, describe, expect, it } from 'vitest'
import { computeFixtureConfigurationHash, type Fixture } from '@matchseal/domain'
import { createSigningIdentity, signEvent } from '../src/crypto.js'
import { parseAdmissionRequest } from '../src/invite.js'
import { RecoveringSerialQueue } from '../src/queue.js'
import { applyRoomCommands, openMatchView, serializeFixture, type MatchView, type MaterializedState } from '../src/view.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.allSettled(roots.splice(0).map(async (root) => rm(root, { force: true, recursive: true })))
})

describe('total replicated command handling', () => {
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
