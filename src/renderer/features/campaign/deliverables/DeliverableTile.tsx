import type { MouseEvent } from 'react'
import { clsx } from 'clsx'
import type { DeliverableView } from '@shared/campaign/domain'
import { Thumbnail } from '../preview/Thumbnail'
import { deliverableStatus } from '../lib/status-labels'
import { StatusPill } from './StatusPill'
import { QcBadge, QcOverlay } from '../qc/QcBadge'
import { useDesign } from '../preview/useDesign'

export interface DeliverableTileProps {
  deliverable: DeliverableView
  selected: boolean
  focused: boolean
  onPick: (event: MouseEvent<HTMLButtonElement>) => void
  /** Open the WYSIWYG editor (HyperFrames design documents only). */
  onEdit?: () => void
}

export function DeliverableTile({
  deliverable: d,
  selected,
  focused,
  onPick,
  onEdit
}: DeliverableTileProps) {
  const status = deliverableStatus(d)
  const isDesign = useDesign(d.documentId, d.headRevision).kind === 'design'
  const qcNotRun = isDesign
  const editable = isDesign && !!onEdit
  return (
    <button
      type="button"
      onClick={onPick}
      onDoubleClick={editable ? () => onEdit!() : undefined}
      title={editable ? 'Double-click to edit' : undefined}
      data-testid="deliverable-tile"
      aria-pressed={selected}
      className={clsx(
        'glass-panel flex w-full flex-col gap-2 p-2 text-left transition-colors hover:bg-white/[0.06]',
        selected && 'border-accent/70 ring-1 ring-accent/50',
        focused && !selected && 'border-white/25'
      )}
    >
      <div className="flex h-44 items-center justify-center">
        <div
          className="relative flex h-full max-w-full items-center"
          style={{ aspectRatio: `${d.width} / ${d.height}`, maxHeight: '100%' }}
        >
          <Thumbnail
            documentId={d.documentId}
            revision={d.headRevision}
            width={d.width}
            height={d.height}
            alt={`${d.label} preview`}
            className="max-h-full"
          />
          <QcOverlay qc={d.qc} notRun={qcNotRun} />
        </div>
      </div>
      <div className="min-w-0 px-1">
        <p className="truncate text-xs font-medium text-neutral-100">{d.label}</p>
        <p className="flex flex-wrap items-center gap-x-1.5 text-[11px] text-neutral-500">
          <span>
            {d.width}×{d.height}
          </span>
          {d.kind === 'video' && <span>· {d.duration.toFixed(1)}s</span>}
          <span>· Version {d.creativeVersion}</span>
        </p>
        <div className="mt-1.5 flex items-center gap-1.5">
          <StatusPill status={status} />
          {d.status === 'stale' && d.staleReason && (
            <span className="truncate text-[10px] text-amber-300/80" title={d.staleReason}>
              {d.staleReason}
            </span>
          )}
        </div>
        <QcBadge qc={d.qc} notRun={qcNotRun} className="mt-1" />
      </div>
    </button>
  )
}
