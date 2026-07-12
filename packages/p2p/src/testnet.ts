import createTestnet from 'hyperdht/testnet.js'

export interface LocalP2PTestnet {
  readonly bootstrap: readonly string[]
  close(): Promise<void>
}

export async function createLocalP2PTestnet(): Promise<LocalP2PTestnet> {
  const testnet = await createTestnet(3, { host: '127.0.0.1' })
  let closed = false
  return {
    bootstrap: testnet.bootstrap.map(({ host, port }) => `${host}:${port}`),
    async close() {
      if (closed) return
      closed = true
      await testnet.destroy()
    }
  }
}
