import { describe, expect, it } from 'vitest'
import { initialKeys, keyBetween, keysBetween } from './order-key'

describe('fractional order keys', () => {
  it('generates initial and evenly distributed keys in lexical order', () => {
    const keys = initialKeys(25)
    expect(keys).toHaveLength(25)
    expect([...keys].sort()).toEqual(keys)
    expect(new Set(keys).size).toBe(keys.length)

    const inserted = keysBetween(keys[5] as string, keys[6] as string, 20)
    expect([...inserted].sort()).toEqual(inserted)
    expect(inserted.every((key) => key > (keys[5] as string) && key < (keys[6] as string))).toBe(
      true
    )
  })

  it('accepts plain base-62 bounds in addition to generated canonical keys', () => {
    expect(keyBetween('a', 'b')).toSatisfy((key: string) => key > 'a' && key < 'b')
    expect(keyBetween(null, 'a')).toSatisfy((key: string) => key < 'a')
    expect(keyBetween('z', null)).toSatisfy((key: string) => key > 'z')
  })

  it('keeps 10,000 sequential inserts at one position correctly ordered and short', () => {
    const keys: string[] = []
    for (let index = 0; index < 10_000; index += 1) {
      keys.unshift(keyBetween(null, keys[0] ?? null))
    }

    expect([...keys].sort()).toEqual(keys)
    expect(new Set(keys).size).toBe(keys.length)
    expect(Math.max(...keys.map((key) => key.length))).toBeLessThan(10)
  })

  it('supports interleaved inserts and preserves insertion intent under sorting', () => {
    const entries: Array<{ id: number; key: string }> = []
    let seed = 0x12345678
    const random = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x1_0000_0000
    }

    for (let id = 0; id < 2_000; id += 1) {
      const position = Math.floor(random() * (entries.length + 1))
      const key = keyBetween(entries[position - 1]?.key ?? null, entries[position]?.key ?? null)
      entries.splice(position, 0, { id, key })
    }

    const intendedIds = entries.map(({ id }) => id)
    const lexicallySortedIds = [...entries]
      .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
      .map(({ id }) => id)
    expect(lexicallySortedIds).toEqual(intendedIds)
  })
})
