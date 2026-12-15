import { defineConfig } from '@playwright/test'

/**
 * RF-EDIT W12b pixel-compare harness. On-demand only (NOT part of npm test):
 *
 *   1. Launch the app with CDP on :9222 — packaged:
 *      `open release/mac-arm64/fal\ Movie\ Maker.app --args --remote-debugging-port=9222`
 *      (or the dev sandbox via electron-vite with the same flag).
 *   2. `npm run test:pixels`               — compare against references
 *      `npm run test:pixels -- --update-snapshots` — rebaseline (review the diff!)
 *
 * The suite provisions its own fixture project ('W12B Pixel Fixture') through
 * IPC in whatever workspace the running app uses, opens it through the real
 * UI, seeks the compositor to fixed timestamps, and compares full-resolution
 * in-task captures against the checked-in reference PNGs. Running it SWITCHES
 * the app's open project — run it when nothing is generating.
 */
export default defineConfig({
  testDir: '.',
  timeout: 240_000,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  expect: {
    toMatchSnapshot: {
      // WebGPU rasterization differs slightly across driver versions — allow
      // a small ratio of differing pixels, not structural drift.
      maxDiffPixelRatio: 0.02
    }
  },
  snapshotPathTemplate: '{testDir}/__references__/{arg}{ext}'
})
