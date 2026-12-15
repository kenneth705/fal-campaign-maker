import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * RF-EDIT W4 freshness pin: the base64 sidecar the engine actually loads
 * (Vite blocks .wasm imports; see preview-engine/wasm.ts) must be the exact
 * bytes of the vendored wasm-pack build. `npm run build:wasm` regenerates
 * both — a mismatch means someone rebuilt the crate without the sidecar.
 */
const VENDOR_DIR = join(__dirname, '../../src/renderer/vendor/compositor-wasm')

describe('vendored compositor wasm', () => {
  it('the .b64 sidecar matches the built .wasm byte-for-byte', () => {
    const wasm = readFileSync(join(VENDOR_DIR, 'opencut_wasm_bg.wasm'))
    const sidecar = Buffer.from(
      readFileSync(join(VENDOR_DIR, 'opencut_wasm_bg.b64'), 'utf8').trim(),
      'base64'
    )
    const hash = (buffer: Buffer): string => createHash('sha256').update(buffer).digest('hex')
    expect(sidecar.length).toBe(wasm.length)
    expect(hash(sidecar)).toBe(hash(wasm))
  })

  it('wasm-pack did not reintroduce its out-dir .gitignore (vendor must commit)', () => {
    expect(() => readFileSync(join(VENDOR_DIR, '.gitignore'))).toThrow()
  })
})
