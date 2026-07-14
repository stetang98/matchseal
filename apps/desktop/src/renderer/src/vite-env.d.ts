/// <reference types="vite/client" />

import type { MatchSealApi } from '../../preload/api.js'

declare global {
  interface Window {
    readonly matchseal: MatchSealApi
  }
}

export {}
