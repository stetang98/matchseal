import proofManifestJson from '../public/proof.json'
import type { EvidenceMediaConfig, SiteProofManifest } from './proof.js'

export const generatedProofManifest = proofManifestJson as SiteProofManifest

export const generatedEvidenceMedia = {
  "consoleCapture": {
    "status": "verified",
    "fileName": "matchseal-console-v2.png",
    "sha256": "40bb2e3d6101daccc07c465c3ae8a65e1b1851de35a830032f1ec58fd6a64ae7",
    "width": 1440,
    "height": 1024,
    "reviewedAt": "2026-07-14T13:41:18.000Z"
  }
} as const satisfies EvidenceMediaConfig
