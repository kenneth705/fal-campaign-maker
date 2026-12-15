// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest'
import { HF_BRIDGE_JS, parentMsg, parseBridgeMessage } from './hf-bridge'

describe('bridge message validation (parent side)', () => {
  it('accepts well-formed bridge messages', () => {
    expect(parseBridgeMessage({ source: 'cm-bridge', type: 'text-commit', layerId: 'headline', text: 'Hi' })).toEqual({
      source: 'cm-bridge',
      type: 'text-commit',
      layerId: 'headline',
      text: 'Hi'
    })
    const layout = parseBridgeMessage({
      source: 'cm-bridge',
      type: 'layout',
      width: 1080,
      height: 1080,
      layers: [{ id: 'cta', role: 'cta', kind: 'text', x: 1, y: 2, w: 3, h: 4, visible: false, overflow: true }]
    })
    expect(layout?.type).toBe('layout')
  })
  it('rejects spoofed / malformed messages', () => {
    expect(parseBridgeMessage({ source: 'hf-preview', type: 'select', layerId: 'cta' })).toBeNull()
    expect(parseBridgeMessage({ source: 'cm-bridge', type: 'select', layerId: '<img onerror>' })).toBeNull()
    expect(parseBridgeMessage({ source: 'cm-bridge', type: 'text-commit', layerId: 'cta', text: 'x'.repeat(2001) })).toBeNull()
    expect(parseBridgeMessage({ source: 'cm-bridge', type: 'layout', width: Infinity, height: 1, layers: [] })).toBeNull()
    expect(parseBridgeMessage('select')).toBeNull()
  })
})

describe('in-frame bridge', () => {
  const posted: Array<Record<string, unknown>> = []
  const send = (data: unknown, source: unknown = window.parent) =>
    window.dispatchEvent(new MessageEvent('message', { data, source: source as Window }))

  beforeAll(() => {
    document.body.innerHTML = `
      <div id="root" style="width:1080px;height:1080px">
        <div id="L-headline" class="clip L" data-layer-id="headline" data-layer-role="headline" data-layer-kind="text" style="left:6%;top:60%">
          <div id="C-headline" class="C">Video at the speed\nof thought.</div>
        </div>
        <div id="L-logo" class="clip L" data-layer-id="logo" data-layer-role="logo" data-layer-kind="image" style="visibility:hidden"><img id="C-logo" class="C" /></div>
      </div>`
    // jsdom: window.parent === window. Capture what the bridge posts.
    window.postMessage = ((msg: Record<string, unknown>) => posted.push(msg)) as typeof window.postMessage
    new Function(HF_BRIDGE_JS)()
  })

  it('applies a transient preview box and restores it', () => {
    send(parentMsg.previewBox('headline', { x: 12, y: 30, w: 50, h: 10 }))
    const el = document.getElementById('L-headline')!
    expect(el.style.left).toBe('12%')
    expect(el.style.width).toBe('50%')
    send(parentMsg.previewBox('headline', null))
    expect(el.style.left).toBe('')
  })

  it('ignores messages not from the parent and invalid values', () => {
    const el = document.getElementById('L-headline')!
    send(parentMsg.previewBox('headline', { x: 1, y: 1, w: 1, h: 1 }), null)
    expect(el.style.left).toBe('')
    send({ source: 'cm-parent', type: 'preview-box', layerId: 'headline', box: { x: 'url(x)', y: 1, w: 1, h: 1 } })
    expect(el.style.left).toBe('')
    send(parentMsg.previewStyle('headline', { color: 'red;background:url(x)' }))
    expect(document.getElementById('C-headline')!.style.color).toBe('')
    send(parentMsg.previewStyle('headline', { color: '#ff0000', fontSize: 8 }))
    expect(document.getElementById('C-headline')!.style.color).toBe('rgb(255, 0, 0)')
  })

  it('edits text inline: Shift+Enter is a new line, Enter commits the plain text', () => {
    posted.length = 0
    send(parentMsg.editMode(true))
    send(parentMsg.editText('headline'))
    const c = document.getElementById('C-headline')!
    expect(c.getAttribute('contenteditable')).toBeTruthy()
    c.textContent = 'Faster\nthan thought.'
    c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(c.hasAttribute('contenteditable')).toBe(false)
    expect(posted).toContainEqual({ source: 'cm-bridge', type: 'text-commit', layerId: 'headline', text: 'Faster\nthan thought.' })
  })

  it('Escape cancels and restores the original text', () => {
    posted.length = 0
    send(parentMsg.editText('headline'))
    const c = document.getElementById('C-headline')!
    c.textContent = 'oops'
    c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(c.textContent).toBe('Faster\nthan thought.')
    expect(posted).toContainEqual({ source: 'cm-bridge', type: 'text-cancel', layerId: 'headline' })
  })

  it('reports visibility per layer and text for text layers', async () => {
    posted.length = 0
    send(parentMsg.requestLayout())
    await new Promise((r) => setTimeout(r, 80))
    const layout = posted.find((m) => m['type'] === 'layout') as { layers: Array<{ id: string; visible: boolean; text?: string }> }
    expect(layout).toBeTruthy()
    expect(layout.layers.find((l) => l.id === 'logo')?.visible).toBe(false)
    expect(layout.layers.find((l) => l.id === 'headline')?.text).toBe('Faster\nthan thought.')
    expect(parseBridgeMessage(layout)).not.toBeNull()
  })
})
