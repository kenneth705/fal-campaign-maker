import { useMemo, useState } from 'react'
import { CheckCircle2, Loader2, Pencil, RotateCcw, Sparkles } from 'lucide-react'
import type { DeliverableView } from '@shared/campaign/domain'
import type { CampaignAsset, CampaignJob } from '@shared/ipc/schema/campaign'
import { Button, EmptyState } from '../../../ui/kit'
import { useCampaignStore } from '../campaignStore'
import { DocumentPreview } from '../preview/DocumentPreview'
import { useDesign } from '../preview/useDesign'
import { deliverableStatus } from '../lib/status-labels'
import { isJobActive, jobStateLabel } from '../lib/jobs'
import { masterSubject } from '../lib/masters'
import { StatusPill } from '../deliverables/StatusPill'
import { QcBadge, QcOverlay } from '../qc/QcBadge'
import { DesignEditor } from '../editor/DesignEditor'

const EMPTY_D: DeliverableView[] = []
const EMPTY_J: CampaignJob[] = []
const EMPTY_A: CampaignAsset[] = []

function MasterCard({ projectId, master }: { projectId: string; master: DeliverableView }) {
  const approve = useCampaignStore((s) => s.approve)
  const [approving, setApproving] = useState(false)
  const status = deliverableStatus(master)
  const isVideo = master.kind === 'video'
  // HyperFrames design masters are not machine-checked yet: QC shows "not run".
  const isDesign = useDesign(master.documentId, master.headRevision, projectId).kind === 'design'
  const qcNotRun = isDesign
  const [editing, setEditing] = useState(false)
  const alreadyApproved =
    master.approvedRevision === master.headRevision && master.status !== 'stale'

  const doApprove = async () => {
    setApproving(true)
    await approve(masterSubject(master), master.documentId, master.headRevision)
    setApproving(false)
  }

  return (
    <article
      className="glass-panel flex flex-col gap-3 p-4"
      aria-label={isVideo ? 'Master motion' : 'Master still'}
    >
      <header className="flex items-center gap-2">
        <h3 className="text-sm font-medium text-white">
          {isVideo ? 'Master motion' : 'Master still'}
        </h3>
        <span className="text-xs text-neutral-500">
          {master.width}×{master.height}
          {isVideo ? ` · ${master.duration.toFixed(1)}s` : ''} · r{master.headRevision}
        </span>
        <StatusPill status={status} className="ml-auto" />
        {isDesign && (
          <Button
            size="sm"
            variant="outline"
            icon={<Pencil size={12} aria-hidden />}
            onClick={() => setEditing(true)}
            title="Retype, move, resize, restyle and retime this master"
          >
            Edit
          </Button>
        )}
      </header>
      <div
        className={isDesign ? 'group relative mx-auto w-full max-w-md cursor-pointer' : 'relative mx-auto w-full max-w-md'}
        onDoubleClick={isDesign ? () => setEditing(true) : undefined}
        title={isDesign ? 'Double-click to edit' : undefined}
        data-testid="master-preview"
      >
        <DocumentPreview
          projectId={projectId}
          documentId={master.documentId}
          revision={master.headRevision}
          width={master.width}
          height={master.height}
          video={isVideo}
          alt={isVideo ? 'Master motion' : 'Master still'}
        />
        <QcOverlay qc={master.qc} notRun={qcNotRun} />
        {isDesign && (
          <span className="pointer-events-none absolute right-2 top-2 rounded-full bg-black/70 px-2 py-0.5 text-[10px] text-neutral-200 opacity-0 transition-opacity group-hover:opacity-100">
            Double-click to edit
          </span>
        )}
      </div>
      {editing && <DesignEditor projectId={projectId} masterId={master.id} onClose={() => setEditing(false)} />}
      <QcBadge qc={master.qc} notRun={qcNotRun} className="self-start" />
      {alreadyApproved ? (
        <p className="flex items-center gap-1.5 text-xs text-neutral-300">
          <CheckCircle2 size={13} aria-hidden /> You approved r{master.approvedRevision}.
        </p>
      ) : (
        <div className="flex flex-col gap-1">
          <Button
            variant="primary"
            busy={approving}
            disabled={master.status === 'failed'}
            onClick={() => void doApprove()}
          >
            Approve {isVideo ? 'motion' : 'still'} r{master.headRevision}
          </Button>
          <p className="text-[11px] text-neutral-500">
            Approves exactly this version. Any later change will need approving again.
          </p>
        </div>
      )}
    </article>
  )
}

export function MastersPane({ projectId }: { projectId: string }) {
  const deliverables = useCampaignStore((s) => s.state?.deliverables ?? EMPTY_D)
  const jobs = useCampaignStore((s) => s.state?.jobs ?? EMPTY_J)
  const assets = useCampaignStore((s) => s.state?.assets ?? EMPTY_A)
  const concepts = useCampaignStore((s) => s.state?.concepts)
  const produceMasters = useCampaignStore((s) => s.produceMasters)
  const setActiveStage = useCampaignStore((s) => s.setActiveStage)
  // Long agent work (e.g. the ~1 min design call) runs before any job exists.
  const serverBusy = useCampaignStore((s) => s.state?.busy ?? null)
  const [starting, setStarting] = useState(false)

  const masters = useMemo(() => deliverables.filter((d) => d.isMaster), [deliverables])
  const activeJobs = useMemo(() => jobs.filter(isJobActive), [jobs])
  const selected = concepts?.find((c) => c.status === 'selected')
  const working = starting || serverBusy !== null || activeJobs.length > 0

  const start = async () => {
    if (!selected) return
    setStarting(true)
    await produceMasters(selected.id)
    setStarting(false)
  }

  const remake = async () => {
    if (!selected) return
    const ok = window.confirm(
      `Remake the masters from “${selected.title}” with the current brief and art direction?\n\nThis generates new imagery, video and sound. The current masters stay in the history.`
    )
    if (!ok) return
    setStarting(true)
    await produceMasters(selected.id, true)
    setStarting(false)
  }

  return (
    <div className="flex flex-col gap-4 p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-medium text-white">Masters</h2>
          <p className="text-xs text-neutral-500">
            The polished hero still{masters.some((m) => m.kind === 'video') ? ' and motion' : ''}.
            Every size is adapted from these once you approve them.
          </p>
        </div>
        {masters.length > 0 && selected && (
          <Button
            variant="outline"
            icon={<RotateCcw size={14} aria-hidden />}
            busy={starting || serverBusy !== null || activeJobs.length > 0}
            onClick={() => void remake()}
            title="Generate new masters from the selected concept with the current brief and art direction"
          >
            Remake masters
          </Button>
        )}
      </div>

      {masters.length === 0 ? (
        <div className="glass-panel">
          {selected ? (
            <EmptyState
              icon={<Sparkles size={28} aria-hidden />}
              title={working ? `Making “${selected.title}”…` : `Ready to make “${selected.title}”`}
              description={
                working
                  ? 'The design comes first (about a minute), then imagery, H3 Max footage, voiceover and music. Each step is listed below; the masters appear here as soon as they are built — usually 2–4 minutes.'
                  : 'This generates the master still, plus motion and sound if the campaign has video.'
              }
              action={{
                label: 'Make the master',
                onClick: () => void start(),
                busy: starting || serverBusy !== null || activeJobs.length > 0
              }}
            />
          ) : (
            <EmptyState
              icon={<Sparkles size={28} aria-hidden />}
              title="Choose a concept first"
              action={{ label: 'Go to concepts', onClick: () => setActiveStage('concepts') }}
            />
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {masters.map((m) => (
            <MasterCard key={m.id} projectId={projectId} master={m} />
          ))}
        </div>
      )}

      {(activeJobs.length > 0 || serverBusy !== null) && (
        <section className="glass-panel p-4" aria-label="In progress">
          <h3 className="mb-2 text-xs font-medium text-neutral-400">In progress</h3>
          <ul className="flex flex-col gap-1.5">
            {serverBusy !== null && (
              <li className="flex items-center gap-2 text-xs text-neutral-200">
                <Loader2 size={11} className="animate-spin" aria-hidden />
                {serverBusy}
              </li>
            )}
            {activeJobs.map((j) => (
              <li key={j.id} className="flex items-center gap-2 text-xs text-neutral-300">
                <Loader2 size={11} className="animate-spin" aria-hidden />
                {j.displayName}
                <span className="text-neutral-500">{jobStateLabel(j.state)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {assets.length > 0 && (
        <details className="glass-panel p-4">
          <summary className="cursor-pointer text-xs text-neutral-400">
            Media and where it came from ({assets.length})
          </summary>
          <ul className="mt-3 flex flex-col gap-2">
            {assets.map((a) => (
              <li
                key={a.revisionId}
                className="grid grid-cols-[3rem_1fr] items-center gap-3 text-xs"
              >
                <div className="flex h-12 w-12 items-center justify-center overflow-hidden rounded bg-black/30">
                  {a.mediaKind === 'image' ? (
                    <img
                      src={a.url}
                      alt=""
                      className="h-full w-full object-contain"
                      draggable={false}
                    />
                  ) : (
                    <span className="text-[10px] text-neutral-500">{a.mediaKind}</span>
                  )}
                </div>
                <div className="min-w-0">
                  <p className="truncate text-neutral-200">{a.name}</p>
                  <p className="break-words text-[11px] text-neutral-500">{a.provenance}</p>
                </div>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
