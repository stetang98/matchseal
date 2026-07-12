import { DesktopError } from '../shared/contracts.js'

export interface CloseableService { close(): void | Promise<void> }

export interface ServiceFactories {
  readonly createRoom: (options: unknown) => Promise<CloseableService>
  readonly createAssistant: (options: unknown) => Promise<CloseableService>
  readonly createWallet: (options: unknown) => Promise<CloseableService>
  readonly createProofExporter: (options: unknown) => Promise<CloseableService>
}

export interface ServiceOptions {
  readonly room: unknown
  readonly assistant: unknown
  readonly wallet: unknown
  readonly proof: unknown
}

function waitAtMost(operation: Promise<unknown>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timeout = setTimeout(resolve, timeoutMs)
    void operation.finally(() => { clearTimeout(timeout); resolve() }).catch(() => undefined)
  })
}

export class ServiceContainer {
  readonly #factories: ServiceFactories
  readonly #closeTimeoutMs: number
  readonly #services: CloseableService[] = []
  #closePromise: Promise<void> | null = null

  constructor(factories: ServiceFactories, options: { readonly closeTimeoutMs?: number } = {}) {
    this.#factories = factories
    this.#closeTimeoutMs = options.closeTimeoutMs ?? 5_000
  }

  async initialize(options: ServiceOptions): Promise<void> {
    if (this.#services.length > 0 || this.#closePromise !== null) return
    try {
      this.#services.push(await this.#factories.createRoom(options.room))
      this.#services.push(await this.#factories.createAssistant(options.assistant))
      this.#services.push(await this.#factories.createWallet(options.wallet))
      this.#services.push(await this.#factories.createProofExporter(options.proof))
    } catch {
      await this.close()
      throw new DesktopError('SERVICE_INITIALIZATION_FAILED')
    }
  }

  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise
    const services = this.#services.splice(0).reverse()
    this.#closePromise = (async () => {
      for (const service of services) {
        let operation: Promise<void>
        try { operation = Promise.resolve(service.close()) } catch { operation = Promise.resolve() }
        await waitAtMost(operation, this.#closeTimeoutMs)
      }
    })()
    return this.#closePromise
  }
}
