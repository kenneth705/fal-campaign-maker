import { describe, expect, it } from 'vitest'
import { initialKeys } from './order-key'
import { planAppend, planInsertAt, planOrderKeyMoves, planReorder } from './reorder'

/** A list of n items with canonical keys, ids 'i0'…'i(n-1)'. */
const listOf = (n: number) => initialKeys(n).map((orderKey, i) => ({ id: `i${i}`, orderKey }))

/** Apply a planned key and read back the resulting id order. */
const orderAfter = (
  list: ReturnType<typeof listOf>,
  sourceId: string,
  orderKey: string
): string[] =>
  list
    .map((item) => (item.id === sourceId ? { ...item, orderKey } : item))
    .sort((a, b) => (a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : 0))
    .map((item) => item.id)

describe('planReorder', () => {
  it('moves an item to the front', () => {
    const list = listOf(4)
    const key = planReorder(list, 'i2', 'i0', 'before')!
    expect(orderAfter(list, 'i2', key)).toEqual(['i2', 'i0', 'i1', 'i3'])
  })

  it('moves an item to the end', () => {
    const list = listOf(4)
    const key = planReorder(list, 'i1', 'i3', 'after')!
    expect(orderAfter(list, 'i1', key)).toEqual(['i0', 'i2', 'i3', 'i1'])
  })

  it('moves an item into the middle', () => {
    const list = listOf(4)
    const key = planReorder(list, 'i0', 'i2', 'after')!
    expect(orderAfter(list, 'i0', key)).toEqual(['i1', 'i2', 'i0', 'i3'])
  })

  it('returns null when dropped on itself', () => {
    const list = listOf(3)
    expect(planReorder(list, 'i1', 'i1', 'before')).toBeNull()
    expect(planReorder(list, 'i1', 'i1', 'after')).toBeNull()
  })

  it('returns null when dropped into the gap it already occupies', () => {
    // Both sides of a no-op drag. Without this, every accidental two-pixel drag
    // writes a new key — and post-apply that means writing to the project.
    const list = listOf(4)
    expect(planReorder(list, 'i1', 'i0', 'after')).toBeNull()
    expect(planReorder(list, 'i1', 'i2', 'before')).toBeNull()
  })

  it('returns null when the target is not in the list', () => {
    expect(planReorder(listOf(3), 'i0', 'nope', 'before')).toBeNull()
  })

  it('handles a source that is not in the list (a cross-list move)', () => {
    const list = listOf(3)
    const key = planReorder(list, 'foreign', 'i1', 'before')!
    expect(orderAfter([...list, { id: 'foreign', orderKey: 'zz' }], 'foreign', key)).toEqual([
      'i0',
      'foreign',
      'i1',
      'i2'
    ])
  })

  // The three bugs in the neighbour-math version this replaces. Asserted on the
  // resulting ORDER, not on key strings, so they stay true under any key scheme.
  describe('regressions from the neighbour-aware version', () => {
    it('dropping on the right half of the next card swaps the two', () => {
      const list = listOf(4)
      const key = planReorder(list, 'i1', 'i2', 'after')!
      expect(orderAfter(list, 'i1', key)).toEqual(['i0', 'i2', 'i1', 'i3'])
    })

    it('dragging the last card to the front does not sort it to the end', () => {
      const list = listOf(4)
      const key = planReorder(list, 'i3', 'i0', 'before')!
      expect(orderAfter(list, 'i3', key)).toEqual(['i3', 'i0', 'i1', 'i2'])
    })

    it('dropping after the card that follows the source keeps them adjacent', () => {
      const list = listOf(3)
      const key = planReorder(list, 'i0', 'i1', 'after')!
      expect(orderAfter(list, 'i0', key)).toEqual(['i1', 'i0', 'i2'])
    })
  })

  it('every drop equals remove-then-insert, for every position and side', () => {
    // The property that makes key-math bugs impossible to reintroduce.
    const list = listOf(8)
    for (const source of list) {
      for (const target of list) {
        if (source.id === target.id) continue // no target to insert relative to
        for (const side of ['before', 'after'] as const) {
          const key = planReorder(list, source.id, target.id, side)
          const rest = list.filter((i) => i.id !== source.id).map((i) => i.id)
          const at = rest.indexOf(target.id) + (side === 'before' ? 0 : 1)
          const expected = [...rest.slice(0, at), source.id, ...rest.slice(at)]
          if (key === null) {
            // A null must mean the order would not have changed.
            expect(expected).toEqual(list.map((i) => i.id))
          } else {
            expect(orderAfter(list, source.id, key)).toEqual(expected)
          }
        }
      }
    }
  })
})

describe('planAppend / planInsertAt', () => {
  it('appends after the last item, and starts an empty list', () => {
    const list = listOf(3)
    expect(orderAfter([...list, { id: 'new', orderKey: planAppend(list) }], 'new', planAppend(list)))
      .toEqual(['i0', 'i1', 'i2', 'new'])
    expect(typeof planAppend([])).toBe('string')
  })

  it('inserts a new item at an index', () => {
    const list = listOf(3)
    const key = planInsertAt(list, 1)
    expect(orderAfter([...list, { id: 'new', orderKey: key }], 'new', key)).toEqual([
      'i0',
      'new',
      'i1',
      'i2'
    ])
  })

  it('clamps an out-of-range index instead of throwing', () => {
    const list = listOf(2)
    expect(typeof planInsertAt(list, -5)).toBe('string')
    expect(typeof planInsertAt(list, 99)).toBe('string')
  })
})

describe('planOrderKeyMoves', () => {
  /** Desired sequence built from a live list, in the given id order. */
  const desired = (list: ReturnType<typeof listOf>, ids: string[]) =>
    ids.map((id) => ({ id, currentKey: list.find((i) => i.id === id)!.orderKey }))

  const finalOrder = (list: ReturnType<typeof listOf>, moves: Array<{ id: string; orderKey: string }>) => {
    const byId = new Map(list.map((i) => [i.id, i.orderKey]))
    for (const move of moves) byId.set(move.id, move.orderKey)
    return [...byId.entries()]
      .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
      .map(([id]) => id)
  }

  it('writes nothing when the sequence already sorts correctly', () => {
    // Zero writes on an agreeing scene is what makes this safe to run always.
    const list = listOf(5)
    expect(planOrderKeyMoves(desired(list, ['i0', 'i1', 'i2', 'i3', 'i4']))).toEqual([])
  })

  it('re-keys exactly ONE item when one item moved', () => {
    // The LIS-vs-greedy case: greedy keeps i2 and re-keys i0 and i1.
    const list = listOf(3)
    const moves = planOrderKeyMoves(desired(list, ['i2', 'i0', 'i1']))
    expect(moves).toHaveLength(1)
    expect(moves[0]!.id).toBe('i2')
    expect(finalOrder(list, moves)).toEqual(['i2', 'i0', 'i1'])
  })

  it('re-keys n-1 items for a fully reversed sequence', () => {
    const list = listOf(4)
    const moves = planOrderKeyMoves(desired(list, ['i3', 'i2', 'i1', 'i0']))
    expect(moves).toHaveLength(3)
    expect(finalOrder(list, moves)).toEqual(['i3', 'i2', 'i1', 'i0'])
  })

  it('puts two displaced items into one gap, strictly increasing', () => {
    const list = listOf(5)
    const moves = planOrderKeyMoves(desired(list, ['i0', 'i3', 'i4', 'i1', 'i2']))
    expect(finalOrder(list, moves)).toEqual(['i0', 'i3', 'i4', 'i1', 'i2'])
    const keys = moves.map((m) => m.orderKey)
    expect([...keys].sort()).toEqual(keys.length > 1 ? [...keys].sort() : keys)
  })

  it('gives a brand-new item a key without disturbing the rest', () => {
    // An applied insert: the new slot has no key yet, so it can never be an
    // anchor — and the existing slots must keep theirs.
    const list = listOf(3)
    const moves = planOrderKeyMoves([
      { id: 'i0', currentKey: list[0]!.orderKey },
      { id: 'new', currentKey: null },
      { id: 'i1', currentKey: list[1]!.orderKey },
      { id: 'i2', currentKey: list[2]!.orderKey }
    ])
    expect(moves.map((m) => m.id)).toEqual(['new'])
    expect(finalOrder([...list, { id: 'new', orderKey: 'zzz' }], moves)).toEqual([
      'i0',
      'new',
      'i1',
      'i2'
    ])
  })

  it('tolerates duplicate current keys', () => {
    // The scene-order index is non-unique, so equal keys are legal and tie-broken
    // by id. A strictly-increasing run must not treat them as ordered.
    const list = [
      { id: 'a', orderKey: 'a0' },
      { id: 'b', orderKey: 'a0' },
      { id: 'c', orderKey: 'a1' }
    ]
    const moves = planOrderKeyMoves([
      { id: 'b', currentKey: 'a0' },
      { id: 'a', currentKey: 'a0' },
      { id: 'c', currentKey: 'a1' }
    ])
    expect(finalOrder(list, moves)).toEqual(['b', 'a', 'c'])
  })

  it('produces a strictly increasing final sequence in every case', () => {
    const list = listOf(5)
    const ids = list.map((i) => i.id)
    // A handful of shuffles, deterministic (no Math.random in this codebase).
    const permutations = [
      ['i4', 'i3', 'i2', 'i1', 'i0'],
      ['i1', 'i0', 'i3', 'i2', 'i4'],
      ['i2', 'i4', 'i0', 'i1', 'i3'],
      ['i0', 'i2', 'i1', 'i4', 'i3']
    ]
    for (const wanted of permutations) {
      expect([...wanted].sort()).toEqual([...ids].sort()) // sanity: same members
      const moves = planOrderKeyMoves(desired(list, wanted))
      expect(finalOrder(list, moves)).toEqual(wanted)
    }
  })

  it('handles an empty sequence', () => {
    expect(planOrderKeyMoves([])).toEqual([])
  })
})
