import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

const BROADCAST_METHODS = new Set([
  'eth_sendRawTransaction',
  'eth_sendTransaction',
  'eth_sendUserOperation',
  'eth_sendPrivateTransaction',
  'eth_sendBundle',
  'mev_sendBundle',
  'wallet_sendCalls',
  'wallet_sendTransaction'
])

const FORWARDED_METHODS = new Set([
  'eth_chainId',
  'eth_call',
  'eth_estimateGas',
  'eth_feeHistory',
  'eth_gasPrice',
  'eth_getBalance',
  'eth_getBlockByNumber',
  'eth_getCode',
  'eth_getTransactionCount',
  'eth_maxPriorityFeePerGas'
])

interface JsonRpcRequest {
  readonly jsonrpc?: unknown
  readonly id?: unknown
  readonly method?: unknown
  readonly params?: unknown
}

export interface GuardedRpcBoundary {
  readonly url: string
  readonly counters: {
    readonly broadcastAttempts: number
    readonly forwarded: number
    readonly rejected: number
  }
  close(): Promise<void>
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify(body))
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

export async function createGuardedRpcBoundary(upstreamUrl: string): Promise<GuardedRpcBoundary> {
  const upstream = new URL(upstreamUrl)
  if (!['http:', 'https:'].includes(upstream.protocol)) throw new Error('WDK_SMOKE_FAILED')
  const counts = { broadcastAttempts: 0, forwarded: 0, rejected: 0 }

  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST') {
        counts.rejected += 1
        json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return
      }
      const parsed = JSON.parse(await readBody(request)) as JsonRpcRequest | JsonRpcRequest[]
      const entries = Array.isArray(parsed) ? parsed : [parsed]
      if (entries.length === 0 || entries.some((entry) =>
        typeof entry !== 'object' || entry === null || typeof entry.method !== 'string')) {
        counts.rejected += 1
        json(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'INVALID_REQUEST' } })
        return
      }
      const broadcastEntries = entries.filter((entry) => BROADCAST_METHODS.has(entry.method as string))
      if (broadcastEntries.length > 0) {
        counts.broadcastAttempts += broadcastEntries.length
        const blocked = entries.map((entry) => ({ jsonrpc: '2.0', id: entry.id ?? null,
          error: { code: -32099, message: 'BROADCAST_BLOCKED' } }))
        json(response, 200, Array.isArray(parsed) ? blocked : blocked[0])
        return
      }
      if (entries.some((entry) => !FORWARDED_METHODS.has(entry.method as string))) {
        counts.rejected += 1
        const rejected = entries.map((entry) => ({ jsonrpc: '2.0', id: entry.id ?? null,
          error: { code: -32601, message: 'METHOD_NOT_ALLOWED' } }))
        json(response, 200, Array.isArray(parsed) ? rejected : rejected[0])
        return
      }
      counts.forwarded += entries.length
      const upstreamResponse = await fetch(upstream, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(parsed)
      })
      response.statusCode = upstreamResponse.status
      response.setHeader('content-type', 'application/json')
      response.end(await upstreamResponse.text())
    } catch {
      json(response, 502, { jsonrpc: '2.0', id: null, error: { code: -32098, message: 'GUARD_FAILED' } })
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('WDK_SMOKE_FAILED')
  }
  let closed = false
  return {
    url: `http://127.0.0.1:${address.port}`,
    counters: counts,
    close: async () => {
      if (closed) return
      closed = true
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  }
}

export async function writeProofAfterGuard<T>(
  guard: GuardedRpcBoundary,
  evidence: T,
  writer: (value: T) => Promise<void>
): Promise<void> {
  if (guard.counters.broadcastAttempts !== 0) throw new Error('WDK_BROADCAST_ATTEMPTED')
  await writer(evidence)
}
