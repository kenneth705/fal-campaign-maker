/**
 * Loader for the FORKED compositor wasm (rust/ → vendored pkg, RF-EDIT W4).
 *
 * Loading recipe proven by the W0 spike (gate B, packaged app): Vite intercepts
 * `.wasm` imports and `?inline` does not work, so the bytes ship as a base64
 * sidecar imported `?raw` and are instantiated manually against the
 * bundler-target glue module. fetch() cannot read file:// in the packaged
 * build — inlining can't break.
 */
import * as bindings from '../../../vendor/compositor-wasm/opencut_wasm_bg.js'
import wasmBase64 from '../../../vendor/compositor-wasm/opencut_wasm_bg.b64?raw'

export { bindings }

let startPromise: Promise<void> | null = null

function decodeWasmBytes(): Uint8Array {
  const binary = atob(wasmBase64.trim())
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * Instantiate the wasm module (once) and initialize the GPU device (WebGPU,
 * WebGL2 fallback inside the gpu crate). Idempotent; safe to race.
 */
export function ensureCompositorWasm(): Promise<void> {
  if (!startPromise) {
    startPromise = (async () => {
      const { instance } = (await WebAssembly.instantiate(decodeWasmBytes(), {
        './opencut_wasm_bg.js': bindings as unknown as Record<string, never>
      })) as unknown as WebAssembly.WebAssemblyInstantiatedSource
      bindings.__wbg_set_wasm(instance.exports)
      ;(instance.exports as { __wbindgen_start: () => void }).__wbindgen_start()
      await bindings.initializeGpu()
    })().catch((error) => {
      // Loud reset: a failed GPU init may be transient (device loss) — the next
      // attach retries instead of caching the rejection forever.
      startPromise = null
      throw error
    })
  }
  return startPromise
}
