import WDK from '@tetherto/wdk'
import WalletManagerEvm from '@tetherto/wdk-wallet-evm'
import { recoverTypedDataAddress, type Address, type Hex } from 'viem'

import { createPrimaryReadClient, createProductionReadClient } from './network.js'
import type { WalletDependencies, WdkAccount } from './types.js'

const WALLET_LABEL = 'sepolia'

export const productionDependencies: WalletDependencies = {
  createWdk: async (config, lifecycle) => {
    const runtime = new WDK(config.recoveryWords)
    lifecycle?.onRuntimeAllocated?.(runtime)
    try {
      if (lifecycle?.signal?.aborted === true) throw new Error('WDK_INITIALIZATION_ABORTED')
      runtime.registerWallet(WALLET_LABEL, WalletManagerEvm as never, {
        provider: config.rpcUrl,
        chainId: config.chainId,
        transferMaxFee: config.maxTotalFee
      } as never)
      const account = await abortable(runtime.getAccount(WALLET_LABEL), lifecycle?.signal)
      return { runtime, account: account as unknown as WdkAccount }
    } catch {
      runtime.dispose()
      throw Object.assign(new Error('WDK_INITIALIZATION_FAILED'), {
        partialRuntime: runtime,
        partialRuntimeDisposed: true
      })
    }
  },
  createReadClient: createProductionReadClient,
  createPrimaryReadClient,
  recoverTypedDataAddress: ({ typedData, signature }) => recoverTypedDataAddress(
    Object.assign({}, typedData, { signature }) as never
  ) as Promise<Address>,
  now: () => BigInt(Math.floor(Date.now() / 1_000))
}

async function abortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return operation
  if (signal.aborted) throw new Error('WDK_INITIALIZATION_ABORTED')
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(new Error('WDK_INITIALIZATION_ABORTED'))
    signal.addEventListener('abort', abort, { once: true })
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export function isHexSignature(value: string): value is Hex {
  return /^0x[0-9a-fA-F]{130}$/.test(value)
}
