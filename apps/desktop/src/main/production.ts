import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { computeFixtureConfigurationHash, type Fixture, type MatchRole } from '@matchseal/domain'
import { exportPublicProof } from '@matchseal/proof'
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

type Identities = Readonly<Record<MatchRole, IdentityRecord>>

const IdentitySchema = z.object({
  publicKey: z.string().min(1).max(512),
  signingMaterial: z.string().min(1).max(1_024)
}).strict()

const IdentitiesSchema = z.object({
  organizer: IdentitySchema,
  referee: IdentitySchema,
  homeCaptain: IdentitySchema,
  awayCaptain: IdentitySchema
}).strict()

function recordId(prefix: string, fixtureId: string): string {
  return `${prefix}-${createHash('sha256').update(fixtureId).digest('hex')}`
}

export function createIdentityRepository(
  protectedStore: ProtectedStoreFacade,
  createIdentity: () => IdentityRecord
): (fixtureId: string) => Promise<Identities> {
  return async (fixtureId) => {
    const id = recordId('identity', fixtureId)
    const existing = await protectedStore.read(id)
    if (existing !== null) {
      try { return IdentitiesSchema.parse(JSON.parse(existing)) } catch {
        throw new DesktopError('PROTECTED_STORAGE_FAILED')
      }
    }
    const identities = IdentitiesSchema.parse({
      organizer: createIdentity(),
      referee: createIdentity(),
      homeCaptain: createIdentity(),
      awayCaptain: createIdentity()
    })
    await protectedStore.write(id, JSON.stringify(identities))
    return identities
  }
}

const AddressSchema = z.custom<`0x${string}`>((value) => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value))
const HashSchema = z.custom<`0x${string}`>((value) => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value))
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

async function readProofSource(userData: string): Promise<unknown> {
  const path = join(userData, 'proof-source.json')
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink() || info.size > 3_000_000) throw new Error('unsafe proof source')
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch {
    throw new DesktopError('PROOF_EXPORT_FAILED')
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
    try { await handle.writeFile(contents, 'utf8'); await handle.sync() } finally { await handle.close() }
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
  let identityRepository: ((fixtureId: string) => Promise<Identities>) | null = null
  let activeWalletConfig: {
    readonly chainId: number
    readonly vaultAddress: `0x${string}`
    readonly fixtureId: `0x${string}`
  } | null = null
  const environment = options.environment ?? process.env

  return {
    userData: options.userData,
    loadIdentities: async (fixtureId) => {
      if (identityRepository === null) {
        const { createSigningIdentity } = await import('@matchseal/p2p')
        identityRepository = createIdentityRepository(protectedStore, createSigningIdentity)
      }
      return identityRepository(fixtureId)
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
      const { MatchSealWallet, SEPOLIA_CHAIN_ID } = await import('@matchseal/wallet')
      const walletConfig = {
        chainId: SEPOLIA_CHAIN_ID,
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
      }
      const wallet = await MatchSealWallet.create(walletConfig)
      activeWalletConfig = {
        chainId: walletConfig.chainId,
        vaultAddress: walletConfig.vaultAddress,
        fixtureId: walletConfig.fixtureId
      }
      return wallet
    },
    proofSource: async () => readProofSource(options.userData),
    projectProof: exportPublicProof,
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
      if (activeWalletConfig === null) throw new DesktopError('WALLET_UNAVAILABLE', undefined, 'configuration-missing')
      return {
        action: 'ACCEPT_REPORT',
        chainId: BigInt(activeWalletConfig.chainId),
        verifyingContract: activeWalletConfig.vaultAddress,
        fixtureId: activeWalletConfig.fixtureId
      }
    },
    now: () => new Date(),
    nextId: randomUUID
  }
}
