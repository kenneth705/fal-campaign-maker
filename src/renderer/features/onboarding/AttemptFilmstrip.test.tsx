import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SheetAttempt } from '@shared/domain/onboarding'
import { AttemptFilmstrip, JudgeChip } from './AttemptFilmstrip'

afterEach(cleanup)

const attempt = (over: Partial<SheetAttempt> = {}): SheetAttempt => ({
  jobId: over.jobId ?? crypto.randomUUID(),
  revisionId: null,
  critique: null,
  judgementScore: null,
  at: '2026-08-26T12:00:00.000Z',
  ...over
})

describe('AttemptFilmstrip', () => {
  it('renders every attempt — rejects stay visible with their critiques', () => {
    render(
      <AttemptFilmstrip
        projectId="p"
        attempts={[
          attempt({ revisionId: 'r1', critique: 'jacket is red, brief says orange', judgementScore: 5 }),
          attempt({ revisionId: 'r2', judgementScore: 8 })
        ]}
        selected={1}
        onSelect={() => {}}
      />
    )
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.getByText('jacket is red, brief says orange')).toBeInTheDocument()
    expect(screen.getByText('VLM 5/10')).toBeInTheDocument()
    expect(screen.getByText('VLM 8/10')).toBeInTheDocument()
  })

  it('marks the selection and reports clicks; pixel-less attempts are not clickable', () => {
    const onSelect = vi.fn()
    render(
      <AttemptFilmstrip
        projectId="p"
        attempts={[attempt({ revisionId: 'r1' }), attempt()]}
        selected={0}
        onSelect={onSelect}
      />
    )
    const first = screen.getByRole('button', { name: 'Attempt 1' })
    const second = screen.getByRole('button', { name: 'Attempt 2' })
    expect(first).toHaveAttribute('aria-current', 'true')
    expect(second).toBeDisabled()
    fireEvent.click(first)
    expect(onSelect).toHaveBeenCalledWith(0)
  })

  it('renders nothing with no attempts', () => {
    const { container } = render(
      <AttemptFilmstrip projectId="p" attempts={[]} selected={0} onSelect={() => {}} />
    )
    expect(container).toBeEmptyDOMElement()
  })
})

describe('JudgeChip', () => {
  it('is advisory provenance: pass/fail/unjudged tones', () => {
    render(<JudgeChip score={9} />)
    render(<JudgeChip score={3} />)
    render(<JudgeChip score={null} />)
    expect(screen.getByText('VLM 9/10')).toBeInTheDocument()
    expect(screen.getByText('VLM 3/10')).toBeInTheDocument()
    expect(screen.getByText('unjudged')).toBeInTheDocument()
  })
})
