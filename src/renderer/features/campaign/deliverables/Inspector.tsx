import { useMemo, useState } from 'react'
import { CheckCircle2, Pencil, RefreshCw, Undo2, X } from 'lucide-react'
import type { DeliverableView } from '@shared/campaign/domain'
import { Button, IconButton, Select } from '../../../ui/kit'
import { useCampaignStore } from '../campaignStore'
import { Thumbnail } from '../preview/Thumbnail'
import { DocumentPreview } from '../preview/DocumentPreview'
import { deliverableStatus } from '../lib/status-labels'
import { lastChangeFor } from '../lib/change-sets'
import { StatusPill } from './StatusPill'
import { ManualControls } from './ManualControls'
import { InspectorDetails } from './InspectorDetails'
import { useDesign } from '../preview/useDesign'

export interface InspectorProps {
  projectId: string
  deliverable: DeliverableView
  onClose: () => void
  onRefresh: () => void
  refreshing: boolean
  /** Open the WYSIWYG editor on this deliverable (HyperFrames design documents). */
  onEdit?: () => void
}

export function Inspector({
  projectId,
  deliverable: d,
  onClose,
  onRefresh,
  refreshing,
  onEdit
}: InspectorProps) {
  const isDesign = useDesign(d.documentId, d.headRevision, projectId).kind === 'design'
  const approve = useCampaignStore((s) => s.approve)
  const undo = useCampaignStore((s) => s.undo)
  const changeSets = useCampaignStore((s) => s.state?.changeSets)
  const [approving, setApproving] = useState(false)
  const [compareRev, setCompareRev] = useState<number | null>(null)
  const status = deliverableStatus(d)
  const lastChange = useMemo(() => lastChangeFor(changeSets ?? [], d.id), [changeSets, d.id])
  const earlier = useMemo(
    () => Array.from({ length: Math.max(0, d.headRevision - 1) }, (_, i) => i + 1).reverse(),
    [d.headRevision]
  )
  const approvedAtHead = d.approvedRevision === d.headRevision && d.status !== 'stale'
  const comparing = compareRev !== null && compareRev < d.headRevision

  const doApprove = async () => {
    setApproving(true)
    await approve('deliverable', d.documentId, d.headRevision)
    setApproving(false)
  }

  return (
    <aside
      className="sticky top-0 flex max-h-[calc(100vh-8rem)] w-96 shrink-0 flex-col gap-4 overflow-y-auto border-l border-white/[0.06] bg-surface/40 p-4"
      aria-label={`${d.label} details`}
    >
      <header className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-medium text-white">{d.label}</h3>
          <p className="text-xs text-neutral-500">
            {d.width}×{d.height}
            {d.kind === 'video' ? ` · ${d.duration.toFixed(1)}s` : ''} · Version {d.creativeVersion}{' '}
            · r{d.headRevision}
          </p>
          <StatusPill status={status} className="mt-1.5" />
        </div>
        <IconButton
          label="Close details"
          size="sm"
          icon={<X size={14} aria-hidden />}
          onClick={onClose}
        />
      </header>

      {d.status === 'stale' && (
        <div className="rounded-md border border-amber-400/30 bg-amber-400/10 p-3 text-xs text-amber-200">
          <p>{d.staleReason ?? 'Something this was made from has changed.'}</p>
          <Button
            size="sm"
            className="mt-2"
            icon={<RefreshCw size={12} aria-hidden />}
            busy={refreshing}
            onClick={onRefresh}
          >
            Refresh from approved master
          </Button>
        </div>
      )}

      {compareRev !== null && comparing ? (
        <div className="grid grid-cols-2 gap-2">
          <figure className="flex flex-col gap-1">
            <Thumbnail
              documentId={d.documentId}
              revision={compareRev}
              width={d.width}
              height={d.height}
              alt={`Revision ${compareRev}`}
            />
            <figcaption className="text-center text-[11px] text-neutral-400">
              Before · r{compareRev}
            </figcaption>
          </figure>
          <figure className="flex flex-col gap-1">
            <Thumbnail
              documentId={d.documentId}
              revision={d.headRevision}
              width={d.width}
              height={d.height}
              alt={`Revision ${d.headRevision}`}
            />
            <figcaption className="text-center text-[11px] text-neutral-400">
              Now · r{d.headRevision}
            </figcaption>
          </figure>
        </div>
      ) : d.kind === 'video' ? (
        <DocumentPreview
          projectId={projectId}
          documentId={d.documentId}
          revision={d.headRevision}
          width={d.width}
          height={d.height}
          video
          alt={`${d.label} preview`}
        />
      ) : (
        <Thumbnail
          documentId={d.documentId}
          revision={d.headRevision}
          width={d.width}
          height={d.height}
          alt={`${d.label} preview`}
        />
      )}

      <label className="flex items-center gap-2 text-xs text-neutral-400">
        Compare with
        <Select
          className="w-auto py-1 text-xs"
          value={compareRev === null ? '' : String(compareRev)}
          disabled={earlier.length === 0}
          onChange={(e) => setCompareRev(e.target.value ? Number(e.target.value) : null)}
        >
          <option value="">
            {earlier.length === 0 ? 'No earlier versions' : 'Nothing (show current)'}
          </option>
          {earlier.map((r) => (
            <option key={r} value={r}>
              r{r}
              {r === d.approvedRevision ? ' (approved)' : ''}
            </option>
          ))}
        </Select>
      </label>

      <div className="flex flex-col gap-2">
        {approvedAtHead ? (
          <p className="flex items-center gap-1.5 text-xs text-neutral-300">
            <CheckCircle2 size={13} aria-hidden /> You approved r{d.approvedRevision}.
          </p>
        ) : (
          <Button
            variant="primary"
            busy={approving}
            disabled={d.status === 'failed'}
            onClick={() => void doApprove()}
          >
            Approve r{d.headRevision}
          </Button>
        )}
        {isDesign && onEdit && (
          <Button
            icon={<Pencil size={13} aria-hidden />}
            onClick={onEdit}
            data-testid="deliverable-edit"
            title="Retype, move, resize, restyle and retime this size only"
          >
            Edit
          </Button>
        )}
        {lastChange && (
          <Button
            icon={<Undo2 size={13} aria-hidden />}
            onClick={() => void undo(lastChange.id)}
            title={lastChange.request}
          >
            Undo last change
            {lastChange.targetIds.length > 1 ? ` (affects ${lastChange.targetIds.length})` : ''}
          </Button>
        )}
      </div>

      <ManualControls projectId={projectId} deliverable={d} />
      <InspectorDetails projectId={projectId} deliverable={d} />
    </aside>
  )
}
