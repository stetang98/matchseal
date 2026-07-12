declare module 'autobase' {
  import type { Buffer } from 'node:buffer'

  interface AutobaseNode<T> {
    readonly value: T
    readonly from: { readonly key: Buffer }
  }

  interface AutobaseHost {
    addWriter(key: Buffer, options?: { indexer?: boolean }): Promise<void>
    ackWriter(key: Buffer): Promise<void>
  }

  interface AutobaseOptions<T, V> {
    readonly valueEncoding?: unknown
    readonly optimistic?: boolean
    readonly ackInterval?: number
    readonly open: (store: { get(name: string): unknown }) => V
    readonly apply: (nodes: readonly AutobaseNode<T>[], view: V, host: AutobaseHost) => Promise<void>
  }

  export default class Autobase<T = unknown, V = unknown> {
    constructor(store: unknown, bootstrap?: Buffer | null, options?: AutobaseOptions<T, V>)
    readonly key: Buffer
    readonly discoveryKey: Buffer
    readonly local: { readonly key: Buffer }
    readonly view: V
    readonly writable: boolean
    readonly signedLength: number
    readonly length: number
    ready(): Promise<void>
    update(): Promise<void>
    append(value: T, options?: { optimistic?: boolean }): Promise<number>
    close(): Promise<void>
    on(event: 'update', listener: () => void): this
    off(event: 'update', listener: () => void): this
  }
}

declare module 'compact-encoding' {
  const encoding: { readonly json: unknown }
  export default encoding
}

declare module 'corestore' {
  export default class Corestore {
    constructor(storage: string)
    replicate(stream: unknown): unknown
    close(): Promise<void>
  }
}

declare module 'hyperbee' {
  interface Entry<T> { readonly key: string; readonly value: T }
  interface ReadOptions { readonly gte?: string; readonly lt?: string }
  export default class Hyperbee<T = unknown> {
    constructor(core: unknown, options?: { keyEncoding?: string; valueEncoding?: string })
    readonly core: { readonly length: number; update(): Promise<boolean> }
    ready(): Promise<void>
    close(): Promise<void>
    get(key: string): Promise<Entry<T> | null>
    put(key: string, value: T): Promise<void>
    del(key: string): Promise<void>
    createReadStream(range?: ReadOptions): AsyncIterable<Entry<T>>
    snapshot(): Hyperbee<T>
  }
}

declare module 'hyperswarm' {
  import type { Buffer } from 'node:buffer'
  interface Connection {
    on(event: 'error', listener: (error: Error) => void): this
  }
  interface Discovery { flushed(): Promise<void> }
  export default class Hyperswarm {
    constructor(options?: { bootstrap?: readonly string[]; seed?: Buffer })
    readonly keyPair: { readonly publicKey: Buffer }
    readonly connections: Set<Connection>
    on(event: 'connection', listener: (connection: Connection) => void): this
    on(event: 'error', listener: (error: Error) => void): this
    join(topic: Buffer, options: { server: boolean; client: boolean }): Discovery
    joinPeer(publicKey: Buffer): void
    destroy(options?: { force?: boolean }): Promise<void>
  }
}

declare module 'hyperdht' {
  interface DhtAddress { readonly host: string; readonly port: number }
  export default class HyperDHT {
    static bootstrapper(port: number, host: string): HyperDHT
    ready(): Promise<void>
    address(): DhtAddress
    destroy(options?: { force?: boolean }): Promise<void>
  }
}

declare module 'hyperdht/testnet.js' {
  interface Testnet {
    readonly bootstrap: readonly { readonly host: string; readonly port: number }[]
    destroy(): Promise<void>
  }
  export default function createTestnet(
    size?: number,
    options?: { readonly host?: string; readonly port?: number }
  ): Promise<Testnet>
}

declare module 'protomux' {
  import type { Buffer } from 'node:buffer'
  interface Message<T> { send(value: T): boolean }
  interface Channel {
    addMessage<T>(options: { encoding: unknown; onmessage(message: T): void | Promise<void> }): Message<T>
    open(): void
  }
  export default class Protomux {
    static from(stream: unknown): Protomux
    createChannel(options: { protocol: string; id: Buffer; onopen?(): void }): Channel | null
  }
}
