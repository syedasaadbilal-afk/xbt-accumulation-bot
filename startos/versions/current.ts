import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'
export const current = VersionInfo.of({
  version: '0.1.14:0',
  releaseNotes: {
    en_US:
      'New option "Join liquidity walls" (in the Wick ladder card, off by default): the DCA bid and each ladder level rest one tick above a real wall of bids (a single bid of at least 0.1 XBT and at least 10x the median bid) instead of at the best bid. The DCA bid falls back to the best bid if no wall sits within 1% of it; each ladder level snaps to a wall within 0.5% of its target. Never above the best bid; still post-only.',
  },
  migrations: { up: async ({ effects }) => {}, down: IMPOSSIBLE },
})
