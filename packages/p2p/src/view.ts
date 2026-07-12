import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import {
  FixtureSchema,
  MatchEventSchema,
  MatchRoleSchema,
  buildMatchReport,
  canonicalBytes,
  canonicalizeEvents,
  computeReportHash,
  emptyFixtureState,
  normalizeSignerIdentity,
  reduceFixture,
  type Fixture,
  type MatchEvent,
  type MatchRole
} from '@matchseal/domain'
import Hyperbee from 'hyperbee'
import { z } from 'zod'
import { verifyEventSignature } from './crypto.js'

export interface SerializedFixture extends Omit<Fixture, 'refereeFeeUnits'> {
  readonly refereeFeeUnits: string
}

export interface InitCommand {
  readonly kind: 'init'
  readonly fixture: SerializedFixture
  readonly hostWriterKey: string
}

export interface AdmissionCommand {
  readonly kind: 'admission'
  readonly nonce: string
  readonly role: MatchRole
  readonly signingPublicKey: string
  readonly writerKey: string
}

export interface EventCommand { readonly kind: 'event'; readonly event: unknown }

export type RoomCommand = InitCommand | AdmissionCommand | EventCommand

export interface AdmittedWriter {
  readonly role: MatchRole
  readonly signingPublicKey: string
  readonly writerKey: string
}

export type MatchView = Hyperbee<unknown>

export interface QuarantineRecord {
  readonly event: unknown
  readonly reason: string
  readonly sourceWriterKey: string
}

export interface MaterializedState {
  readonly events: readonly MatchEvent[]
  readonly quarantine: readonly QuarantineRecord[]
  readonly quarantineReasons: Readonly<Record<string, number>>
  readonly report: ReturnType<typeof buildMatchReport> | null
  readonly reportHash: string | null
}

const WriterKeySchema = z.string().regex(/^[0-9a-f]{64}$/)

function rolePublicKey(fixture: Fixture, role: MatchRole): string {
  switch (role) {
    case 'organizer': return fixture.organizerPublicKey
    case 'referee': return fixture.refereePublicKey
    case 'homeCaptain': return fixture.homeCaptainPublicKey
    case 'awayCaptain': return fixture.awayCaptainPublicKey
  }
}

export function serializeFixture(fixture: Fixture): SerializedFixture {
  const parsed = FixtureSchema.parse(fixture)
  return { ...parsed, refereeFeeUnits: parsed.refereeFeeUnits.toString(10) }
}

export function deserializeFixture(fixture: SerializedFixture): Fixture {
  return FixtureSchema.parse({ ...fixture, refereeFeeUnits: BigInt(fixture.refereeFeeUnits) })
}

export function openMatchView(store: { get(name: string): unknown }): MatchView {
  return new Hyperbee(store.get('matchseal-view'), { keyEncoding: 'utf-8', valueEncoding: 'json' })
}

async function initRecord(view: MatchView): Promise<InitCommand | null> {
  const entry = await view.get('meta/init')
  return entry === null ? null : entry.value as InitCommand
}

function sourceKey(node: { readonly from: { readonly key: Buffer } }): string {
  return node.from.key.toString('hex')
}

export async function applyRoomCommands(
  nodes: readonly { readonly value: RoomCommand; readonly from: { readonly key: Buffer } }[],
  view: MatchView,
  host: {
    addWriter(key: Buffer, options?: { indexer?: boolean }): Promise<void>
    ackWriter(key: Buffer): Promise<void>
  }
): Promise<void> {
  await view.ready()
  for (const node of nodes) {
    const command = node.value
    if (command === null || typeof command !== 'object' || !('kind' in command)) continue
    if (command.kind === 'init') {
      if (await initRecord(view) !== null) continue
      if (!WriterKeySchema.safeParse(command.hostWriterKey).success || sourceKey(node) !== command.hostWriterKey) continue
      const fixture = deserializeFixture(command.fixture)
      await view.put('meta/init', command)
      await view.put('admission/organizer', {
        role: 'organizer',
        signingPublicKey: fixture.organizerPublicKey,
        writerKey: command.hostWriterKey
      } satisfies AdmittedWriter)
      continue
    }

    const init = await initRecord(view)
    if (init === null) continue
    const fixture = deserializeFixture(init.fixture)
    if (command.kind === 'admission') {
      if (sourceKey(node) !== init.hostWriterKey) continue
      if (!MatchRoleSchema.safeParse(command.role).success || command.role === 'organizer') continue
      if (await view.get(`nonce/${command.nonce}`) !== null ||
        await view.get(`admission/${command.role}`) !== null) continue
      if (!WriterKeySchema.safeParse(command.writerKey).success ||
        normalizeSignerIdentity(command.signingPublicKey) !== normalizeSignerIdentity(rolePublicKey(fixture, command.role))) continue
      const admission: AdmittedWriter = {
        role: command.role,
        signingPublicKey: command.signingPublicKey,
        writerKey: command.writerKey
      }
      await view.put(`admission/${command.role}`, admission)
      await view.put(`nonce/${command.nonce}`, { writerKey: command.writerKey })
      await host.addWriter(Buffer.from(command.writerKey, 'hex'), { indexer: false })
      continue
    }

    if (command.kind === 'event') {
      let rawHash: string
      try {
        rawHash = createHash('sha256').update(canonicalBytes({ event: command.event, source: sourceKey(node) })).digest('hex')
      } catch {
        rawHash = createHash('sha256').update(JSON.stringify(command.event)).update(sourceKey(node)).digest('hex')
      }
      await view.put(`raw/${rawHash}`, { event: command.event, sourceWriterKey: sourceKey(node) })
    }
  }
  await rebuildMaterializedState(view)
}

function hashEvent(event: MatchEvent): string {
  return `0x${createHash('sha256').update(canonicalBytes(event)).digest('hex')}`
}

function errorReason(error: unknown): string {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)) return error.message
  return 'DOMAIN_INVALID'
}

async function rebuildMaterializedState(view: MatchView): Promise<void> {
  const init = await initRecord(view)
  if (init === null) return
  const fixture = deserializeFixture(init.fixture)
  const admissions = new Map<string, AdmittedWriter>()
  for await (const entry of view.createReadStream({ gte: 'admission/', lt: 'admission0' })) {
    const admission = entry.value as AdmittedWriter
    admissions.set(admission.writerKey, admission)
  }
  const quarantine: QuarantineRecord[] = []
  const candidates: { event: MatchEvent; sourceWriterKey: string }[] = []
  for await (const entry of view.createReadStream({ gte: 'raw/', lt: 'raw0' })) {
    const raw = entry.value as { event: unknown; sourceWriterKey: string }
    const parsed = MatchEventSchema.safeParse(raw.event)
    if (!parsed.success) {
      quarantine.push({ ...raw, reason: 'SCHEMA_INVALID' })
      continue
    }
    const event = parsed.data
    const admission = admissions.get(raw.sourceWriterKey)
    if (admission === undefined) {
      quarantine.push({ ...raw, reason: 'UNAUTHORIZED_WRITER' })
      continue
    }
    if (event.writerRole !== admission.role) {
      quarantine.push({ ...raw, reason: 'SIGNER_ROLE_MISMATCH' })
      continue
    }
    if (event.fixtureId !== fixture.fixtureId) {
      quarantine.push({ ...raw, reason: 'FIXTURE_MISMATCH' })
      continue
    }
    if (normalizeSignerIdentity(event.writerPublicKey) !== normalizeSignerIdentity(admission.signingPublicKey)) {
      quarantine.push({ ...raw, reason: 'WRITER_KEY_MISMATCH' })
      continue
    }
    if (!verifyEventSignature(event)) {
      quarantine.push({ ...raw, reason: 'SIGNATURE_INVALID' })
      continue
    }
    candidates.push({ event, sourceWriterKey: raw.sourceWriterKey })
  }

  const byEventId = new Map<string, typeof candidates>()
  for (const candidate of candidates) {
    const group = byEventId.get(candidate.event.eventId) ?? []
    group.push(candidate)
    byEventId.set(candidate.event.eventId, group)
  }
  const unique: typeof candidates = []
  for (const group of byEventId.values()) {
    const contents = new Set(group.map(({ event }) => Buffer.from(canonicalBytes(event)).toString('hex')))
    if (contents.size > 1) {
      for (const candidate of group) quarantine.push({ ...candidate, reason: 'DUPLICATE_EVENT_ID_CONFLICT' })
    } else {
      const candidate = group[0]
      if (candidate !== undefined) unique.push(candidate)
    }
  }

  const ordered = canonicalizeEvents(unique.map(({ event }) => event))
  const sourceByHash = new Map(unique.map(({ event, sourceWriterKey }) => [hashEvent(event), sourceWriterKey]))
  const previousByWriter = new Map<string, string>()
  const chained: MatchEvent[] = []
  for (const event of ordered) {
    const sourceWriterKey = sourceByHash.get(hashEvent(event)) ?? ''
    const expected = previousByWriter.get(sourceWriterKey) ?? null
    if (event.previousEventHash !== expected) {
      quarantine.push({ event, sourceWriterKey, reason: 'PREVIOUS_HASH_MISMATCH' })
      continue
    }
    previousByWriter.set(sourceWriterKey, hashEvent(event))
    chained.push(event)
  }

  let fixtureState = emptyFixtureState(fixture)
  const accepted: MatchEvent[] = []
  for (const event of chained) {
    try {
      fixtureState = reduceFixture([event], fixtureState)
      accepted.push(event)
    } catch (error) {
      quarantine.push({ event, sourceWriterKey: sourceByHash.get(hashEvent(event)) ?? '', reason: errorReason(error) })
    }
  }
  quarantine.sort((left, right) => left.reason.localeCompare(right.reason) ||
    JSON.stringify(left.event).localeCompare(JSON.stringify(right.event)) ||
    left.sourceWriterKey.localeCompare(right.sourceWriterKey))
  const quarantineReasons: Record<string, number> = {}
  for (const record of quarantine) quarantineReasons[record.reason] = (quarantineReasons[record.reason] ?? 0) + 1
  const report = fixtureState.fullTimeEventId === null ? null : buildMatchReport(fixture, fixtureState.effectiveEvents)
  const materialized: MaterializedState = {
    events: accepted,
    quarantine,
    quarantineReasons,
    report,
    reportHash: report === null ? null : computeReportHash(report)
  }
  await view.put('meta/materialized', materialized)
}
