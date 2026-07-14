import type { ChildProcess } from 'node:child_process'

export function sha256File(path: string): Promise<string>
export interface DirectoryTreeManifest {
  readonly algorithm: 'sha256'
  readonly workspaceFingerprint: string
  readonly files: ReadonlyArray<{ readonly path: string; readonly sha256: string }>
  readonly digest: string
}
export function hashDirectoryTree(rootPath: string, workspaceFingerprint: string): Promise<DirectoryTreeManifest>
export function assertMatchingTreeManifest(
  expected: DirectoryTreeManifest,
  actual: DirectoryTreeManifest,
  label: string
): void
export function createVerifiedDirectorySnapshot(
  sourcePath: string,
  destinationPath: string,
  expectedManifest: DirectoryTreeManifest
): Promise<DirectoryTreeManifest>
export function assertMatchingBindings(
  expected: Readonly<Record<string, string>>,
  actual: Readonly<Record<string, string>>,
  label: string
): void
export function assertFreshWorkspace(input: {
  readonly currentFingerprint: string
  readonly recordedFingerprint: string
  readonly testFingerprint: string
}): void
export function cueTiming(input: {
  readonly id: string
  readonly plannedSeconds: number
  readonly dispatchSeconds: number
  readonly readySeconds: number
}): {
  readonly id: string
  readonly plannedStartSeconds: number
  readonly dispatchSeconds: number
  readonly dispatchDriftSeconds: number
  readonly sceneReadySeconds: number
  readonly sceneReadyDriftSeconds: number
}
export function terminateProcessTree(
  child: ChildProcess,
  options?: { readonly graceMs?: number; readonly processGroup?: boolean }
): Promise<void>
export interface ProcessRegistry {
  readonly size: number
  track(child: ChildProcess, options?: { readonly processGroup?: boolean }): ChildProcess
  release(child: ChildProcess): void
  terminateAll(options?: { readonly graceMs?: number }): Promise<void>
}
export function createProcessRegistry(): ProcessRegistry
export function formatTrackedCommandError(command: string, error: unknown): string
export function runTrackedCommand(
  registry: ProcessRegistry,
  command: string,
  args: ReadonlyArray<string>,
  options?: {
    readonly cwd?: string
    readonly encoding?: BufferEncoding
    readonly stdio?: unknown
  }
): Promise<string>
