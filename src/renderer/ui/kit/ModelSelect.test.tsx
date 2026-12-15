import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ModelSelect, sortModelOptions } from './ModelSelect'

// vitest runs without globals, so RTL's auto-cleanup never registers itself
afterEach(cleanup)

const FAMILIES = [
  { id: 'c', name: 'Seedance 2.5' },
  { id: 'a', name: 'kling 3', favorite: true },
  { id: 'b', name: 'Minimax H3' },
  { id: 'd', name: 'Aleph', favorite: true }
]

describe('sortModelOptions', () => {
  it('puts favourites first, then sorts alphabetically within each group', () => {
    expect(sortModelOptions(FAMILIES).map((f) => f.name)).toEqual([
      'Aleph',
      'kling 3',
      'Minimax H3',
      'Seedance 2.5'
    ])
  })

  it('does not mutate the input', () => {
    const input = [...FAMILIES]
    sortModelOptions(input)
    expect(input.map((f) => f.id)).toEqual(['c', 'a', 'b', 'd'])
  })
})

describe('ModelSelect', () => {
  it('renders the inherit option first and in sorted order after it', () => {
    render(
      <ModelSelect
        families={FAMILIES}
        value={null}
        onChange={() => {}}
        aria-label="Video model"
        inheritLabel="Inherit — Kling 3 (from Act 2)"
      />
    )
    const options = screen.getAllByRole('option').map((o) => o.textContent)
    expect(options).toEqual([
      'Inherit — Kling 3 (from Act 2)',
      'Aleph',
      'kling 3',
      'Minimax H3',
      'Seedance 2.5'
    ])
  })

  it('falls back to the neutral inherit wording', () => {
    render(<ModelSelect families={[]} value={null} onChange={() => {}} aria-label="Model" />)
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Project default')
  })

  it('reports null when the inherit option is chosen', () => {
    const onChange = vi.fn()
    render(
      <ModelSelect families={FAMILIES} value="b" onChange={onChange} aria-label="Video model" />
    )
    const select = screen.getByLabelText('Video model')
    fireEvent.change(select, { target: { value: '' } })
    expect(onChange).toHaveBeenCalledWith(null)
    fireEvent.change(select, { target: { value: 'c' } })
    expect(onChange).toHaveBeenLastCalledWith('c')
  })
})
