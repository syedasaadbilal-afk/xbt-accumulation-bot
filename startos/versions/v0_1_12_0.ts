import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'
export const v_0_1_12_0 = VersionInfo.of({
  version: '0.1.12:0',
  releaseNotes: {
    en_US:
      'Filled-quantity fix for NonKYC orders; optional wick ladder.',
  },
  migrations: { up: async ({ effects }) => {}, down: IMPOSSIBLE },
})
