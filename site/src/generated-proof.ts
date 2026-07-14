import proofManifestJson from '../public/proof.json'
import type { EvidenceMediaConfig, SiteProofManifest } from './proof.js'

export const generatedProofManifest = proofManifestJson as SiteProofManifest

export const generatedEvidenceMedia = {
  "consoleCapture": {
    "status": "verified",
    "fileName": "matchseal-console-v1.png",
    "sha256": "6ff7fe981d0969c640f3b9532ac52d1a0a5abe22e2c5f917cb994465190be018",
    "width": 1440,
    "height": 928,
    "reviewedAt": "2026-07-13T14:27:05.000Z"
  }
} as const satisfies EvidenceMediaConfig
