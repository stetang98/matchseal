import type { MatchSealApi } from './api.js'

declare global {
  interface Window {
    readonly matchseal: MatchSealApi
  }
}

export {}
