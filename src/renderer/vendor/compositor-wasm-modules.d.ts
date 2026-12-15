/** Ambient types for the FORKED compositor wasm's bundler-target glue at
 *  `vendor/compositor-wasm/` (built by `npm run build:wasm` from `rust/wasm`;
 *  wasm-pack ships types only for the top-level entry, and the engine imports
 *  the `_bg` glue directly so it can instantiate from inlined bytes).
 */
declare module '*compositor-wasm/opencut_wasm_bg.js' {
  export function __wbg_set_wasm(exports: unknown): void
  export function initializeGpu(): Promise<void>
  export function initCompositor(width: number, height: number): void
  export function resizeCompositor(width: number, height: number): void
  export function getCompositorCanvas(): HTMLCanvasElement
  export function renderFrame(frame: unknown): void
  export function uploadTexture(options: unknown): void
  export function releaseTexture(id: string): void
  export function getLastFrameProfile(): unknown
}

declare module '*.b64?raw' {
  const base64Text: string
  export default base64Text
}
