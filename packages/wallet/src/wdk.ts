import WDK from '@tetherto/wdk'
import WalletManagerEvm from '@tetherto/wdk-wallet-evm'
import { recoverTypedDataAddress, type Address, type Hex } from 'viem'

import { createProductionReadClient } from './network.js'
import type { WalletDependencies, WdkAccount } from './types.js'

const WALLET_LABEL = 'sepolia'

export const productionDependencies: WalletDependencies = {
  createWdk: async (config) => {
    const runtime = new WDK(config.recoveryWords)
    try {
      runtime.registerWallet(WALLET_LABEL, WalletManagerEvm as never, {
        provider: config.rpcUrl,
        chainId: config.chainId,
        transactionMaxFee: config.maxTotalFee,
        transferMaxFee: config.maxTotalFee
      } as never)
      const account = await runtime.getAccount(WALLET_LABEL)
      return { runtime, account: account as unknown as WdkAccount }
    } catch {
      runtime.dispose()
      throw new Error('WDK_INITIALIZATION_FAILED')
    }
  },
  createReadClient: createProductionReadClient,
  recoverTypedDataAddress: ({ typedData, signature }) => recoverTypedDataAddress(
    Object.assign({}, typedData, { signature }) as never
  ) as Promise<Address>,
  now: () => BigInt(Math.floor(Date.now() / 1_000))
}

export function isHexSignature(value: string): value is Hex {
  return /^0x[0-9a-fA-F]{130}$/.test(value)
}
