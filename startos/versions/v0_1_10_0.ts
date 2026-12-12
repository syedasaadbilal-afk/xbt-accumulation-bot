import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'
export const v_0_1_10_0 = VersionInfo.of({
  version: '0.1.10:0',
  releaseNotes: {
    en_US:
      'Optional wick ladder (second pot of post-only bids below the last closed candle, resets at the 4h close).',
  },
  migrations: { up: async ({ effects }) => {}, down: IMPOSSIBLE },
})
