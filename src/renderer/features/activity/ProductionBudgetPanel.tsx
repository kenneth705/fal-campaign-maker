import { useEffect, useState } from 'react'
import type { ProductionBudgetSnapshot } from '@shared/domain/production-budget'
import { ipc } from '../../lib/ipc'
import { Button } from '../../ui/kit'

export function ProductionBudgetPanel() {
  const [budget, setBudget] = useState<ProductionBudgetSnapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    const refresh = () =>
      void ipc
        .getProductionBudget({})
        .then(({ budget }) => {
          if (active) setBudget(budget)
        })
        .catch((failure: Error) => {
          if (active) setError(failure.message)
        })
    refresh()
    const timer = window.setInterval(refresh, 5000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [])
  if (!budget)
    return error ? (
      <p role="alert" className="text-xs text-amber-300">
        Budget unavailable: {error}
      </p>
    ) : null
  const reconcile = async () => {
    setBusy(true)
    setError(null)
    try {
      setBudget((await ipc.reconcileProductionBudget({ campaignId: budget.campaignId })).budget)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="mb-3 rounded border border-white/10 p-3 text-xs">
      <div className="flex items-center justify-between gap-3">
        <strong>Production budget</strong>
        <span>{budget.enabled ? budget.phase : 'Inactive'}</span>
      </div>
      <p className="mt-1 text-neutral-300">
        ${budget.committedUsd.toFixed(2)} spent or reserved · ${budget.remainingUsd.toFixed(2)}{' '}
        remaining of ${budget.capUsd.toFixed(2)}
      </p>
      <progress
        className="my-2 h-1 w-full"
        value={budget.committedUsd}
        max={budget.capUsd}
        aria-label="Spent or reserved"
      />
      <p className="text-neutral-500">
        Reservations remain held until provider billing confirms the final charge. Current phase: $
        {budget.phaseRemainingUsd.toFixed(2)} available.
      </p>
      <div className="mt-2">
        <Button size="sm" busy={busy} onClick={() => void reconcile()}>
          Refresh billed costs
        </Button>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-amber-300">
          {error}
        </p>
      )}
      <details className="mt-2">
        <summary className="cursor-pointer">Requests ({budget.reservations.length})</summary>
        {budget.reservations.map((request) => (
          <p key={request.id} className="mt-1 break-all text-neutral-400">
            {request.endpointId} · {request.status} · $
            {(request.actualUsd ?? request.reservedUsd).toFixed(4)}
          </p>
        ))}
      </details>
    </section>
  )
}
