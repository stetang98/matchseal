import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { computeFixtureConfigurationHash, type Fixture, type MatchRole } from '@matchseal/domain'
import { exportPublicProof, summarizeProof } from '@matchseal/proof'
import { validateRpcUrl } from '@matchseal/wallet'
import type {
  ActionJournal,
  ActionJournalRecord,
  ActionJournalState,
  ActionNonceReservation,
  WalletDependencies
} from '@matchseal/wallet'
import { getAddress, recoverTypedDataAddress, type Address, type Hex } from 'viem'
import { z } from 'zod'

import { DesktopError } from '../shared/contracts.js'
import { ProtectedStore, type SafeStorageFacade } from './protected-storage.js'
import type { ManagerDependencies } from './service-manager.js'

interface ProtectedStoreFacade {
  read(recordId: string): Promise<string | null>
  write(recordId: string, value: string): Promise<void>
  createIfAbsent?(recordId: string, value: string): Promise<'inserted' | 'exists'>
  replaceIfCurrent?(recordId: string, expectedValue: string, value: string): Promise<'replaced' | 'changed' | 'missing'>
  readLegacyRoleProfile?(role: MatchRole): Promise<string | null>
}

interface IdentityRecord {
  readonly publicKey: string
  readonly signingMaterial: string
}

interface WalletIdentityRecord {
  readonly recoveryWords: string
  readonly walletAddress: Address
}

const IdentitySchema = z.object({
  publicKey: z.string().regex(/^0x[0-9a-fA-F]{88}$/),
  signingMaterial: z.string().min(1).max(1_024)
}).strict()

const RoleSchema = z.enum(['organizer', 'referee', 'homeCaptain', 'awayCaptain'])
const AddressSchema = z.custom<Address>((value) => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value))
const HashSchema = z.custom<Hex>((value) => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value))
const DecimalBigIntSchema = z.string().regex(/^(?:0|[1-9][0-9]{0,77})$/).transform((value) => BigInt(value))
const JournalStateSchema = z.enum(['intent', 'cancelled', 'unknown', 'submitted', 'pending', 'confirmed', 'reverted'])
const VaultActionKindSchema = z.enum([
  'approveFunding',
  'fund',
  'proposeReport',
  'settle',
  'openDispute',
  'resolveDispute',
  'refund',
  'finalizeDisputeTimeout'
])

const StoredProfileSchema = IdentitySchema.extend({
  version: z.literal(2),
  role: RoleSchema,
  recoveryWords: z.string().trim().min(1).max(512),
  walletAddress: AddressSchema
}).strict()

const LegacyStoredProfileSchema = IdentitySchema.extend({
  role: z.enum(['organizer', 'referee', 'homeCaptain', 'awayCaptain']),
  walletAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional()
}).strict()

function recordId(prefix: string, value: string): string {
  return `${prefix}-${createHash('sha256').update(value).digest('base64url')}`
}

function parseStoredProfile(value: string) {
  const decoded = JSON.parse(value) as unknown
  const legacy = LegacyStoredProfileSchema.safeParse(decoded)
  if (legacy.success && !('version' in legacy.data)) {
    throw new DesktopError('PROFILE_UNAVAILABLE', undefined, 'legacy-profile')
  }
  const parsed = StoredProfileSchema.safeParse(decoded)
  if (!parsed.success) throw new DesktopError('PROFILE_UNAVAILABLE', undefined, 'profile-invalid')
  return parsed.data
}

function publicProfile(profile: z.infer<typeof StoredProfileSchema>) {
  return {
    role: profile.role,
    signingPublicKey: profile.publicKey,
    walletAddress: profile.walletAddress
  }
}

export function createProfileRepository(
  protectedStore: ProtectedStoreFacade,
  createIdentity: () => IdentityRecord,
  createWalletIdentity: () => Promise<WalletIdentityRecord>
) {
  const profileRecordId = 'role-profile-v2'
  const assertNoLegacyProfiles = async () => {
    if (protectedStore.readLegacyRoleProfile === undefined) return
    let legacyRecord: string | null = null
    for (const role of ['organizer', 'referee', 'homeCaptain', 'awayCaptain'] as const) {
      const legacy = await protectedStore.readLegacyRoleProfile(role)
      if (legacy !== null) legacyRecord = legacy
    }
    if (legacyRecord !== null) parseStoredProfile(legacyRecord)
  }
  return {
    async createProfile(role: MatchRole) {
      await assertNoLegacyProfiles()
      const existing = await protectedStore.read(profileRecordId)
      if (existing !== null) {
        const parsed = parseStoredProfile(existing)
        if (parsed.role !== role) throw new DesktopError('PROFILE_UNAVAILABLE', undefined, 'role-locked')
        return publicProfile(parsed)
      }
      const identity = IdentitySchema.parse(createIdentity())
      const wallet = await createWalletIdentity()
      const stored = StoredProfileSchema.parse({
        version: 2,
        role,
        publicKey: identity.publicKey,
        signingMaterial: identity.signingMaterial,
        recoveryWords: wallet.recoveryWords,
        walletAddress: wallet.walletAddress
      })
      const encoded = JSON.stringify(stored)
      const admission = protectedStore.createIfAbsent === undefined
        ? (await protectedStore.write(profileRecordId, encoded), 'inserted' as const)
        : await protectedStore.createIfAbsent(profileRecordId, encoded)
      if (admission === 'exists') {
        const current = await protectedStore.read(profileRecordId)
        if (current === null) throw new DesktopError('PROFILE_UNAVAILABLE')
        const parsed = parseStoredProfile(current)
        if (parsed.role !== role) throw new DesktopError('PROFILE_UNAVAILABLE', undefined, 'role-locked')
        return publicProfile(parsed)
      }
      return publicProfile(stored)
    },
    async getProfile(role: MatchRole) {
      await assertNoLegacyProfiles()
      const existing = await protectedStore.read(profileRecordId)
      if (existing === null) return null
      const parsed = parseStoredProfile(existing)
      return parsed.role === role ? publicProfile(parsed) : null
    },
    async loadSigningIdentity(role: MatchRole) {
      await assertNoLegacyProfiles()
      const existing = await protectedStore.read(profileRecordId)
      if (existing === null) return null
      const parsed = parseStoredProfile(existing)
      if (parsed.role !== role) return null
      return { publicKey: parsed.publicKey, signingMaterial: parsed.signingMaterial }
    },
    async loadWalletIdentity(role: MatchRole) {
      await assertNoLegacyProfiles()
      const existing = await protectedStore.read(profileRecordId)
      if (existing === null) return null
      const parsed = parseStoredProfile(existing)
      if (parsed.role !== role) return null
      return { recoveryWords: parsed.recoveryWords, walletAddress: parsed.walletAddress }
    }
  }
}

function serializeJournalRecord(record: ActionJournalRecord): string {
  return JSON.stringify({
    ...record,
    actionKind: record.actionKind,
    contractFixtureId: record.contractFixtureId,
    fixtureConfigHash: record.fixtureConfigHash,
    destination: record.destination,
    transactionValue: record.transactionValue.toString(10),
    preBroadcastPendingNonce: record.preBroadcastPendingNonce.toString(10),
    preBroadcastBlockNumber: record.preBroadcastBlockNumber.toString(10),
    gasLimit: record.gasLimit.toString(10),
    maxFeePerGas: record.maxFeePerGas.toString(10),
    revision: record.revision.toString(10),
    createdAt: record.createdAt.toString(10),
    updatedAt: record.updatedAt.toString(10)
  })
}

const JournalRecordWireSchema = z.object({
  actionId: HashSchema,
  actionKind: VaultActionKindSchema,
  account: AddressSchema,
  chainId: z.number().int().positive().safe(),
  vault: AddressSchema,
  contractFixtureId: HashSchema,
  fixtureConfigHash: HashSchema,
  destination: AddressSchema,
  transactionValue: DecimalBigIntSchema,
  encodedDataHash: HashSchema,
  actionFingerprint: HashSchema,
  attemptGeneration: z.number().int().nonnegative().safe(),
  expectedReportHash: HashSchema.optional(),
  state: JournalStateSchema,
  revision: DecimalBigIntSchema,
  knownHash: HashSchema.optional(),
  preBroadcastPendingNonce: DecimalBigIntSchema,
  preBroadcastBlockNumber: DecimalBigIntSchema,
  gasLimit: DecimalBigIntSchema,
  maxFeePerGas: DecimalBigIntSchema,
  createdAt: DecimalBigIntSchema,
  updatedAt: DecimalBigIntSchema
}).strict()

function parseJournalRecord(value: string): ActionJournalRecord {
  const parsed = JournalRecordWireSchema.parse(JSON.parse(value))
  return {
    actionId: parsed.actionId,
    actionKind: parsed.actionKind,
    account: parsed.account,
    chainId: parsed.chainId,
    vault: parsed.vault,
    contractFixtureId: parsed.contractFixtureId,
    fixtureConfigHash: parsed.fixtureConfigHash,
    destination: parsed.destination,
    transactionValue: parsed.transactionValue,
    encodedDataHash: parsed.encodedDataHash,
    actionFingerprint: parsed.actionFingerprint,
    attemptGeneration: parsed.attemptGeneration,
    ...(parsed.expectedReportHash === undefined ? {} : { expectedReportHash: parsed.expectedReportHash }),
    state: parsed.state,
    revision: parsed.revision,
    ...(parsed.knownHash === undefined ? {} : { knownHash: parsed.knownHash }),
    preBroadcastPendingNonce: parsed.preBroadcastPendingNonce,
    preBroadcastBlockNumber: parsed.preBroadcastBlockNumber,
    gasLimit: parsed.gasLimit,
    maxFeePerGas: parsed.maxFeePerGas,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt
  }
}

function serializeReservation(reservation: ActionNonceReservation): string {
  return JSON.stringify({
    ...reservation,
    nonce: reservation.nonce.toString(10),
    createdAt: reservation.createdAt.toString(10),
    updatedAt: reservation.updatedAt.toString(10)
  })
}

const ReservationWireSchema = z.object({
  account: AddressSchema,
  chainId: z.number().int().positive().safe(),
  vault: AddressSchema,
  nonce: DecimalBigIntSchema,
  actionId: HashSchema,
  actionFingerprint: HashSchema,
  createdAt: DecimalBigIntSchema,
  updatedAt: DecimalBigIntSchema
}).strict()

function parseReservation(value: string): ActionNonceReservation {
  return ReservationWireSchema.parse(JSON.parse(value))
}

function reservationKey(request: { readonly account: Address; readonly chainId: number; readonly nonce: bigint }): string {
  return recordId('reservation', `${request.account.toLowerCase()}:${request.chainId}:${request.nonce.toString(10)}`)
}

function journalStateRank(state: ActionJournalState): number {
  switch (state) {
    case 'intent':
      return 0
    case 'cancelled':
      return 1
    case 'unknown':
      return 2
    case 'submitted':
      return 3
    case 'pending':
      return 4
    case 'confirmed':
    case 'reverted':
      return 5
  }
}

function isTerminalJournalState(state: ActionJournalState): boolean {
  return state === 'cancelled' || state === 'confirmed' || state === 'reverted'
}

const JournalTransitionWireSchema = z.object({
  version: z.literal(1),
  actionId: HashSchema,
  revision: DecimalBigIntSchema,
  state: JournalStateSchema,
  knownHash: HashSchema.optional(),
  updatedAt: DecimalBigIntSchema
}).strict()

type JournalTransition = z.infer<typeof JournalTransitionWireSchema>

function transitionKey(actionId: Hex, revision: bigint): string {
  return recordId('journal-transition', `${actionId.toLowerCase()}:${revision.toString(10)}`)
}

function serializeJournalTransition(transition: JournalTransition): string {
  return JSON.stringify({
    ...transition,
    revision: transition.revision.toString(10),
    updatedAt: transition.updatedAt.toString(10)
  })
}

function mergeJournalTransition(current: ActionJournalRecord, transition: JournalTransition): ActionJournalRecord {
  if (transition.actionId.toLowerCase() !== current.actionId.toLowerCase() ||
    transition.revision !== current.revision + 1n) {
    throw new DesktopError('PROTECTED_STORAGE_FAILED')
  }
  const knownHash = transition.knownHash ?? current.knownHash
  return {
    ...current,
    state: transition.state,
    revision: transition.revision,
    updatedAt: transition.updatedAt > current.updatedAt ? transition.updatedAt : current.updatedAt,
    ...(knownHash === undefined ? {} : { knownHash })
  }
}

function assertJournalTransition(
  current: ActionJournalRecord,
  update: Pick<ActionJournalRecord, 'state' | 'knownHash' | 'updatedAt'>
): void {
  if (journalStateRank(update.state) < journalStateRank(current.state)) {
    throw new DesktopError('PROTECTED_STORAGE_FAILED')
  }
  if (isTerminalJournalState(current.state) &&
    (update.state !== current.state || update.knownHash?.toLowerCase() !== current.knownHash?.toLowerCase())) {
    throw new DesktopError('PROTECTED_STORAGE_FAILED')
  }
  if (current.knownHash !== undefined &&
    update.knownHash !== undefined &&
    update.knownHash.toLowerCase() !== current.knownHash.toLowerCase()) {
    throw new DesktopError('PROTECTED_STORAGE_FAILED')
  }
  if (['submitted', 'pending', 'confirmed', 'reverted'].includes(update.state) && update.knownHash === undefined && current.knownHash === undefined) {
    throw new DesktopError('PROTECTED_STORAGE_FAILED')
  }
}

function isIdempotentJournalTransition(
  current: ActionJournalRecord,
  update: Pick<ActionJournalRecord, 'state' | 'knownHash' | 'updatedAt'>
): boolean {
  const effectiveHash = update.knownHash ?? current.knownHash
  return current.state === update.state && effectiveHash?.toLowerCase() === current.knownHash?.toLowerCase()
}

export function createProtectedActionJournal(protectedStore: ProtectedStoreFacade): ActionJournal {
  const locks = new Map<string, Promise<unknown>>()
  const runLocked = async <T>(key: string, operation: () => Promise<T>): Promise<T> => {
    const prior = locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const queued = prior.finally(() => gate)
    locks.set(key, queued)
    await prior.catch(() => undefined)
    try {
      return await operation()
    } finally {
      release()
      if (locks.get(key) === queued) locks.delete(key)
    }
  }

  const loadRecord = async (actionId: Hex): Promise<ActionJournalRecord | null> => {
    const encoded = await protectedStore.read(recordId('journal', actionId))
    if (encoded === null) return null
    let current = parseJournalRecord(encoded)
    for (let count = 0; count < 64; count += 1) {
      const encodedTransition = await protectedStore.read(transitionKey(actionId, current.revision + 1n))
      if (encodedTransition === null) return current
      const transition = JournalTransitionWireSchema.parse(JSON.parse(encodedTransition))
      current = mergeJournalTransition(current, transition)
    }
    throw new DesktopError('PROTECTED_STORAGE_FAILED')
  }

  return {
    durability: 'durable',
    get: loadRecord,
    getReservation: async (request) => {
      const encoded = await protectedStore.read(reservationKey(request))
      return encoded === null ? null : parseReservation(encoded)
    },
    admit: async (record, reservation) => runLocked(record.actionId, async () => {
      const reservationRecordId = reservationKey(reservation)
      const encodedReservation = serializeReservation(reservation)
      let durableReservation = reservation
      const reservationAdmission = protectedStore.createIfAbsent === undefined
        ? (await protectedStore.write(reservationRecordId, encodedReservation), 'inserted' as const)
        : await protectedStore.createIfAbsent(reservationRecordId, encodedReservation)
      if (reservationAdmission === 'exists') {
        const existingReservation = await protectedStore.read(reservationRecordId)
        if (existingReservation === null) throw new DesktopError('PROTECTED_STORAGE_FAILED')
        const parsedReservation = parseReservation(existingReservation)
        if (parsedReservation.actionId.toLowerCase() !== reservation.actionId.toLowerCase() ||
          parsedReservation.actionFingerprint.toLowerCase() !== reservation.actionFingerprint.toLowerCase()) {
          throw Object.assign(new DesktopError('PROTECTED_STORAGE_FAILED'), { code: 'CONFLICTING_ACTION' })
        }
        durableReservation = parsedReservation
      }
      const key = recordId('journal', record.actionId)
      const existing = await loadRecord(record.actionId)
      if (existing !== null) return { inserted: false, record: existing }
      const recoveredRecord: ActionJournalRecord = {
        ...record,
        preBroadcastPendingNonce: durableReservation.nonce,
        revision: 0n,
        createdAt: durableReservation.createdAt,
        updatedAt: durableReservation.updatedAt
      }
      const encodedRecord = serializeJournalRecord(recoveredRecord)
      const admission = protectedStore.createIfAbsent === undefined
        ? (await protectedStore.write(key, encodedRecord), 'inserted' as const)
        : await protectedStore.createIfAbsent(key, encodedRecord)
      if (admission === 'exists') {
        const existingRecord = await protectedStore.read(key)
        if (existingRecord === null) throw new DesktopError('PROTECTED_STORAGE_FAILED')
        return { inserted: false, record: (await loadRecord(record.actionId)) ?? parseJournalRecord(existingRecord) }
      }
      return { inserted: true, record: recoveredRecord }
    }),
    update: async (actionId, update) => runLocked(actionId, async () => {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const parsed = await loadRecord(actionId)
        if (parsed === null) throw new DesktopError('PROTECTED_STORAGE_FAILED')
        if (isIdempotentJournalTransition(parsed, update)) return
        assertJournalTransition(parsed, update)
        const knownHash = update.knownHash ?? parsed.knownHash
        const transition: JournalTransition = {
          version: 1,
          actionId,
          revision: parsed.revision + 1n,
          state: update.state,
          updatedAt: update.updatedAt,
          ...(knownHash === undefined ? {} : { knownHash })
        }
        if (protectedStore.createIfAbsent === undefined) throw new DesktopError('PROTECTED_STORAGE_FAILED')
        const result = await protectedStore.createIfAbsent(
          transitionKey(actionId, transition.revision),
          serializeJournalTransition(transition)
        )
        if (result === 'inserted') return
      }
      throw new DesktopError('PROTECTED_STORAGE_FAILED')
    })
  }
}

const DecimalSchema = z.string().regex(/^(?:0|[1-9][0-9]{0,77})$/)
const PROFILE_BOOTSTRAP_MAX_FEE = 5_000_000_000_000_000n
const PublicWalletEnvironmentSchema = z.object({
  rpcUrl: z.string().url().max(2_048),
  verificationRpcUrl: z.string().url().max(2_048),
  vaultAddress: AddressSchema,
  assetAddress: AddressSchema,
  expectedRuntimeHash: HashSchema,
  organizer: AddressSchema,
  referee: AddressSchema,
  homeCaptain: AddressSchema,
  awayCaptain: AddressSchema,
  fixtureId: HashSchema,
  disputeDeadline: DecimalSchema,
  resolutionDeadline: DecimalSchema,
  maxFeePerGas: DecimalSchema,
  maxTotalFee: DecimalSchema
}).strict()

export function profileRpcUrl(environment: NodeJS.ProcessEnv): string {
  const value = environment['MATCHSEAL_SEPOLIA_RPC_URL']
  if (typeof value !== 'string' || value.length > 2_048) {
    throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'rpc-configuration-missing')
  }
  try {
    return validateRpcUrl(value).toString()
  } catch {
    throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'rpc-configuration-unsafe')
  }
}

function publicWalletEnvironment(environment: NodeJS.ProcessEnv) {
  const parsed = PublicWalletEnvironmentSchema.safeParse({
    rpcUrl: environment['MATCHSEAL_SEPOLIA_RPC_URL'],
    verificationRpcUrl: environment['MATCHSEAL_SEPOLIA_VERIFICATION_RPC_URL'],
    vaultAddress: environment['MATCHSEAL_VAULT_ADDRESS'],
    assetAddress: environment['MATCHSEAL_ASSET_ADDRESS'],
    expectedRuntimeHash: environment['MATCHSEAL_VAULT_RUNTIME_HASH'],
    organizer: environment['MATCHSEAL_ORGANIZER_ADDRESS'],
    referee: environment['MATCHSEAL_REFEREE_ADDRESS'],
    homeCaptain: environment['MATCHSEAL_HOME_CAPTAIN_ADDRESS'],
    awayCaptain: environment['MATCHSEAL_AWAY_CAPTAIN_ADDRESS'],
    fixtureId: environment['MATCHSEAL_VAULT_FIXTURE_ID'],
    disputeDeadline: environment['MATCHSEAL_DISPUTE_DEADLINE'],
    resolutionDeadline: environment['MATCHSEAL_RESOLUTION_DEADLINE'],
    maxFeePerGas: environment['MATCHSEAL_MAX_FEE_PER_GAS'],
    maxTotalFee: environment['MATCHSEAL_MAX_TOTAL_FEE']
  })
  if (!parsed.success) throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'configuration-missing')
  return parsed.data
}

async function readPublicJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink() || info.size > 3_000_000) throw new Error('unsafe')
    return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    return null
  }
}

export function safeFileUrlPath(url: URL): string {
  return fileURLToPath(url)
}

export async function writePublicFileAtomic(path: string, contents: string): Promise<void> {
  const temporaryPath = join(dirname(path), `.${randomBytes(8).toString('hex')}.tmp`)
  try {
    try {
      if ((await lstat(path)).isSymbolicLink()) throw new DesktopError('PROOF_EXPORT_FAILED')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const handle = await open(temporaryPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
    try {
      await handle.writeFile(contents, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporaryPath, path)
    const directory = await open(dirname(path), constants.O_RDONLY)
    try { await directory.sync() } finally { await directory.close() }
  } catch {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
    throw new DesktopError('PROOF_EXPORT_FAILED')
  }
}

export interface SaveDialogFacade {
  showSaveDialog(options: {
    readonly title: string
    readonly defaultPath: string
    readonly filters: { readonly name: string; readonly extensions: string[] }[]
    readonly properties: Array<'createDirectory' | 'showOverwriteConfirmation'>
  }): Promise<{ readonly canceled: boolean; readonly filePath?: string }>
}

interface ProfileWalletRuntime {
  registerWallet(
    walletName: string,
    walletManager: unknown,
    options: {
      readonly provider: string
      readonly chainId: number
      readonly transferMaxFee: bigint
    }
  ): unknown
  getAccount(walletName: string): Promise<{ getAddress(): Promise<string> }>
  dispose(): void
}

export interface ProfileBootstrapDependencies {
  createSigningIdentity(): IdentityRecord
  createRecoveryWords(wordCount: 12 | 24): string
  createWdkRuntime(recoveryWords: string): ProfileWalletRuntime
  readonly walletManagerEvm: unknown
}

async function defaultProfileBootstrap(): Promise<ProfileBootstrapDependencies> {
  const { createSigningIdentity } = await import('@matchseal/p2p')
  const { default: WDK } = await import('@tetherto/wdk')
  const { default: WalletManagerEvm } = await import('@tetherto/wdk-wallet-evm')
  return {
    createSigningIdentity,
    createRecoveryWords: (wordCount) => WDK.getRandomSeedPhrase(wordCount),
    createWdkRuntime: (recoveryWords) => new WDK(recoveryWords) as unknown as ProfileWalletRuntime,
    walletManagerEvm: WalletManagerEvm
  }
}

export function createProductionDependencies(options: {
  readonly userData: string
  readonly safeStorage: SafeStorageFacade
  readonly dialog: SaveDialogFacade
  readonly environment?: NodeJS.ProcessEnv
  readonly profileBootstrap?: ProfileBootstrapDependencies
}): ManagerDependencies {
  const protectedStore = new ProtectedStore(options.userData, options.safeStorage)
  let profileRepository: ReturnType<typeof createProfileRepository> | null = null
  let actionJournal: ActionJournal | null = null
  const environment = options.environment ?? process.env
  const ensureProfileRepository = async () => {
    if (profileRepository !== null) return profileRepository
    const bootstrap = options.profileBootstrap ?? await defaultProfileBootstrap()
    profileRepository = createProfileRepository(
      protectedStore,
      bootstrap.createSigningIdentity,
      async () => {
        const rpcUrl = profileRpcUrl(environment)
        const recoveryWords = bootstrap.createRecoveryWords(12)
        const runtime = bootstrap.createWdkRuntime(recoveryWords)
        try {
          runtime.registerWallet('sepolia', bootstrap.walletManagerEvm, {
            provider: rpcUrl,
            chainId: 11_155_111,
            transferMaxFee: PROFILE_BOOTSTRAP_MAX_FEE
          })
          const account = await runtime.getAccount('sepolia')
          return {
            recoveryWords,
            walletAddress: getAddress(await account.getAddress())
          }
        } finally {
          runtime.dispose()
        }
      }
    )
    return profileRepository
  }

  return {
    userData: options.userData,
    createProfile: async (role) => {
      const repository = await ensureProfileRepository()
      return repository.createProfile(role)
    },
    getProfile: async (role) => {
      const repository = await ensureProfileRepository()
      return repository.getProfile(role)
    },
    loadSigningIdentity: async (role) => {
      const repository = await ensureProfileRepository()
      return repository.loadSigningIdentity(role)
    },
    fixtureFromInvite: async (invite) => {
      const { readInvite } = await import('@matchseal/p2p')
      return readInvite(invite).fixture
    },
    createRoom: async (roomOptions) => {
      const { MatchRoom } = await import('@matchseal/p2p')
      if (roomOptions.mode === 'create' && roomOptions.fixture !== undefined) {
        let releaseAllocated: (() => void) | undefined
        const room = await MatchRoom.create({
          fixture: roomOptions.fixture,
          role: 'organizer',
          signingIdentity: roomOptions.signingIdentity,
          storage: roomOptions.storage,
          lifecycle: {
            ...(roomOptions.signal === undefined ? {} : { signal: roomOptions.signal }),
            onAllocated: (resource) => {
              const release = roomOptions.onCreated?.(resource)
              if (typeof release === 'function') releaseAllocated = release
            }
          }
        }).catch((error) => {
          releaseAllocated?.()
          throw error
        })
        releaseAllocated?.()
        roomOptions.onCreated?.(room as never)
        if (roomOptions.signal?.aborted) {
          void room.close()
          throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'aborted')
        }
        return room as unknown as ReturnType<ManagerDependencies['createRoom']> extends Promise<infer Room> ? Room : never
      }
      if (roomOptions.invite === undefined || roomOptions.role === 'organizer') {
        throw new DesktopError('ROOM_UNAVAILABLE')
      }
      let releaseAllocated: (() => void) | undefined
      const room = await MatchRoom.join({
        invite: roomOptions.invite,
        signingIdentity: roomOptions.signingIdentity,
        storage: roomOptions.storage,
        lifecycle: {
          ...(roomOptions.signal === undefined ? {} : { signal: roomOptions.signal }),
          onAllocated: (resource) => {
            const release = roomOptions.onCreated?.(resource)
            if (typeof release === 'function') releaseAllocated = release
          }
        }
      }).catch((error) => {
        releaseAllocated?.()
        throw error
      })
      releaseAllocated?.()
      roomOptions.onCreated?.(room as never)
      if (room.role !== roomOptions.role) {
        await room.close()
        throw new DesktopError('ROOM_UNAVAILABLE', undefined, 'role-mismatch')
      }
      return room as unknown as Awaited<ReturnType<ManagerDependencies['createRoom']>>
    },
    createAssistant: async () => {
      const { LocalIncidentAssistant } = await import('@matchseal/qvac')
      return new LocalIncidentAssistant()
    },
    createWallet: async (fixture: Fixture, role: MatchRole, lifecycle) => {
      const publicConfig = publicWalletEnvironment(environment)
      const repository = await ensureProfileRepository()
      const walletIdentity = await repository.loadWalletIdentity(role)
      if (walletIdentity === null) throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'profile-missing')
      if (actionJournal === null) actionJournal = createProtectedActionJournal(protectedStore)
      const { MatchSealWallet } = await import('@matchseal/wallet')
      const { productionDependencies } = await import('../../../../packages/wallet/src/wdk.js')
      let releaseRuntime: (() => void) | undefined
      const wallet = await MatchSealWallet.create({
        chainId: 11_155_111,
        rpcUrl: publicConfig.rpcUrl,
        verificationRpcUrl: publicConfig.verificationRpcUrl,
        vaultAddress: publicConfig.vaultAddress,
        assetAddress: publicConfig.assetAddress,
        expectedRuntimeHash: publicConfig.expectedRuntimeHash,
        organizer: publicConfig.organizer,
        referee: publicConfig.referee,
        homeCaptain: publicConfig.homeCaptain,
        awayCaptain: publicConfig.awayCaptain,
        fixtureId: publicConfig.fixtureId,
        fixtureConfigHash: computeFixtureConfigurationHash(fixture),
        fee: fixture.refereeFeeUnits,
        disputeDeadline: BigInt(publicConfig.disputeDeadline),
        resolutionDeadline: BigInt(publicConfig.resolutionDeadline),
        maxFeePerGas: BigInt(publicConfig.maxFeePerGas),
        maxTotalFee: BigInt(publicConfig.maxTotalFee),
        recoveryWords: walletIdentity.recoveryWords
      }, { ...productionDependencies, actionJournal } as WalletDependencies, {
        ...(lifecycle?.signal === undefined ? {} : { signal: lifecycle.signal }),
        onRuntimeAllocated: (runtime) => {
          const release = lifecycle?.onCreated({ close: async () => runtime.dispose() })
          if (typeof release === 'function') releaseRuntime = release
        }
      }).catch((error) => {
        releaseRuntime?.()
        throw error
      })
      releaseRuntime?.()
      lifecycle?.onCreated(wallet)
      if (lifecycle?.signal.aborted) {
        await wallet.close().catch(() => undefined)
        throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'aborted')
      }
      const expectedAddress = {
        organizer: publicConfig.organizer,
        referee: publicConfig.referee,
        homeCaptain: publicConfig.homeCaptain,
        awayCaptain: publicConfig.awayCaptain
      }[role]
      if (wallet.address().toLowerCase() !== walletIdentity.walletAddress.toLowerCase() ||
        wallet.address().toLowerCase() !== expectedAddress.toLowerCase()) {
        await wallet.close().catch(() => undefined)
        throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'wallet-address-mismatch')
      }
      try {
        await wallet.verifyReadiness()
      } catch {
        await wallet.close().catch(() => undefined)
        throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'wallet-readiness-mismatch')
      }
      return wallet
    },
    readProofTemplate: async () => {
      const template = await readPublicJson(safeFileUrlPath(new URL('../../../../proof/manifest.json', import.meta.url)))
      if (template === null) throw new DesktopError('PROOF_EXPORT_FAILED')
      return template
    },
    readQvacSmoke: async () => readPublicJson(safeFileUrlPath(new URL('../../../../proof/qvac-smoke.json', import.meta.url))),
    p2pHyperswarmVersion: async () => {
      const raw = await readFile(new URL('../../../../packages/p2p/package.json', import.meta.url), 'utf8')
      const parsed = JSON.parse(raw) as { readonly dependencies?: { readonly hyperswarm?: string } }
      return parsed.dependencies?.hyperswarm ?? '0.0.0'
    },
    projectProof: exportPublicProof,
    summarizeProof,
    chooseProofPath: async (defaultName) => {
      const result = await options.dialog.showSaveDialog({
        title: 'Export public MatchSeal proof',
        defaultPath: defaultName,
        filters: [{ name: 'JSON', extensions: ['json'] }],
        properties: ['createDirectory', 'showOverwriteConfirmation']
      })
      return result.canceled ? null : result.filePath ?? null
    },
    writeProofAtomic: writePublicFileAtomic,
    assetReadiness: async () => {
      const rulesUrl = new URL('../../../../packages/qvac/rules/en/', import.meta.url)
      const rules = await access(rulesUrl).then(() => 'ready' as const, () => 'missing' as const)
      return { model: 'missing', rules }
    },
    approvalContext: () => {
      const config = publicWalletEnvironment(environment)
      return {
        action: 'ACCEPT_REPORT',
        chainId: 11_155_111n,
        chainIdNumber: 11_155_111,
        verifyingContract: config.vaultAddress,
        assetAddress: config.assetAddress,
        runtimeCodeHash: config.expectedRuntimeHash,
        maxTotalFee: BigInt(config.maxTotalFee),
        fixtureId: config.fixtureId,
        organizer: config.organizer,
        referee: config.referee,
        homeCaptain: config.homeCaptain,
        awayCaptain: config.awayCaptain
      }
    },
    recoverApprovalSigner: async ({ typedData, signature }) => recoverTypedDataAddress(
      Object.assign({}, typedData, { signature }) as never
    ),
    now: () => new Date(),
    nextId: () => randomBytes(16).toString('hex')
  }
}
