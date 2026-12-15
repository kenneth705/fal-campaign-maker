import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ChatThread, type ChatThreadMessage } from './ChatThread'

afterEach(cleanup)

// jsdom has no Element.scrollTo; the transcript pane auto-scrolls on every render.
Object.defineProperty(Element.prototype, 'scrollTo', { value: () => {}, writable: true })

const MESSAGES: ChatThreadMessage[] = [
  { role: 'assistant', text: 'What **genre** is this film?', at: '2026-08-26T12:00:00.000Z' },
  { role: 'user', text: 'Neo-noir.', at: '2026-08-26T12:01:00.000Z' }
]

function renderThread(overrides: Partial<Parameters<typeof ChatThread>[0]> = {}) {
  const onSend = vi.fn()
  render(
    <ChatThread
      messages={MESSAGES}
      busy={false}
      onSend={onSend}
      placeholder="Say something"
      inputLabel="Interview reply"
      {...overrides}
    />
  )
  return { onSend }
}

describe('ChatThread', () => {
  it('renders both roles, with Markdown applied to assistant turns only', () => {
    renderThread()
    expect(screen.getByText('genre')).toBeInTheDocument() // **genre** → <strong>
    expect(screen.getByText('Neo-noir.')).toBeInTheDocument()
  })

  it('sends trimmed text on Enter and clears the composer', () => {
    const { onSend } = renderThread()
    const input = screen.getByLabelText('Interview reply')
    fireEvent.change(input, { target: { value: '  Rabbit is the hero  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSend).toHaveBeenCalledWith('Rabbit is the hero')
    expect(input).toHaveValue('')
  })

  it('Shift+Enter does not send', () => {
    const { onSend } = renderThread()
    const input = screen.getByLabelText('Interview reply')
    fireEvent.change(input, { target: { value: 'line one' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(onSend).not.toHaveBeenCalled()
    expect(input).toHaveValue('line one')
  })

  it('while busy: shows the thinking row, disables send, and Enter keeps the draft', () => {
    const { onSend } = renderThread({ busy: true })
    expect(screen.getByText('thinking…')).toBeInTheDocument()
    expect(screen.getByLabelText('Send')).toBeDisabled()
    const input = screen.getByLabelText('Interview reply')
    fireEvent.change(input, { target: { value: 'queued thought' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
    expect(input).toHaveValue('queued thought')
  })

  it('empty or whitespace-only drafts never send', () => {
    const { onSend } = renderThread()
    const input = screen.getByLabelText('Interview reply')
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Send')).toBeDisabled()
  })
})
