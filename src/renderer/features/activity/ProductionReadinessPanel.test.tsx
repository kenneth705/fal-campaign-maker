import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
const api = vi.hoisted(() => ({ loadProductionReadiness: vi.fn(), productionReadiness: vi.fn() }))
vi.mock('./productionReadiness', () => api)
import { ProductionReadinessPanel } from './ProductionReadinessPanel'
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

describe('production readiness status', () => {
  it('shows failed reads as unavailable and refreshes explicit blockers without starting work', async () => {
    api.loadProductionReadiness
      .mockRejectedValueOnce(new Error('Project data unavailable'))
      .mockResolvedValue({ saved: true })
    api.productionReadiness.mockReturnValue([
      {
        id: 'sheets',
        label: 'Character sheets',
        count: '0/1 judged and human approved · 1 available',
        blockers: ['1 unjudged sheets'],
        next: 'Use Judge and Approve sheet.'
      }
    ])
    render(<ProductionReadinessPanel projectId="project" />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Project data unavailable')
    expect(screen.queryByText(/0\/1 judged/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }))
    expect(await screen.findByText('1 unjudged sheets')).toBeInTheDocument()
    expect(screen.getByText('Next: Use Judge and Approve sheet.')).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Refresh status' })).toBeEnabled()
    )
    expect(api.loadProductionReadiness).toHaveBeenCalledTimes(2)
  })
})
