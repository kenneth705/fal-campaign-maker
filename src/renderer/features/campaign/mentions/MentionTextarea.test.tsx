import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { CampaignAsset } from '@shared/ipc/schema/campaign'
import { MentionChips, MentionTextarea } from './MentionTextarea'

afterEach(cleanup)

const asset = (assetId: string, name: string, role: string, mediaKind: 'image' | 'video' = 'image'): CampaignAsset => ({
  assetId, name, role, mediaKind, source: 'import', revisionId: `${assetId}-r`, width: 1024, height: 1024, durationSec: mediaKind === 'video' ? 12 : null,
  url: `falmm-media://media/p/${assetId}-r`, libraryRevisionId: null, provenance: ''
})
const ASSETS = [asset('a1', 'Logo_july', 'logo'), asset('a2', 'PopperLeft', 'character'), asset('a3', 'take_01', 'footage', 'video')]

function Harness({ onKeyDown }: { onKeyDown?: () => void }) {
  const [value, setValue] = useState('')
  return (
    <>
      <MentionTextarea aria-label="Art direction" value={value} onValueChange={setValue} assets={ASSETS} projectId="p" onKeyDown={onKeyDown} />
      <output data-testid="value">{value}</output>
      <MentionChips text={value} assets={ASSETS} projectId="p" />
    </>
  )
}

const type = (el: HTMLTextAreaElement, value: string) => {
  fireEvent.change(el, { target: { value, selectionStart: value.length, selectionEnd: value.length } })
}

describe('MentionTextarea', () => {
  it('opens the asset list on #, filters as you type, and inserts the token with Enter', () => {
    const parentKeys = vi.fn()
    render(<Harness onKeyDown={parentKeys} />)
    const field = screen.getByLabelText('Art direction') as HTMLTextAreaElement
    type(field, 'Show #')
    expect(screen.getAllByRole('option')).toHaveLength(3)
    type(field, 'Show #pop')
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(1)
    expect(options[0]).toHaveTextContent('#PopperLeft')
    expect(options[0]).toHaveTextContent(/character/i)
    fireEvent.keyDown(field, { key: 'Enter' })
    // Enter picked the suggestion; it did not reach the parent (e.g. chat send).
    expect(parentKeys).not.toHaveBeenCalled()
    expect(screen.getByTestId('value')).toHaveTextContent('Show #PopperLeft')
    expect(screen.queryByRole('listbox')).toBeNull()
    // The referenced asset shows as a chip.
    expect(screen.getByLabelText('Referenced assets')).toHaveTextContent('#PopperLeft')
  })

  it('moves with arrow keys, inserts on click, and closes with Escape', () => {
    render(<Harness />)
    const field = screen.getByLabelText('Art direction') as HTMLTextAreaElement
    type(field, 'Use #')
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    type(field, 'Use #')
    // Re-opened only after a new # (same one stays dismissed).
    expect(screen.queryByRole('listbox')).toBeNull()
    type(field, 'Use # and #lo')
    fireEvent.mouseDown(screen.getByRole('option', { name: /Logo_july/ }))
    expect(screen.getByTestId('value')).toHaveTextContent('Use # and #Logo_july')
  })

  it('does not flag a token that is still being typed', () => {
    render(<MentionChips text="put #Pop" assets={ASSETS} projectId="p" />)
    expect(screen.queryByLabelText('Referenced assets')).toBeNull()
  })

  it('flags tokens that are not campaign assets', () => {
    render(<MentionChips text="Put #Nobody top right with #take_01" assets={ASSETS} projectId="p" />)
    const chips = screen.getByLabelText('Referenced assets')
    expect(chips).toHaveTextContent('#take_01')
    expect(chips).toHaveTextContent('#Nobody isn’t one of this campaign’s assets')
  })
})
