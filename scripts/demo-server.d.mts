import type { ProcessRegistry } from './demo-integrity.mjs'

export function serverResponds(
  url: string,
  fetchImplementation?: typeof fetch
): Promise<boolean>

export function ensureServer(input: {
  readonly url: string
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly label: string
  readonly registry: ProcessRegistry
  readonly timeoutMs?: number
  readonly fetchImplementation?: typeof fetch
  readonly terminateImplementation?: (
    child: import('node:child_process').ChildProcess
  ) => Promise<void>
}): Promise<import('node:child_process').ChildProcess>
