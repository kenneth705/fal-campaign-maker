import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QcBadge, QcOverlay } from './QcBadge'

const base = { score: 8, issues: [], revision: 2, fixedCount: 0, pending: false }

describe('QC badge', () => {
  it('shows a checking overlay only while the head revision is pending', () => {
    const { rerender, container } = render(<QcOverlay qc={{ ...base, verdict: 'pass', pending: true }} />)
    expect(screen.getByText('Checking legibility…')).toBeTruthy()
    rerender(<QcOverlay qc={{ ...base, verdict: 'pass' }} />)
    expect(container.textContent).toBe('')
  })

  it('labels verdicts as advisory', () => {
    const { rerender } = render(<QcBadge qc={{ ...base, verdict: 'pass' }} />)
    expect(screen.getByText('QC ✓ legible').closest('span')!.getAttribute('title')).toMatch(/Advisory/)
    rerender(<QcBadge qc={{ ...base, verdict: 'pass', fixedCount: 2 }} />)
    expect(screen.getByText('QC fixed 2 issues')).toBeTruthy()
    rerender(
      <QcBadge
        qc={{
          ...base,
          verdict: 'needs-attention',
          issues: [
            { layer: 'dust', problem: 'cluttered', detail: 'busy corner', severity: 'minor' },
            { layer: 'subhead', problem: 'low-contrast', detail: 'white on cream', severity: 'blocking' }
          ]
        }}
      />
    )
    expect(screen.getByText(/needs attention — white on cream/)).toBeTruthy()
  })
})
