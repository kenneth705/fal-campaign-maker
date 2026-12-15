let owner: object | null = null

/** The WASM compositor has one global canvas and texture registry. */
export function acquireCompositorLease(next: object): () => void {
  if (owner)
    throw new Error(
      'Another preview or export is using the compositor. Close it before opening this preview.'
    )
  owner = next
  let released = false
  return () => {
    if (released) return
    released = true
    if (owner === next) owner = null
  }
}
