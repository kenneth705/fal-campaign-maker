import { useSyncExternalStore } from 'react'

/**
 * Session-wide compositor availability (RF-EDIT W6 degraded-GPU handling).
 *
 * `failed` is sticky for the renderer session: a GPU that failed once keeps
 * every editor mount on the DOM engine (wasm.ts resets its own start promise,
 * so a full reload — not a remount — is the retry). No silent fallbacks
 * (spec §12): useTransport swaps engines off this state and PreviewPanel
 * shows the degraded banner while the compositor is wanted but unavailable.
 */
export type CompositorSupportStatus = 'untested' | 'ok' | 'failed'

function initialStatus(): CompositorSupportStatus {
  return typeof navigator !== 'undefined' && 'gpu' in navigator ? 'untested' : 'failed'
}

let status: CompositorSupportStatus = initialStatus()
let reason: string | null =
  status === 'failed' ? 'WebGPU is not available in this environment' : null
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

export function compositorSupportStatus(): CompositorSupportStatus {
  return status
}

export function compositorFailureReason(): string | null {
  return reason
}

export function markCompositorOk(): void {
  if (status === 'ok') return
  status = 'ok'
  reason = null
  notify()
}

export function markCompositorFailed(cause: unknown): void {
  if (status === 'failed') return
  status = 'failed'
  reason = cause instanceof Error ? cause.message : String(cause)
  notify()
}

export function subscribeCompositorSupport(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// W6 cutover (2026-08-20) made the compositor the DEFAULT engine with a
// one-release localStorage escape hatch (`falmm.compositorEngine=0`); the
// hatch was dropped when W9 shipped, and the DOM fallback engine itself was
// deleted at W12b — 'failed' now means the preview/export are explicitly
// unavailable (loud state in PreviewPanel/ExportDialog, spec §12).

export function useCompositorSupport(): CompositorSupportStatus {
  return useSyncExternalStore(subscribeCompositorSupport, compositorSupportStatus)
}

/** Test-only: restore the module's load-time state. */
export function __resetCompositorSupportForTests(): void {
  status = initialStatus()
  reason = status === 'failed' ? 'WebGPU is not available in this environment' : null
}

/** Test-only: force a status regardless of the environment probe. */
export function __setCompositorSupportForTests(next: CompositorSupportStatus): void {
  status = next
  reason = next === 'failed' ? 'forced by test' : null
}
