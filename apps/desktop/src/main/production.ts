import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { computeFixtureConfigurationHash, type Fixture, type MatchRole } from '@matchseal/domain'
import { exportPublicProof, summarizeProof } from '@matchseal/proof'
import type { ActionJournal, ActionJournalRecord, WalletDependencies } from '@matchseal/wallet'
import { recoverTypedDataAddress, type Address, type Hex } from 'viem'
import { z } from 'zod'

import { DesktopError } from '../shared/contracts.js'
import { ProtectedStore, type SafeStorageFacade } from './protected-storage.js'
import type { ManagerDependencies } from './service-manager.js'

interface ProtectedStoreFacade {
  read(recordId: string): Promise<string | null>
  write(recordId: string, value: string): Promise<void>
}

interface IdentityRecord {
  readonly publicKey: string
  readonly signingMaterial: string
}

const IdentitySchema = z.object({
  publicKey: z.string().regex(/^0x[0-9a-fA-F]{88}$/),
  signingMaterial: z.string().min(1).max(1_024)
}).strict()

const StoredProfileSchema = IdentitySchema.extend({
  role: z.enum(['organizer', 'referee', 'homeCaptain', 'awayCaptain']),
  walletAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional()
}).strict()

function recordId(prefix: string, value: string): string {
  return `${prefix}-${createHash('sha256').update(value).digest('hex')}`
}

export function createProfileRepository(
  protectedStore: ProtectedStoreFacade,
  createIdentity: () => IdentityRecord
) {
  const profileRecordId = (role: MatchRole) => recordId('profile', role)
  return {
    async createProfile(role: MatchRole, walletAddress?: Address) {
      const existing = await protectedStore.read(profileRecordId(role))
      if (existing !== null) {
        const parsed = StoredProfileSchema.parse(JSON.parse(existing))
        return {
          role: parsed.role,
          signingPublicKey: parsed.publicKey,
          ...(parsed.walletAddress === undefined ? {} : { walletAddress: parsed.walletAddress })
        }
      }
      const identity = IdentitySchema.parse(createIdentity())
      const stored = StoredProfileSchema.parse({
        role,
        publicKey: identity.publicKey,
        signingMaterial: identity.signingMaterial,
        ...(walletAddress === undefined ? {} : { walletAddress })
      })
      await protectedStore.write(profileRecordId(role), JSON.stringify(stored))
      return {
        role: stored.role,
        signingPublicKey: stored.publicKey,
        ...(stored.walletAddress === undefined ? {} : { walletAddress: stored.walletAddress })
      }
    },
    async getProfile(role: MatchRole) {
      const existing = await protectedStore.read(profileRecordId(role))
      if (existing === null) return null
      const parsed = StoredProfileSchema.parse(JSON.parse(existing))
      return {
        role: parsed.role,
        signingPublicKey: parsed.publicKey,
        ...(parsed.walletAddress === undefined ? {} : { walletAddress: parsed.walletAddress })
      }
    },
    async loadSigningIdentity(role: MatchRole) {
      const existing = await protectedStore.read(profileRecordId(role))
      if (existing === null) return null
      const parsed = StoredProfileSchema.parse(JSON.parse(existing))
      return { publicKey: parsed.publicKey, signingMaterial: parsed.signingMaterial }
    }
  }
}

function serializeJournalRecord(record: ActionJournalRecord): string {
  return JSON.stringify({
    ...record,
    preBroadcastPendingNonce: record.preBroadcastPendingNonce.toString(10),
    createdAt: record.createdAt.toString(10),
    updatedAt: record.updatedAt.toString(10)
  })
}

function parseJournalRecord(value: string): ActionJournalRecord {
  const parsed = JSON.parse(value) as Record<string, string>
  return {
    actionId: parsed['actionId'] as Hex,
    account: parsed['account'] as Address,
    chainId: Number(parsed['chainId']),
    vault: parsed['vault'] as Address,
    encodedDataHash: parsed['encodedDataHash'] as Hex,
    state: parsed['state'] as ActionJournalRecord['state'],
    ...(parsed['knownHash'] === undefined ? {} : { knownHash: parsed['knownHash'] as Hex }),
    preBroadcastPendingNonce: BigInt(parsed['preBroadcastPendingNonce'] ?? '0'),
    createdAt: BigInt(parsed['createdAt'] ?? '0'),
    updatedAt: BigInt(parsed['updatedAt'] ?? '0')
  }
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

  return {
    durability: 'durable',
    get: async (actionId) => {
      const encoded = await protectedStore.read(recordId('journal', actionId))
      return encoded === null ? null : parseJournalRecord(encoded)
    },
    admit: async (record) => runLocked(record.actionId, async () => {
      const key = recordId('journal', record.actionId)
      const existing = await protectedStore.read(key)
      if (existing !== null) return { inserted: false, record: parseJournalRecord(existing) }
      await protectedStore.write(key, serializeJournalRecord(record))
      return { inserted: true, record }
    }),
    update: async (actionId, update) => runLocked(actionId, async () => {
      const key = recordId('journal', actionId)
      const existing = await protectedStore.read(key)
      if (existing === null) throw new DesktopError('PROTECTED_STORAGE_FAILED')
      const merged: ActionJournalRecord = {
        ...parseJournalRecord(existing),
        state: update.state,
        updatedAt: update.updatedAt,
        ...(update.knownHash === undefined ? {} : { knownHash: update.knownHash })
      }
      await protectedStore.write(key, serializeJournalRecord(merged))
    })
  }
}

const AddressSchema = z.custom<Address>((value) => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value))
const HashSchema = z.custom<Hex>((value) => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value))
const DecimalSchema = z.string().regex(/^(?:0|[1-9][0-9]{0,77})$/)
const PublicWalletEnvironmentSchema = z.object({
  rpcUrl: z.string().url().max(2_048),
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

function publicWalletEnvironment(environment: NodeJS.ProcessEnv) {
  const parsed = PublicWalletEnvironmentSchema.safeParse({
    rpcUrl: environment['MATCHSEAL_SEPOLIA_RPC_URL'],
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

export function createProductionDependencies(options: {
  readonly userData: string
  readonly safeStorage: SafeStorageFacade
  readonly dialog: SaveDialogFacade
  readonly environment?: NodeJS.ProcessEnv
}): ManagerDependencies {
  const protectedStore = new ProtectedStore(options.userData, options.safeStorage)
  let profileRepository: ReturnType<typeof createProfileRepository> | null = null
  let actionJournal: ActionJournal | null = null
  const environment = options.environment ?? process.env

  return {
    userData: options.userData,
    createProfile: async (role, walletAddress) => {
      if (profileRepository === null) {
        const { createSigningIdentity } = await import('@matchseal/p2p')
        profileRepository = createProfileRepository(protectedStore, createSigningIdentity)
      }
      return profileRepository.createProfile(role, walletAddress)
    },
    getProfile: async (role) => {
      if (profileRepository === null) {
        const { createSigningIdentity } = await import('@matchseal/p2p')
        profileRepository = createProfileRepository(protectedStore, createSigningIdentity)
      }
      return profileRepository.getProfile(role)
    },
    loadSigningIdentity: async (role) => {
      if (profileRepository === null) {
        const { createSigningIdentity } = await import('@matchseal/p2p')
        profileRepository = createProfileRepository(protectedStore, createSigningIdentity)
      }
      return profileRepository.loadSigningIdentity(role)
    },
    fixtureFromInvite: async (invite) => {
      const { readInvite } = await import('@matchseal/p2p')
      return readInvite(invite).fixture
    },
    createRoom: async (roomOptions) => {
      const { MatchRoom } = await import('@matchseal/p2p')
      if (roomOptions.mode === 'create' && roomOptions.fixture !== undefined) {
        return MatchRoom.create({
          fixture: roomOptions.fixture,
          role: 'organizer',
          signingIdentity: roomOptions.signingIdentity,
          storage: roomOptions.storage
        }) as unknown as ReturnType<ManagerDependencies['createRoom']> extends Promise<infer Room> ? Room : never
      }
      if (roomOptions.invite === undefined || roomOptions.role === 'organizer') {
        throw new DesktopError('ROOM_UNAVAILABLE')
      }
      const room = await MatchRoom.join({
        invite: roomOptions.invite,
        signingIdentity: roomOptions.signingIdentity,
        storage: roomOptions.storage
      })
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
    createWallet: async (fixture: Fixture) => {
      const publicConfig = publicWalletEnvironment(environment)
      const id = recordId('wallet', fixture.fixtureId)
      let protectedValue = await protectedStore.read(id)
      if (protectedValue === null) {
        const { default: WDK } = await import('@tetherto/wdk')
        const generatedValue = WDK.getRandomSeedPhrase(12)
        await protectedStore.write(id, generatedValue)
        protectedValue = generatedValue
      }
      if (actionJournal === null) actionJournal = createProtectedActionJournal(protectedStore)
      const { MatchSealWallet } = await import('@matchseal/wallet')
      const { productionDependencies } = await import('../../../../packages/wallet/src/wdk.js')
      return MatchSealWallet.create({
        chainId: 11_155_111,
        rpcUrl: publicConfig.rpcUrl,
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
        recoveryWords: protectedValue
      }, { ...productionDependencies, actionJournal } as WalletDependencies)
    },
    readProofTemplate: async () => {
      const template = await readPublicJson(new URL('../../../../proof/manifest.json', import.meta.url).pathname)
      if (template === null) throw new DesktopError('PROOF_EXPORT_FAILED')
      return template
    },
    readQvacSmoke: async () => readPublicJson(new URL('../../../../proof/qvac-smoke.json', import.meta.url).pathname),
    p2pSdkVersion: async () => {
      const raw = await readFile(new URL('../../../../packages/p2p/package.json', import.meta.url), 'utf8')
      const parsed = JSON.parse(raw) as { readonly version?: string }
      return parsed.version ?? '0.1.0'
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
        fixtureId: config.fixtureId,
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
