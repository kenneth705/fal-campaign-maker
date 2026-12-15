import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { STAGE_ORDER, StageRail, railState } from './StageRail'

afterEach(cleanup)

describe('railState', () => {
  it('marks the cursor current, earlier stages done, later ones upcoming', () => {
    expect(railState('voices', 'voices', [])).toBe('current')
    expect(railState('interview', 'voices', [])).toBe('done')
    expect(railState('characters', 'voices', [])).toBe('done')
    expect(railState('locations', 'voices', [])).toBe('upcoming')
    expect(railState('props', 'voices', [])).toBe('upcoming')
    expect(railState('breakdown', 'voices', [])).toBe('upcoming')
  })

  it('skipped wins over done behind the cursor, never ahead of it', () => {
    expect(railState('characters', 'locations', ['characters'])).toBe('skipped')
    // A stage listed as skipped but at/ahead of the cursor renders by position.
    expect(railState('locations', 'locations', ['locations'])).toBe('current')
    expect(railState('props', 'locations', ['props'])).toBe('upcoming')
    expect(railState('breakdown', 'locations', ['breakdown'])).toBe('upcoming')
  })

  it('covers every stage of the order', () => {
    for (const stage of STAGE_ORDER) {
      expect(['done', 'current', 'upcoming', 'skipped']).toContain(
        railState(stage, 'voices', ['characters'])
      )
    }
  })
})

describe('StageRail', () => {
  it('lets the user jump back to done/skipped stages only', () => {
    const onSelect = vi.fn()
    render(
      <StageRail current="locations" skipped={['voices']} onSelect={onSelect} trailing={null} />
    )

    fireEvent.click(screen.getByRole('button', { name: /Interview/ }))
    expect(onSelect).toHaveBeenCalledWith('interview')

    fireEvent.click(screen.getByRole('button', { name: /Voices/ }))
    expect(onSelect).toHaveBeenCalledWith('voices')

    // Upcoming (Script) and current (Locations) are not navigable.
    onSelect.mockClear()
    fireEvent.click(screen.getByRole('button', { name: /Script/ }))
    fireEvent.click(screen.getByRole('button', { name: /Locations/ }))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('marks the current stage for assistive tech and renders the trailing slot', () => {
    render(
      <StageRail
        current="characters"
        skipped={[]}
        onSelect={() => {}}
        trailing={<span>quick path</span>}
      />
    )
    expect(screen.getByRole('button', { name: /Cast/ })).toHaveAttribute('aria-current', 'step')
    expect(screen.getByText('quick path')).toBeInTheDocument()
  })
})
