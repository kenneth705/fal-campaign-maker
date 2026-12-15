import type { DeliverableView } from '@shared/campaign/domain'
import { useDocument } from '../preview/useDocument'
import { ipc } from '../../../lib/ipc'
import { reportFailure } from '../lib/errors'

const pct = (n: number) => `${Math.round(n * 100)}%`

/** Technical details, hidden until asked for. */
export function InspectorDetails({
  projectId,
  deliverable: d
}: {
  projectId: string
  deliverable: DeliverableView
}) {
  const docState = useDocument(projectId, d.documentId, d.headRevision)
  const doc = docState.kind === 'ready' ? docState.fetched.doc : null
  const safe = doc?.output.safeArea

  return (
    <details className="border-t border-white/[0.06] pt-3 text-[11px] text-neutral-400">
      <summary className="cursor-pointer text-xs text-neutral-300">Details</summary>
      <dl className="mt-2 grid grid-cols-[7rem_1fr] gap-x-2 gap-y-1">
        <dt className="text-neutral-500">Document</dt>
        <dd className="font-meta break-all">{d.documentId}</dd>
        <dt className="text-neutral-500">Placement</dt>
        <dd>
          {d.platform} · {d.placement}
        </dd>
        <dt className="text-neutral-500">Layout family</dt>
        <dd>{doc?.layoutFamily ?? d.ratioClass}</dd>
        <dt className="text-neutral-500">Spec status</dt>
        <dd>{d.rulesStatus}</dd>
        <dt className="text-neutral-500">Spec source</dt>
        <dd>
          {d.sourceUrl ? (
            <button
              type="button"
              className="break-all text-left underline underline-offset-2 hover:text-white"
              onClick={() =>
                ipc
                  .openExternalUrl({ url: d.sourceUrl })
                  .catch((e: unknown) => reportFailure('That page could not be opened', e))
              }
            >
              {d.sourceUrl}
            </button>
          ) : (
            'Custom size (no platform spec)'
          )}
        </dd>
        {safe && (
          <>
            <dt className="text-neutral-500">Safe area</dt>
            <dd>
              top {pct(safe[0])} · right {pct(safe[1])} · bottom {pct(safe[2])} · left{' '}
              {pct(safe[3])}
            </dd>
          </>
        )}
      </dl>
      {doc && (
        <>
          <p className="mb-1 mt-3 text-neutral-500">Layers (top first)</p>
          <ol className="flex flex-col gap-0.5">
            {[...doc.layers].reverse().map((l) => (
              <li key={l.id} className="flex gap-2">
                <span className="flex-1 truncate text-neutral-300">{l.name}</span>
                <span>{l.role}</span>
                <span className="text-neutral-600">{l.kind}</span>
                {l.pinned && <span className="text-amber-300">pinned</span>}
                {!l.visible && <span className="text-neutral-600">hidden</span>}
              </li>
            ))}
          </ol>
          {doc.audio.length > 0 && (
            <>
              <p className="mb-1 mt-3 text-neutral-500">Sound</p>
              <ul className="flex flex-col gap-0.5">
                {doc.audio.map((a) => (
                  <li key={a.id} className="flex gap-2">
                    <span className="flex-1 truncate text-neutral-300">{a.name}</span>
                    <span>{a.role}</span>
                    <span>{a.muted ? 'muted' : `${a.gainDb} dB`}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </details>
  )
}
