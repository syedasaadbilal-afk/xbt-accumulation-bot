import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'
export const v_0_1_11_0 = VersionInfo.of({
  version: '0.1.11:0',
  releaseNotes: {
    en_US:
      'Ladder uses only its share of the free BTC and splits it evenly across levels; labels say exchange.',
  },
  migrations: { up: async ({ effects }) => {}, down: IMPOSSIBLE },
})
