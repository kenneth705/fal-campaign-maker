import { beforeEach, describe, expect, it } from 'vitest'
import { MAX_VISIBLE_TOASTS, dismissToast, toast, useToastStore } from './Toast'

const toasts = () => useToastStore.getState().toasts

describe('toastStore', () => {
  beforeEach(() => useToastStore.getState().clear())

  it('pushes with defaults and returns the id', () => {
    const id = toast({ title: 'Rendered' })
    expect(toasts()).toMatchObject([{ id, tone: 'info', sticky: false, title: 'Rendered' }])
  })

  it('makes errors sticky by default but honors an explicit false', () => {
    toast({ title: 'Boom', tone: 'error' })
    toast({ title: 'Blip', tone: 'error', sticky: false })
    expect(toasts().map((t) => t.sticky)).toEqual([true, false])
  })

  it('keeps only the newest toasts once the stack is full', () => {
    for (let i = 0; i < MAX_VISIBLE_TOASTS + 2; i++) toast({ title: `t${i}` })
    expect(toasts()).toHaveLength(MAX_VISIBLE_TOASTS)
    expect(toasts().map((t) => t.title)).toEqual(['t2', 't3', 't4', 't5'])
  })

  it('dismisses by id and leaves the rest', () => {
    const first = toast({ title: 'one' })
    toast({ title: 'two' })
    dismissToast(first)
    expect(toasts().map((t) => t.title)).toEqual(['two'])
  })

  it('mints unique ids across pushes', () => {
    const ids = new Set([toast({ title: 'a' }), toast({ title: 'a' }), toast({ title: 'a' })])
    expect(ids.size).toBe(3)
  })
})
