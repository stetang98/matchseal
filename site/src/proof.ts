import type { ProofManifest } from '@matchseal/proof'

export type SiteProofManifest = ProofManifest

export const VERIFIED_CONSOLE_CAPTURE_BASENAME = 'matchseal-console-v1.png'

export type ConsoleCaptureEvidence =
  | { status: 'pending' }
  | {
      status: 'verified'
      fileName: typeof VERIFIED_CONSOLE_CAPTURE_BASENAME
      sha256: string
      width: number
      height: number
      reviewedAt: string
    }

export interface EvidenceMediaConfig {
  consoleCapture: ConsoleCaptureEvidence
}

export const defaultMediaConfig = Object.freeze({
  consoleCapture: { status: 'pending' }
} satisfies EvidenceMediaConfig)

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const timestamp = new Date(value)
  return Number.isFinite(timestamp.getTime()) && timestamp.toISOString() === value
}

export function normalizeConsoleCaptureEvidence(input: unknown): ConsoleCaptureEvidence {
  if (typeof input !== 'object' || input === null) return { status: 'pending' }
  const candidate = input as Record<string, unknown>
  if (
    candidate['status'] === 'verified' &&
    candidate['fileName'] === VERIFIED_CONSOLE_CAPTURE_BASENAME &&
    typeof candidate['sha256'] === 'string' &&
    /^[0-9a-f]{64}$/.test(candidate['sha256']) &&
    typeof candidate['width'] === 'number' &&
    Number.isInteger(candidate['width']) &&
    candidate['width'] >= 640 &&
    candidate['width'] <= 8192 &&
    typeof candidate['height'] === 'number' &&
    Number.isInteger(candidate['height']) &&
    candidate['height'] >= 360 &&
    candidate['height'] <= 8192 &&
    isCanonicalTimestamp(candidate['reviewedAt'])
  ) {
    return {
      status: 'verified',
      fileName: VERIFIED_CONSOLE_CAPTURE_BASENAME,
      sha256: candidate['sha256'],
      width: candidate['width'],
      height: candidate['height'],
      reviewedAt: candidate['reviewedAt']
    }
  }

  return { status: 'pending' }
}

export function assetUrl(resource: string, base = import.meta.env.BASE_URL === '/' ? './' : import.meta.env.BASE_URL): string {
  const cleanResource = resource.replace(/^\/+/, '')
  const cleanBase = base === '' ? './' : base

  if (cleanBase === './') return `./${cleanResource}`
  return `${cleanBase.replace(/\/?$/, '/')}${cleanResource}`
}

export function getConsoleCapturePath(media: EvidenceMediaConfig): string | null {
  const capture = normalizeConsoleCaptureEvidence(media.consoleCapture)
  return capture.status === 'verified' ? assetUrl(capture.fileName) : null
}
