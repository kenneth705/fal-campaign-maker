import { useEffect, useState } from 'react'
import { Button } from '../../ui/kit'
import {
  loadProductionReadiness,
  productionReadiness,
  type ReadinessRow
} from './productionReadiness'

export function ProductionReadinessPanel({ projectId }: { projectId: string }) {
  const [rows, setRows] = useState<ReadinessRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [checkedAt, setCheckedAt] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setBusy(true)
    setError(null)
    void loadProductionReadiness(projectId)
      .then((data) => {
        if (!live) return
        setRows(productionReadiness(data))
        setCheckedAt(new Date().toLocaleTimeString())
      })
      .catch((failure: unknown) => {
        if (live) setError(failure instanceof Error ? failure.message : String(failure))
      })
      .finally(() => {
        if (live) setBusy(false)
      })
    return () => {
      live = false
    }
  }, [projectId, refresh])
  return (
    <section
      aria-label="Production readiness"
      className="space-y-2 rounded border border-white/10 p-3"
    >
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium text-neutral-200">Production readiness</h3>
        <Button
          size="sm"
          busy={busy}
          disabled={busy}
          onClick={() => setRefresh((value) => value + 1)}
        >
          Refresh status
        </Button>
      </div>
      <p className="text-[11px] text-neutral-500">
        Saved project state{checkedAt ? ` · checked ${checkedAt}` : ''}. Save Film edits before
        refreshing. Counts do not certify visual or audio quality.
      </p>
      {error && (
        <p role="alert" className="text-xs text-amber-300">
          Status could not be refreshed: {error}
        </p>
      )}
      {!rows.length && busy && (
        <p className="text-xs text-neutral-400">Reading saved production state…</p>
      )}
      {rows.map((row) => (
        <details key={row.id} className="rounded bg-black/20 p-2" open={row.blockers.length > 0}>
          <summary className="cursor-pointer text-xs text-neutral-200">
            {row.label} · {row.count}
          </summary>
          {row.blockers.length > 0 && (
            <ul className="mt-2 list-inside list-disc text-xs text-amber-300">
              {row.blockers.map((blocker) => (
                <li key={blocker}>{blocker}</li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-xs text-neutral-400">Next: {row.next}</p>
        </details>
      ))}
    </section>
  )
}
