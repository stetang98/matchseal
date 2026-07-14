import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import {
  FixtureSchema,
  MatchEventSchema,
  MatchReportSchema,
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
import { compareCanonicalText, digestUnknown, isBoundedJson } from './safe.js'

export interface SerializedFixture extends Omit<Fixture, 'refereeFeeUnits'> {
  readonly refereeFeeUnits: string
}

const WriterKeySchema = z.string().regex(/^[0-9a-f]{64}$/)
const HashSchema = z.string().regex(/^[0-9a-f]{64}$/)
const AckNonceSchema = z.string().regex(/^[0-9a-f]{32}$/)
const SafeTextSchema = z.string().min(1).max(512)
const SigningPublicKeySchema = z.string().regex(/^0x[0-9a-fA-F]{88}$/)
const SerializedFixtureSchema = z.object({
  fixtureId: SafeTextSchema,
  homeTeamName: SafeTextSchema,
  awayTeamName: SafeTextSchema,
  organizerPublicKey: SafeTextSchema,
  refereePublicKey: SafeTextSchema,
  homeCaptainPublicKey: SafeTextSchema,
  awayCaptainPublicKey: SafeTextSchema,
  refereeFeeUnits: z.string().regex(/^(0|[1-9]\d*)$/).max(80)
}).strict()

export const InitCommandSchema = z.object({
  kind: z.literal('init'),
  fixture: SerializedFixtureSchema,
  hostWriterKey: WriterKeySchema
}).strict()
export const AdmissionCommandSchema = z.object({
  kind: z.literal('admission'),
  nonce: z.string().min(1).max(128).regex(/^[\x21-\x7e]+$/),
  role: MatchRoleSchema,
  signingPublicKey: SigningPublicKeySchema,
  writerKey: WriterKeySchema
}).strict()
export const EventCommandSchema = z.object({ kind: z.literal('event'), event: MatchEventSchema }).strict()
export const AckCommandSchema = z.object({
  kind: z.literal('ack'),
  convergenceHash: HashSchema,
  nonce: AckNonceSchema
}).strict()
export const QuarantineCommandSchema = z.object({
  kind: z.literal('quarantine'),
  inputHash: HashSchema,
  reason: z.enum(['SCHEMA_INVALID', 'LOCAL_INPUT_INVALID'])
}).strict()
export const RoomCommandSchema = z.union([
  InitCommandSchema,
  AdmissionCommandSchema,
  EventCommandSchema,
  AckCommandSchema,
  QuarantineCommandSchema
])

export type InitCommand = z.infer<typeof InitCommandSchema>
export type AdmissionCommand = z.infer<typeof AdmissionCommandSchema>
export type EventCommand = z.infer<typeof EventCommandSchema>
export type AckCommand = z.infer<typeof AckCommandSchema>
export type QuarantineCommand = z.infer<typeof QuarantineCommandSchema>
export type RoomCommand = z.infer<typeof RoomCommandSchema>

export function parseRoomCommand(value: unknown): RoomCommand | null {
  if (!isBoundedJson(value)) return null
  try {
    const parsed = RoomCommandSchema.safeParse(value)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export interface AdmittedWriter {
  readonly role: MatchRole
  readonly signingPublicKey: string
  readonly writerKey: string
}

export const PeerAcknowledgmentSchema = z.object({
  convergenceHash: HashSchema,
  writerKey: WriterKeySchema,
  nonce: AckNonceSchema
}).strict()

export type PeerAcknowledgment = z.infer<typeof PeerAcknowledgmentSchema>

export type MatchView = Hyperbee<unknown>

export interface QuarantineRecord {
  readonly eventId?: string | undefined
  readonly inputHash: string
  readonly reason: string
  readonly sourceWriterKey: string
}

export interface WriterChainHead {
  readonly writerKey: string
  readonly headEventHash: string
  readonly maxLamportTime: number
}

export interface MaterializedState {
  readonly version: 2
  readonly events: readonly MatchEvent[]
  readonly quarantine: readonly QuarantineRecord[]
  readonly quarantineReasons: Readonly<Record<string, number>>
  readonly report: ReturnType<typeof buildMatchReport> | null
  readonly reportHash: string | null
  readonly writerChainHeads: readonly WriterChainHead[]
  readonly maxLamportTime: number
}

const MatchEventIdSchema = MatchEventSchema.options[0].shape.eventId

const QuarantineRecordSchema = z.object({
  eventId: MatchEventIdSchema.optional(),
  inputHash: HashSchema,
  reason: z.string().min(1).max(128),
  sourceWriterKey: WriterKeySchema
}).strict()

const WriterChainHeadSchema = z.object({
  writerKey: WriterKeySchema,
  headEventHash: z.string().regex(/^0x[0-9a-f]{64}$/),
  maxLamportTime: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER)
}).strict()

const MaterializedStateSharedSchema = z.object({
  events: z.array(MatchEventSchema),
  quarantine: z.array(QuarantineRecordSchema),
  quarantineReasons: z.record(z.string().min(1).max(128), z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)),
  report: MatchReportSchema.nullable(),
  reportHash: z.string().regex(/^0x[0-9a-f]{64}$/).nullable()
})

const LegacyMaterializedStateSchema = MaterializedStateSharedSchema.strict()

const MaterializedStateSchema = MaterializedStateSharedSchema.extend({
  version: z.literal(2),
  writerChainHeads: z.array(WriterChainHeadSchema),
  maxLamportTime: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER)
}).strict()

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
  if (entry === null) return null
  const parsed = InitCommandSchema.safeParse(entry.value)
  return parsed.success ? parsed.data : null
}

function sourceKey(node: { readonly from: { readonly key: Buffer } }): string {
  return node.from.key.toString('hex')
}

function quarantineKey(record: QuarantineRecord): string {
  return `quarantine/${record.inputHash}/${record.sourceWriterKey}/${record.reason}`
}

async function putQuarantine(view: MatchView, record: QuarantineRecord): Promise<void> {
  await view.put(quarantineKey(record), record)
}

async function admittedWriter(view: MatchView, writerKey: string): Promise<AdmittedWriter | null> {
  for (const role of ['organizer', 'referee', 'homeCaptain', 'awayCaptain'] as const) {
    const entry = await view.get(`admission/${role}`)
    if (entry !== null && (entry.value as AdmittedWriter).writerKey === writerKey) return entry.value as AdmittedWriter
  }
  return null
}

export async function applyRoomCommands(
  nodes: readonly { readonly value: unknown; readonly from: { readonly key: Buffer } }[],
  view: MatchView,
  host: { addWriter(key: Buffer, options?: { indexer?: boolean }): Promise<void> }
): Promise<void> {
  await view.ready()
  for (const node of nodes) {
    const writerKey = sourceKey(node)
    const command = parseRoomCommand(node.value)
    if (command === null) {
      const record: QuarantineRecord = {
        inputHash: digestUnknown(node.value),
        reason: 'COMMAND_INVALID',
        sourceWriterKey: writerKey
      }
      await putQuarantine(view, record)
      continue
    }

    if (command.kind === 'init') {
      if (await initRecord(view) !== null || writerKey !== command.hostWriterKey) continue
      try {
        const fixture = deserializeFixture(command.fixture)
        emptyFixtureState(fixture)
        await view.put('meta/init', command)
        await view.put('admission/organizer', {
          role: 'organizer', signingPublicKey: fixture.organizerPublicKey, writerKey: command.hostWriterKey
        } satisfies AdmittedWriter)
      } catch {
        await putQuarantine(view, { inputHash: digestUnknown(command), reason: 'INIT_INVALID', sourceWriterKey: writerKey })
      }
      continue
    }

    const init = await initRecord(view)
    if (init === null) {
      await putQuarantine(view, { inputHash: digestUnknown(command), reason: 'ROOM_UNINITIALIZED', sourceWriterKey: writerKey })
      continue
    }
    const fixture = deserializeFixture(init.fixture)

    if (command.kind === 'admission') {
      if (writerKey !== init.hostWriterKey || command.role === 'organizer') continue
      if (await view.get(`nonce/${command.nonce}`) !== null || await view.get(`admission/${command.role}`) !== null) continue
      if (normalizeSignerIdentity(command.signingPublicKey) !== normalizeSignerIdentity(rolePublicKey(fixture, command.role))) continue
      const admission: AdmittedWriter = {
        role: command.role, signingPublicKey: command.signingPublicKey, writerKey: command.writerKey
      }
      await view.put(`admission/${command.role}`, admission)
      await view.put(`nonce/${command.nonce}`, { writerKey: command.writerKey })
      await host.addWriter(Buffer.from(command.writerKey, 'hex'), { indexer: false })
      continue
    }

    if (command.kind === 'event') {
      const inputHash = digestUnknown(command.event)
      await view.put(`event/${inputHash}/${writerKey}`, { event: command.event, inputHash, sourceWriterKey: writerKey })
      continue
    }

    if (command.kind === 'quarantine') {
      await putQuarantine(view, {
        inputHash: command.inputHash,
        reason: command.reason,
        sourceWriterKey: writerKey
      })
      continue
    }

    if (await admittedWriter(view, writerKey) !== null) {
      await view.put(`ack/${command.convergenceHash}/${writerKey}`, {
        convergenceHash: command.convergenceHash,
        writerKey,
        nonce: command.nonce
      } satisfies PeerAcknowledgment)
    }
  }
  await rebuildMaterializedState(view)
}

function hashEvent(event: MatchEvent): string {
  return `0x${createHash('sha256').update(canonicalBytes(event)).digest('hex')}`
}

function eventInputHash(event: MatchEvent): string {
  return digestUnknown(event)
}

function errorReason(error: unknown): string {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)) return error.message
  return 'DOMAIN_INVALID'
}

function quarantine(event: MatchEvent, sourceWriterKey: string, reason: string): QuarantineRecord {
  return { eventId: event.eventId, inputHash: eventInputHash(event), reason, sourceWriterKey }
}

function compareQuarantine(left: QuarantineRecord, right: QuarantineRecord): number {
  return compareCanonicalText(left.reason, right.reason) ||
    compareCanonicalText(left.inputHash, right.inputHash) ||
    compareCanonicalText(left.sourceWriterKey, right.sourceWriterKey) ||
    compareCanonicalText(left.eventId ?? '', right.eventId ?? '')
}

function compareWriterChainHead(left: WriterChainHead, right: WriterChainHead): number {
  return compareCanonicalText(left.writerKey, right.writerKey)
}

export function emptyMaterializedState(): MaterializedState {
  return {
    version: 2,
    events: [],
    quarantine: [],
    quarantineReasons: {},
    report: null,
    reportHash: null,
    writerChainHeads: [],
    maxLamportTime: -1
  }
}

export async function readMaterializedState(view: MatchView): Promise<MaterializedState | null> {
  const snapshot = view.snapshot()
  try {
    await snapshot.ready()
    const entry = await snapshot.get('meta/materialized')
    if (entry !== null) {
      const current = MaterializedStateSchema.safeParse(entry.value)
      const legacy = LegacyMaterializedStateSchema.safeParse(entry.value)
      if (!current.success && !legacy.success) throw new Error('MATERIALIZED_STATE_INVALID')
    }

    const canonical = await buildMaterializedState(snapshot)
    if (entry !== null && canonical === null) throw new Error('MATERIALIZED_STATE_INVALID')
    return canonical
  } finally {
    await snapshot.close()
  }
}

async function buildMaterializedState(view: MatchView): Promise<MaterializedState | null> {
  const init = await initRecord(view)
  if (init === null) return null
  const fixture = deserializeFixture(init.fixture)
  const admissions = new Map<string, AdmittedWriter>()
  for await (const entry of view.createReadStream({ gte: 'admission/', lt: 'admission0' })) {
    const admission = entry.value as AdmittedWriter
    admissions.set(admission.writerKey, admission)
  }
  const quarantinedByKey = new Map<string, QuarantineRecord>()
  for await (const entry of view.createReadStream({ gte: 'quarantine/', lt: 'quarantine0' })) {
    const record = entry.value as QuarantineRecord
    quarantinedByKey.set(quarantineKey(record), record)
  }
  const candidates: Array<{ event: MatchEvent; sourceWriterKey: string }> = []
  for await (const entry of view.createReadStream({ gte: 'event/', lt: 'event0' })) {
    const raw = entry.value as { event: MatchEvent; sourceWriterKey: string }
    const event = raw.event
    const admission = admissions.get(raw.sourceWriterKey)
    if (admission === undefined) {
      const record = quarantine(event, raw.sourceWriterKey, 'UNAUTHORIZED_WRITER')
      quarantinedByKey.set(quarantineKey(record), record)
      continue
    }
    if (event.writerRole !== admission.role) {
      const record = quarantine(event, raw.sourceWriterKey, 'SIGNER_ROLE_MISMATCH')
      quarantinedByKey.set(quarantineKey(record), record)
      continue
    }
    if (event.fixtureId !== fixture.fixtureId) {
      const record = quarantine(event, raw.sourceWriterKey, 'FIXTURE_MISMATCH')
      quarantinedByKey.set(quarantineKey(record), record)
      continue
    }
    if (normalizeSignerIdentity(event.writerPublicKey) !== normalizeSignerIdentity(admission.signingPublicKey)) {
      const record = quarantine(event, raw.sourceWriterKey, 'WRITER_KEY_MISMATCH')
      quarantinedByKey.set(quarantineKey(record), record)
      continue
    }
    if (!verifyEventSignature(event)) {
      const record = quarantine(event, raw.sourceWriterKey, 'SIGNATURE_INVALID')
      quarantinedByKey.set(quarantineKey(record), record)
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
      for (const candidate of group) {
        const record = quarantine(candidate.event, candidate.sourceWriterKey, 'DUPLICATE_EVENT_ID_CONFLICT')
        quarantinedByKey.set(quarantineKey(record), record)
      }
    } else {
      const candidate = group[0]
      if (candidate !== undefined) unique.push(candidate)
    }
  }

  const ordered = canonicalizeEvents(unique.map(({ event }) => event))
  const sourceByHash = new Map(unique.map(({ event, sourceWriterKey }) => [hashEvent(event), sourceWriterKey]))
  const previousByWriter = new Map<string, string>()
  const maxLamportByWriter = new Map<string, number>()
  const chained: MatchEvent[] = []
  let maxLamportTime = -1
  for (const event of ordered) {
    const eventHash = hashEvent(event)
    const sourceWriterKey = sourceByHash.get(eventHash) ?? ''
    const expected = previousByWriter.get(sourceWriterKey) ?? null
    if (event.previousEventHash !== expected) {
      const record = quarantine(event, sourceWriterKey, 'PREVIOUS_HASH_MISMATCH')
      quarantinedByKey.set(quarantineKey(record), record)
      continue
    }
    previousByWriter.set(sourceWriterKey, eventHash)
    maxLamportByWriter.set(sourceWriterKey, event.lamportTime)
    if (event.lamportTime > maxLamportTime) maxLamportTime = event.lamportTime
    chained.push(event)
  }

  let fixtureState = emptyFixtureState(fixture)
  const accepted: MatchEvent[] = []
  for (const event of chained) {
    try {
      fixtureState = reduceFixture([event], fixtureState)
      accepted.push(event)
    } catch (error) {
      const record = quarantine(event, sourceByHash.get(hashEvent(event)) ?? '', errorReason(error))
      quarantinedByKey.set(quarantineKey(record), record)
    }
  }
  const records = [...quarantinedByKey.values()].sort(compareQuarantine)
  const quarantineReasons: Record<string, number> = {}
  for (const record of records) quarantineReasons[record.reason] = (quarantineReasons[record.reason] ?? 0) + 1
  const report = fixtureState.fullTimeEventId === null ? null : buildMatchReport(fixture, fixtureState.effectiveEvents)
  const writerChainHeads = [...previousByWriter.entries()]
    .map(([writerKey, headEventHash]) => ({
      writerKey,
      headEventHash,
      maxLamportTime: maxLamportByWriter.get(writerKey) ?? -1
    } satisfies WriterChainHead))
    .sort(compareWriterChainHead)
  return {
    version: 2,
    events: accepted,
    quarantine: records,
    quarantineReasons,
    report,
    reportHash: report === null ? null : computeReportHash(report),
    writerChainHeads,
    maxLamportTime
  } satisfies MaterializedState
}

async function rebuildMaterializedState(view: MatchView): Promise<void> {
  const materialized = await buildMaterializedState(view)
  if (materialized === null) return
  await view.put('meta/materialized', materialized)
}
