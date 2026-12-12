import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'
export const current = VersionInfo.of({
  version: '0.1.12:0',
  releaseNotes: {
    en_US:
      'Fix: a NonKYC order that finished as filled but reported no executed quantity was booked as zero; it now counts as filled in full. Also: optional wick ladder. A second pot (default 40% of the unspent budget) rests post-only bids 2%, 3.5% and 5% below the last closed candle to catch wicks, and resets at every 4h candle close (1h or 1d selectable); the DCA keeps the other 60%. Deposits split the same way, and when the DCA pot runs out the ladder money is resplit (one way, ladder to DCA only). Off by default; follows DRY_RUN / LIVE. The ladder uses only its share of the BTC actually free on the exchange and splits it evenly across the levels, so a small float no longer starves the deepest level. Labels now say "exchange" instead of Neoxa.',
  },
  migrations: { up: async ({ effects }) => {}, down: IMPOSSIBLE },
})
