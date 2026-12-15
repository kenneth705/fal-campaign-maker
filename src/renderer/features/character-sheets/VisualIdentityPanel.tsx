import { useEffect, useRef, useState } from 'react'
import type { VisualIdentityEvidence, VisualIdentityRoi } from '@shared/domain/visual-identity'
import { ipc } from '../../lib/ipc'
import { mediaUrl } from '../../lib/mediaUrl'

function RegionPicker({
  projectId,
  revisionId,
  label,
  roi,
  onChange
}: {
  projectId: string
  revisionId: string
  label: string
  roi: VisualIdentityRoi | null
  onChange: (roi: VisualIdentityRoi) => void
}) {
  const origin = useRef<{ x: number; y: number } | null>(null)
  return (
    <div className="min-w-0 flex-1">
      <p className="mb-1 text-xs text-neutral-300">{label} — drag around one subject or panel</p>
      <div
        className="relative touch-none overflow-hidden rounded bg-black"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId)
          const bounds = event.currentTarget.getBoundingClientRect()
          origin.current = {
            x: Math.max(0, Math.min(0.99, (event.clientX - bounds.left) / bounds.width)),
            y: Math.max(0, Math.min(0.99, (event.clientY - bounds.top) / bounds.height))
          }
        }}
        onPointerMove={(event) => {
          if (!origin.current) return
          const bounds = event.currentTarget.getBoundingClientRect()
          const x = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width))
          const y = Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height))
          const left = Math.min(x, origin.current.x),
            top = Math.min(y, origin.current.y)
          onChange({
            x: left,
            y: top,
            width: Math.max(0.01, Math.abs(x - origin.current.x)),
            height: Math.max(0.01, Math.abs(y - origin.current.y))
          })
        }}
        onPointerUp={() => {
          origin.current = null
        }}
        onPointerCancel={() => {
          origin.current = null
        }}
      >
        <img
          src={mediaUrl(projectId, revisionId)}
          alt={label}
          draggable={false}
          className="block w-full select-none"
        />
        {roi && (
          <div
            className="pointer-events-none absolute border-2 border-accent bg-accent/10"
            style={{
              left: `${roi.x * 100}%`,
              top: `${roi.y * 100}%`,
              width: `${roi.width * 100}%`,
              height: `${roi.height * 100}%`
            }}
          />
        )}
      </div>
      <button
        type="button"
        className="mt-1 text-[10px] text-neutral-400 underline"
        onClick={() => onChange({ x: 0, y: 0, width: 1, height: 1 })}
      >
        Use entire image (one subject only)
      </button>
    </div>
  )
}

export function VisualIdentityPanel({
  projectId,
  candidateRevisionId,
  referenceRevisionId
}: {
  projectId: string
  candidateRevisionId: string
  referenceRevisionId: string
}) {
  const [candidateRoi, setCandidateRoi] = useState<VisualIdentityRoi | null>(null)
  const [referenceRoi, setReferenceRoi] = useState<VisualIdentityRoi | null>(null)
  const [rendering, setRendering] = useState<'photoreal' | 'stylized'>('stylized')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [evidence, setEvidence] = useState<VisualIdentityEvidence[]>([])
  useEffect(() => {
    let active = true
    setCandidateRoi(null)
    setReferenceRoi(null)
    void ipc
      .listVisualIdentityReviews({ projectId })
      .then(({ reviews }) => {
        if (active)
          setEvidence(
            reviews.filter(
              (item) =>
                item.input.candidate.revisionId === candidateRevisionId &&
                item.input.reference.revisionId === referenceRevisionId
            )
          )
      })
      .catch((cause) => {
        if (active) setError((cause as Error).message)
      })
    return () => {
      active = false
    }
  }, [projectId, candidateRevisionId, referenceRevisionId])

  return (
    <details className="rounded border border-white/10 p-2 text-xs">
      <summary className="cursor-pointer text-neutral-300">Visual consistency · DINOv2</summary>
      <p className="my-2 text-neutral-400">
        Compare one sheet panel with the approved portrait. This is visual similarity evidence; it
        does not approve identity. SFace remains a separate face check.
      </p>
      <div className="flex items-start gap-3">
        <RegionPicker
          projectId={projectId}
          revisionId={candidateRevisionId}
          label="Sheet"
          roi={candidateRoi}
          onChange={setCandidateRoi}
        />
        <RegionPicker
          projectId={projectId}
          revisionId={referenceRevisionId}
          label="Approved portrait"
          roi={referenceRoi}
          onChange={setReferenceRoi}
        />
      </div>
      <div className="my-2 flex items-center gap-2">
        <select
          aria-label="Rendering style for visual evidence"
          value={rendering}
          onChange={(event) => setRendering(event.target.value as typeof rendering)}
          className="rounded bg-neutral-900 p-1"
        >
          <option value="stylized">Stylized — weak signal</option>
          <option value="photoreal">Photoreal</option>
        </select>
        <button
          type="button"
          disabled={busy || !candidateRoi || !referenceRoi}
          className="rounded border border-accent/40 px-2 py-1 disabled:opacity-40"
          onClick={() => {
            void (async () => {
              if (!candidateRoi || !referenceRoi) return
              setBusy(true)
              setError(null)
              try {
                const result = await ipc.compareVisualIdentity({
                  projectId,
                  rendering,
                  candidate: {
                    revisionId: candidateRevisionId,
                    roi: candidateRoi,
                    subjectCount: 2
                  },
                  reference: { revisionId: referenceRevisionId, roi: referenceRoi, subjectCount: 1 }
                })
                setEvidence((previous) => [result, ...previous])
              } catch (cause) {
                setError((cause as Error).message)
              } finally {
                setBusy(false)
              }
            })()
          }}
        >
          {busy ? 'Comparing locally…' : 'Compare selected regions'}
        </button>
      </div>
      {error && (
        <p role="alert" className="text-amber-300">
          {error}
        </p>
      )}
      {evidence.map((item) => (
        <details key={item.id} className="mt-2 rounded bg-black/20 p-2">
          <summary className="cursor-pointer">
            Cosine {item.cosineSimilarity.toFixed(3)} · advisory
            {item.weakSignal ? ' · weak stylized signal' : ''}
          </summary>
          <p className="mt-1 text-neutral-400">{item.notes.join(' ')}</p>
          <pre className="mt-1 overflow-auto whitespace-pre-wrap break-all text-[10px] text-neutral-500">
            {JSON.stringify(
              {
                candidate: item.input.candidate,
                reference: item.input.reference,
                model: item.model,
                modelSha256: item.modelSha256,
                createdAt: item.createdAt
              },
              null,
              2
            )}
          </pre>
        </details>
      ))}
    </details>
  )
}
