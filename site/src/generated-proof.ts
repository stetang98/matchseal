import type { EvidenceMediaConfig, SiteProofManifest } from './proof.js'

export const generatedProofManifest = {
  "schemaVersion": 1,
  "generatedAt": "2026-07-12T05:00:00.000Z",
  "publicCommit": {
    "status": "pending"
  },
  "dependencies": [
    {
      "status": "verified",
      "name": "viem",
      "version": "2.55.0",
      "source": "package-lock.json"
    },
    {
      "status": "verified",
      "name": "zod",
      "version": "4.4.3",
      "source": "package-lock.json"
    }
  ],
  "tests": {
    "status": "pending"
  },
  "qvac": {
    "status": "pending"
  },
  "pears": {
    "status": "pending"
  },
  "matchVault": {
    "status": "pending",
    "chainId": 11155111
  },
  "receipts": [],
  "publicLinks": {},
  "summary": {
    "status": "pending",
    "totalReceipts": 0,
    "verifiedReceipts": 0,
    "failedReceipts": 0,
    "pendingReceipts": 0,
    "unavailableReceipts": 0,
    "liveProof": {
      "qvac": false,
      "pears": false,
      "sepoliaDeployment": false
    }
  }
} as const satisfies SiteProofManifest

export const generatedProofDigest = '1e4077949ba65b9cc08d1470de53d0e3f5aad7df518310834d9f77cc9702380f'

export const generatedEvidenceMedia = {
  "consoleCapture": {
    "status": "pending"
  }
} as const satisfies EvidenceMediaConfig
