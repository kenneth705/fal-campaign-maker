import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { InlineEdit } from './InlineEdit'

afterEach(cleanup)

describe('InlineEdit', () => {
  it('opens on double-click, saves on Enter and shows the edit optimistically', async () => {
    const onCommit = vi.fn(async () => true)
    render(<InlineEdit label="Headline" value="Fast — really fast" onCommit={onCommit} />)
    const display = screen.getByTitle('Double-click to edit')
    fireEvent.doubleClick(display)
    const field = screen.getByLabelText('Headline')
    fireEvent.change(field, { target: { value: 'Fast really fast' } })
    await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }) })
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith('Fast really fast')
    expect(screen.getByText('Fast really fast')).toBeInTheDocument()
  })

  it('cancels on Escape without saving, and a no-op edit saves nothing', async () => {
    const onCommit = vi.fn(async () => true)
    render(<InlineEdit label="Voiceover" multiline value="Line one" onCommit={onCommit} />)
    fireEvent.doubleClick(screen.getByText('Line one'))
    const field = screen.getByLabelText('Voiceover')
    fireEvent.change(field, { target: { value: 'Changed' } })
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.getByText('Line one')).toBeInTheDocument()
    fireEvent.doubleClick(screen.getByText('Line one'))
    await act(async () => { fireEvent.blur(screen.getByLabelText('Voiceover')) })
    expect(onCommit).not.toHaveBeenCalled()
  })

  it('multi-line: Enter is a newline, Cmd+Enter saves; reverts if the save fails', async () => {
    const onCommit = vi.fn(async () => false)
    render(<InlineEdit label="Idea" multiline value="Old idea" onCommit={onCommit} />)
    fireEvent.doubleClick(screen.getByText('Old idea'))
    const field = screen.getByLabelText('Idea')
    fireEvent.change(field, { target: { value: 'New\nidea' } })
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(onCommit).not.toHaveBeenCalled()
    await act(async () => { fireEvent.keyDown(field, { key: 'Enter', metaKey: true }) })
    expect(onCommit).toHaveBeenCalledWith('New\nidea')
    expect(screen.getByText('Old idea')).toBeInTheDocument()
  })

  it('is read-only when disabled', () => {
    render(<InlineEdit label="Title" value="Title" onCommit={vi.fn()} disabled />)
    fireEvent.doubleClick(screen.getByText('Title'))
    expect(screen.queryByRole('textbox')).toBeNull()
  })
})
