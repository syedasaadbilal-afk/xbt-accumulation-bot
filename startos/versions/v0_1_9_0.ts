import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'
export const v_0_1_9_0 = VersionInfo.of({
  version: '0.1.9:0',
  releaseNotes: {
    en_US:
      'New: trade on NonKYC (pair XBT/BTC) now that Neoxa Exchange is closing. Pick the exchange in the dashboard; use a NonKYC API key with trade permission. Start in DRY_RUN and with small chunks: the NonKYC book is thin. Neoxa (BTCB2_BTC) still works while it stays open.',
  },
  migrations: { up: async ({ effects }) => {}, down: IMPOSSIBLE },
})
