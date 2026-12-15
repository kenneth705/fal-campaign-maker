import { keyBetween, keysBetween } from './order-key'

// Reordering, as two pure functions.
//
// The trap this file exists to contain: a storyboard DRAFT clip's order key and
// its materialized project SLOT's order key are independent sequences. Apply
// mints fresh keys for the slots, so the two only happen to sort alike. Copying
// a draft key onto a slot mirrors a number that means nothing, and the
// divergence is silent — no error, and the assembled timeline keeps the old
// order. So: `planReorder` computes a key within ONE list, and the slot side
// always feeds `planOrderKeyMoves` the LIVE slot keys.

interface Ordered {
  id: string
  orderKey: string
}

/**
 * The order key that puts `sourceId` before/after `targetId` in `list`.
 *
 * Returns null when the drop is a no-op — dropped on itself, or into the gap it
 * already occupies. Callers must treat null as "do nothing at all": minting a
 * key for a two-pixel drag would write to the database (and, post-apply, to the
 * user's project) for a gesture that changed nothing.
 *
 * Computed as "remove the source, then insert at index", which is what makes the
 * edge cases disappear instead of needing special cases. The neighbour-aware
 * version this replaces got three of them wrong: it looked two items back only
 * on the `before` branch, fell through to a front-sorting null on `after`, and
 * appended to the end whenever the item after the target was the source itself.
 */
export function planReorder(
  list: readonly Ordered[],
  sourceId: string,
  targetId: string,
  side: 'before' | 'after'
): string | null {
  if (sourceId === targetId) return null
  const rest = list.filter((item) => item.id !== sourceId)
  const targetIndex = rest.findIndex((item) => item.id === targetId)
  if (targetIndex < 0) return null
  const insertAt = side === 'before' ? targetIndex : targetIndex + 1

  const from = list.findIndex((item) => item.id === sourceId)
  // Already there. `insertAt` indexes `rest`, and removing the source shifts
  // everything after it left by one — so the gap the source originally occupied
  // is `from` in rest-coordinates too, and that single index is the whole no-op
  // condition. (Comparing against `from + 1` as well swallows the real move of
  // hopping the source over its immediate neighbour.)
  if (from >= 0 && insertAt === from) return null

  return keyBetween(rest[insertAt - 1]?.orderKey ?? null, rest[insertAt]?.orderKey ?? null)
}

/** The key that appends to the end of `list` (or starts it). */
export function planAppend(list: readonly Ordered[]): string {
  return keyBetween(list.at(-1)?.orderKey ?? null, null)
}

/**
 * The key that inserts a NEW item at `index` in `list` (0 = front, length = end).
 * For an item that is not yet in the list, so there is no no-op case.
 */
export function planInsertAt(list: readonly Ordered[], index: number): string {
  const at = Math.max(0, Math.min(index, list.length))
  return keyBetween(list[at - 1]?.orderKey ?? null, list[at]?.orderKey ?? null)
}

/** An item in a desired sequence, with the key it currently holds (null = new). */
export interface DesiredItem {
  id: string
  currentKey: string | null
}

/**
 * The minimum set of re-keys that makes `desired` sort in the order given.
 *
 * Keeps the longest strictly-increasing run of existing keys and re-keys only
 * what is left, so one dragged card produces one move rather than renumbering
 * the scene. Greedy left-to-right gets this wrong in a way that matters: for
 * desired [c3, c1, c2] it keeps c3 and re-keys BOTH c1 and c2, where the user's
 * gesture was a single move of c3.
 *
 * Returns [] when `desired` already sorts correctly and nothing is new — which
 * is what makes this safe to run on every structural command, and doubles as the
 * repair path for orders that have already diverged.
 */
export function planOrderKeyMoves(desired: readonly DesiredItem[]): Array<{
  id: string
  orderKey: string
}> {
  if (desired.length === 0) return []

  const keptIndices = longestIncreasingRun(desired)
  const kept = new Set(keptIndices)
  const moves: Array<{ id: string; orderKey: string }> = []

  // Walk the gaps between kept anchors, re-keying each run in one shot so several
  // displaced items landing in the same gap come out strictly increasing.
  let cursor = 0
  for (const anchorIndex of [...keptIndices, desired.length]) {
    const runLength = anchorIndex - cursor
    if (runLength > 0) {
      const lowerBound = previousKeptKey(desired, kept, cursor)
      const upperBound = anchorIndex < desired.length ? desired[anchorIndex]!.currentKey : null
      const keys = keysBetween(lowerBound, upperBound, runLength)
      for (let offset = 0; offset < runLength; offset += 1) {
        moves.push({ id: desired[cursor + offset]!.id, orderKey: keys[offset]! })
      }
    }
    cursor = anchorIndex + 1
  }
  return moves
}

/** The key of the nearest kept item before `index`, or null if there is none. */
function previousKeptKey(
  desired: readonly DesiredItem[],
  kept: ReadonlySet<number>,
  index: number
): string | null {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (kept.has(i)) return desired[i]!.currentKey
  }
  return null
}

/**
 * Indices of the longest strictly-increasing subsequence of existing keys, in
 * order. Items with no key yet (a brand-new slot) are never anchors — they have
 * nothing to keep. O(n log n); n is a scene's clip count.
 */
function longestIncreasingRun(desired: readonly DesiredItem[]): number[] {
  const candidates: number[] = [] // index in `desired` of each pile's smallest tail
  const previous = new Array<number>(desired.length).fill(-1)

  for (let i = 0; i < desired.length; i += 1) {
    const key = desired[i]!.currentKey
    if (key === null) continue
    // Rightmost pile whose tail key is < this key.
    let low = 0
    let high = candidates.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (desired[candidates[mid]!]!.currentKey! < key) low = mid + 1
      else high = mid
    }
    previous[i] = low > 0 ? candidates[low - 1]! : -1
    candidates[low] = i
  }

  const result: number[] = []
  let at = candidates.at(-1) ?? -1
  while (at >= 0) {
    result.push(at)
    at = previous[at]!
  }
  return result.reverse()
}
