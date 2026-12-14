import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'
export const current = VersionInfo.of({
  version: '0.1.13:0',
  releaseNotes: {
    en_US:
      'New option "Budget follows the wallet": the budget is taken from the BTC actually on the exchange (plus what was already spent), so deposits are used straight away and split 60/40 between DCA and the wick ladder, and withdrawals shrink the budget. If the balance cannot be read, the bot skips that tick instead of using a stale budget. Off by default.',
  },
  migrations: { up: async ({ effects }) => {}, down: IMPOSSIBLE },
})
