import { useEffect, useState } from 'react'
import type { ProductionOperation } from '@shared/domain/production-operations'
import { ipc } from '../../lib/ipc'
import { mediaUrl } from '../../lib/mediaUrl'

/** Durable direct-work history, shared by onboarding and Activity. */
export function SheetOperationsPanel({
  projectId,
  targetId,
  refreshToken
}: {
  projectId: string
  targetId?: string
  refreshToken?: string
}) {
  const [operations, setOperations] = useState<ProductionOperation[]>([])
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    const refresh = async () => {
      try {
        const response = await ipc.listProductionOperations({ projectId })
        if (!active) return
        setOperations(response.operations.filter((item) => !targetId || item.targetId === targetId))
        setError(null)
      } catch (cause) {
        if (active) setError((cause as Error).message)
      }
    }
    void refresh()
    const timer = setInterval(() => {
      void refresh()
    }, 5000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [projectId, targetId, refreshToken])

  if (error)
    return (
      <p role="alert" className="text-xs text-amber-300">
        Production history unavailable: {error}
      </p>
    )
  if (!operations.length) return null
  return (
    <details className="rounded border border-white/10 p-2 text-xs">
      <summary className="cursor-pointer text-neutral-300">
        Production history ({operations.length})
      </summary>
      <ol className="mt-2 space-y-2">
        {operations.map((operation) => {
          const revisionId = operation.result['revisionId'] ?? operation.result['latestRevisionId']
          return (
            <li key={operation.id} className="rounded bg-black/20 p-2">
              <p className="text-neutral-200">
                {operation.kind.replaceAll('-', ' ')} · {operation.status}
                {operation.result['approved'] === true ? ' · Human approved' : ''}
              </p>
              <p className="text-neutral-500">{new Date(operation.updatedAt).toLocaleString()}</p>
              {operation.error && <p className="mt-1 text-amber-300">{operation.error}</p>}
              {typeof revisionId === 'string' && operation.kind.startsWith('character-sheet') && (
                <details className="mt-1">
                  <summary className="cursor-pointer text-accent">View saved image</summary>
                  <img
                    src={mediaUrl(projectId, revisionId)}
                    alt="Saved character sheet"
                    loading="lazy"
                    className="mt-2 max-h-96 object-contain"
                  />
                </details>
              )}
              <details className="mt-1 text-neutral-400">
                <summary className="cursor-pointer">Inputs and result</summary>
                <pre className="mt-1 max-h-52 overflow-auto whitespace-pre-wrap break-all text-[10px]">
                  {JSON.stringify({ input: operation.input, result: operation.result }, null, 2)}
                </pre>
              </details>
            </li>
          )
        })}
      </ol>
    </details>
  )
}
