import { afterEach, describe, expect, it } from 'vitest'
import { keyboardTargetOwnsEvent } from './keyboardTarget'
afterEach(() => {
  document.body.innerHTML = ''
})
function owns(html: string, key = 'z', options: KeyboardEventInit = {}): boolean {
  document.body.innerHTML = html
  const target = document.querySelector('[data-target]')!
  const event = new KeyboardEvent('keydown', { key, bubbles: true, ...options })
  let result = false
  target.addEventListener('keydown', () => {
    result = keyboardTargetOwnsEvent(event)
  })
  target.dispatchEvent(event)
  return result
}
describe('native keyboard ownership', () => {
  it('preserves nested contenteditable and combobox undo', () => {
    expect(owns('<div contenteditable="true"><span data-target>text</span></div>')).toBe(true)
    expect(owns('<div role="combobox"><span data-target>choice</span></div>')).toBe(true)
  })
  it('ignores IME composition and already handled events', () => {
    expect(owns('<div data-target></div>', 'z', { isComposing: true })).toBe(true)
    const event = new KeyboardEvent('keydown', { cancelable: true })
    event.preventDefault()
    expect(keyboardTargetOwnsEvent(event)).toBe(true)
  })
  it('blocks shortcuts behind a newly opened modal even before focus moves', () => {
    expect(
      owns(
        '<button data-target>Export</button><div role="dialog" aria-modal="true"></div>',
        'Delete'
      )
    ).toBe(true)
  })
  it('lets a toolbar button retain activation without swallowing editor letters', () => {
    expect(owns('<button data-target>Play</button>', ' ')).toBe(true)
    expect(owns('<button data-target>Play</button>', 'j')).toBe(false)
  })
})
