import { FloorplanEditor } from './FloorplanEditor'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  Crop,
  ImagePlus,
  Loader2,
  RefreshCw,
  Scissors,
  Sparkles,
  Trash2,
  TriangleAlert
} from 'lucide-react'
import { clsx } from 'clsx'
import type { SceneCard, SceneSetup } from '@shared/domain/scene-card'
import type { StoryboardScene } from '@shared/domain/storyboard'
import { Badge, Button, Dialog as KitDialog, Popover, Select, Sheet, toast } from '../../ui/kit'
import { thumbUrl } from '../../lib/mediaUrl'
import { ipc } from '../../lib/ipc'
import { useProjectStore } from '../project/projectStore'
import {
  aspectRatioNumber,
  formatBlocking,
  ledgerStampState,
  parseBlocking,
  sortSetups,
  stampableRowCount,
  type LedgerStampState
} from './coverageMath'
import { useCoverageStore } from './coverageStore'
import { useStoryboardStore } from './storyboardStore'
import { CropRectEditor } from './CropRectEditor'

// The scene card as a working document — floor plan, 180° line, setups table,
// blocking ledger — the in-app port of the prep-folder scene card. One sheet
// instance lives at BoardView root; conditional mount only (kit overlays are
// "mounted = open").

const CELL_INPUT_CLS =
  'w-full rounded-md border border-transparent bg-transparent px-1.5 py-1 text-xs text-neutral-200 transition-colors hover:border-white/[0.08] focus:border-accent/60 focus:bg-white/[0.04] focus:outline-none'
const AREA_CLS =
  'w-full resize-y rounded-md border border-white/[0.08] bg-white/[0.04] p-2 text-xs leading-relaxed text-neutral-200 focus:border-accent/60 focus:outline-none'

export function SceneCardSheet({
  projectId,
  scene,
  onClose
}: {
  projectId: string
  scene: StoryboardScene
  onClose: () => void
}) {
  const card = useCoverageStore((s) => s.cards[scene.id])
  const busy = useCoverageStore((s) => s.busy[scene.id] ?? false)
  const error = useCoverageStore((s) => s.error)
  const clearError = useCoverageStore((s) => s.clearError)

  if (!card) return null
  return (
    <Sheet title={`Scene card — ${scene.title}`} width="lg" onClose={onClose}>
      <div className="space-y-6">
        {error && (
          <div className="flex items-start gap-2 rounded-md border border-red-400/30 bg-red-400/10 p-2.5 text-xs text-red-300">
            <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1">{error}</span>
            <button type="button" onClick={clearError} className="shrink-0 underline">
              Dismiss
            </button>
          </div>
        )}
        <CardHeader card={card} busy={busy} />
        {card.status === 'failed' ? (
          <FailedBody card={card} scene={scene} busy={busy} />
        ) : (
          <CardBody projectId={projectId} card={card} scene={scene} busy={busy} onClose={onClose} />
        )}
      </div>
    </Sheet>
  )
}

function CardHeader({ card, busy }: { card: SceneCard; busy: boolean }) {
  const tone =
    card.status === 'approved' ? 'accent' : card.status === 'failed' ? 'warning' : 'neutral'
  return (
    <div className="flex items-center gap-2">
      <Badge tone={tone}>{card.status}</Badge>
      <span className="truncate text-[11px] text-neutral-500" title={card.modelId}>
        planned by {card.modelId}
      </span>
      {busy && <Loader2 size={13} className="ml-auto animate-spin text-accent" aria-hidden />}
    </div>
  )
}

function FailedBody({
  card,
  scene,
  busy
}: {
  card: SceneCard
  scene: StoryboardScene
  busy: boolean
}) {
  const replan = useCoverageStore((s) => s.replan)
  const removeCoverage = useCoverageStore((s) => s.removeCoverage)
  return (
    <div className="space-y-3">
      <p className="text-xs leading-relaxed text-red-300">
        {card.error ?? 'The scene-card plan failed.'}
      </p>
      <div className="flex gap-2">
        <Button size="sm" disabled={busy} onClick={() => void replan(scene.id)}>
          Re-plan
        </Button>
        <Button
          size="sm"
          variant="danger"
          disabled={busy}
          onClick={() => void removeCoverage(scene.id, false)}
        >
          Remove coverage
        </Button>
      </div>
    </div>
  )
}

function CardBody({
  projectId,
  card,
  scene,
  busy,
  onClose
}: {
  projectId: string
  card: SceneCard
  scene: StoryboardScene
  busy: boolean
  onClose: () => void
}) {
  const command = useCoverageStore((s) => s.command)
  const stamp = useCoverageStore((s) => s.stamp)
  const replan = useCoverageStore((s) => s.replan)
  const removeCoverage = useCoverageStore((s) => s.removeCoverage)
  const snapshot = useProjectStore((s) => s.snapshot)

  const [replanOpen, setReplanOpen] = useState(false)
  const [replanFeedback, setReplanFeedback] = useState('')
  const replanAnchor = useRef<HTMLButtonElement | null>(null)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [restorePrompts, setRestorePrompts] = useState(true)

  const setups = useMemo(() => sortSetups(card.setups), [card.setups])
  const master = setups.find((s) => s.kind === 'master')
  const aspect = aspectRatioNumber(snapshot?.project.defaultSettings?.aspectRatio ?? null)
  const stampable = stampableRowCount(card)
  const approved = card.status === 'approved'

  const patchCard = (patch: Parameters<typeof buildCardUpdate>[1]) =>
    void command(scene.id, buildCardUpdate(scene.id, patch))

  return (
    <>
      {/* ----- the plan ----- */}
      <section className="space-y-3">
        <SectionTitle>Plan</SectionTitle>
        <FloorplanEditor
          key={scene.id}
          value={card.floorPlanLayout}
          onCommit={(floorPlanLayout) =>
            command(scene.id, buildCardUpdate(scene.id, { floorPlanLayout }))
          }
        />
        <LabeledArea
          label="Floor plan"
          hint="Geometry, not intent — cameras marked, fixed anchors named"
          mono
          rows={6}
          value={card.floorPlan}
          onCommit={(floorPlan) => patchCard({ floorPlan })}
        />
        <LabeledArea
          label="The 180° line"
          hint="Where the line runs, the cameras' home side, and any licensed crossing"
          rows={3}
          value={card.lineOfAction}
          onCommit={(lineOfAction) => patchCard({ lineOfAction })}
        />
        <LabeledArea
          label="Fixed for every clip"
          hint="Scene-constant facts every prompt inherits — seat order, props, light"
          rows={3}
          value={card.fixedNotes}
          onCommit={(fixedNotes) => patchCard({ fixedNotes })}
        />
        <div className="flex items-center gap-2">
          <span className="w-32 shrink-0 text-[11px] uppercase tracking-wide text-neutral-500">
            State axis
          </span>
          <input
            defaultValue={card.stateAxisLabel}
            key={`axis-${card.updatedAt}`}
            placeholder='Scene-specific state column, e.g. "Glitch"'
            className={CELL_INPUT_CLS}
            onBlur={(e) => {
              if (e.target.value !== card.stateAxisLabel)
                patchCard({ stateAxisLabel: e.target.value })
            }}
          />
        </div>
      </section>

      {/* ----- setups ----- */}
      <section className="space-y-2">
        <SectionTitle>
          Setups{' '}
          <span className="font-normal normal-case text-neutral-500">
            — the only compositions this scene may use
          </span>
        </SectionTitle>
        {!approved && (
          <p className="text-[11px] leading-relaxed text-neutral-500">
            Approve the card to unlock still generation. The master comes first — every other setup
            inherits its wardrobe, light, and seating.
          </p>
        )}
        <div className="space-y-2">
          {setups.map((setup) => (
            <SetupRow
              key={setup.id}
              projectId={projectId}
              sceneId={scene.id}
              setup={setup}
              master={master}
              cardApproved={approved}
              aspect={aspect}
            />
          ))}
        </div>
      </section>

      {/* ----- ledger ----- */}
      <section className="space-y-2">
        <SectionTitle>Blocking ledger</SectionTitle>
        <div className="space-y-1.5">
          {card.ledger.map((row) => (
            <LedgerRow key={row.id} card={card} scene={scene} rowId={row.id} onOpenClip={onClose} />
          ))}
          {card.ledger.length === 0 && (
            <p className="text-xs text-neutral-500">No clips in the ledger — re-plan.</p>
          )}
        </div>
      </section>

      {/* ----- footer actions (in-body: the sheet footer slot stays for the primary) ----- */}
      <section className="flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-4">
        <Button
          ref={replanAnchor}
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => setReplanOpen(true)}
        >
          <RefreshCw size={12} aria-hidden /> Re-plan…
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRemoveOpen(true)}>
          <Trash2 size={12} aria-hidden /> Remove coverage
        </Button>
        <div className="ml-auto flex gap-2">
          {card.status === 'draft' && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => patchCard({ status: 'approved' })}
              title="Lock the plan — setups can then generate their stills, master first"
            >
              <Check size={12} aria-hidden /> Approve card
            </Button>
          )}
          {approved && (
            <Button
              size="sm"
              disabled={busy || stampable === 0}
              title="Bind every ledgered clip to its setup's approved still (first frame) and swap its prompt to the delta"
              onClick={() =>
                void stamp(scene.id).then((n) => {
                  if (n != null) toast({ title: `Stamped ${n} clip${n === 1 ? '' : 's'}` })
                })
              }
            >
              <Sparkles size={12} aria-hidden /> Stamp coverage ({stampable})
            </Button>
          )}
        </div>
      </section>

      {replanOpen && (
        <Popover anchorEl={replanAnchor.current} onClose={() => setReplanOpen(false)} role="dialog">
          <div className="w-72 space-y-2 p-3">
            <p className="text-xs text-neutral-400">
              Re-plan keeps setup codes (and their approvals) where staging allows; the ledger is
              rebuilt over the scene&apos;s current clips.
            </p>
            <textarea
              value={replanFeedback}
              onChange={(e) => setReplanFeedback(e.target.value)}
              rows={3}
              placeholder="Optional direction for the re-plan…"
              className={AREA_CLS}
            />
            <div className="flex justify-end">
              <Button
                size="sm"
                disabled={busy}
                onClick={() => {
                  setReplanOpen(false)
                  void replan(scene.id, replanFeedback)
                  setReplanFeedback('')
                }}
              >
                Re-plan
              </Button>
            </div>
          </div>
        </Popover>
      )}

      {removeOpen && (
        <KitDialog title="Remove coverage?" onClose={() => setRemoveOpen(false)} size="sm">
          <div className="space-y-3">
            <p className="text-sm text-neutral-400">
              The scene card, its setups, and the ledger are deleted. Approved stills stay in your
              Media library.
            </p>
            <label className="flex items-center gap-2 text-sm text-neutral-300">
              <input
                type="checkbox"
                checked={restorePrompts}
                onChange={(e) => setRestorePrompts(e.target.checked)}
              />
              Restore the clips&apos; original video prompts
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setRemoveOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => {
                  setRemoveOpen(false)
                  void removeCoverage(scene.id, restorePrompts)
                }}
              >
                Remove coverage
              </Button>
            </div>
          </div>
        </KitDialog>
      )}
    </>
  )
}

// ---------------------------------------------------------------- setups ----

function SetupRow({
  projectId,
  sceneId,
  setup,
  master,
  cardApproved,
  aspect
}: {
  projectId: string
  sceneId: string
  setup: SceneSetup
  master: SceneSetup | undefined
  cardApproved: boolean
  aspect: number | null
}) {
  const command = useCoverageStore((s) => s.command)
  const generateStill = useCoverageStore((s) => s.generateStill)
  const crop = useCoverageStore((s) => s.crop)
  const approveStill = useCoverageStore((s) => s.approveStill)
  const judgements = useCoverageStore((s) => s.judgements)
  const fetchJudgements = useCoverageStore((s) => s.fetchJudgements)

  const attempts = setup.attempts ?? []
  // Newest attempt preselected; clicking a thumb picks an older one to approve.
  const [selectedRevision, setSelectedRevision] = useState<string | null>(null)
  const [retryOpen, setRetryOpen] = useState(false)
  const [retryNote, setRetryNote] = useState('')
  const retryAnchor = useRef<HTMLButtonElement | null>(null)
  const [cropOpen, setCropOpen] = useState(false)
  const [upscaling, setUpscaling] = useState<2 | 4 | null>(null)

  useEffect(() => {
    const ids = attempts.map((a) => a.assetRevisionId)
    if (ids.length) void fetchJudgements(ids)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempts.length])

  const isMaster = setup.kind === 'master'
  const masterApproved = master?.approvedRevisionId != null
  const gateLocked = cardApproved && !isMaster && !masterApproved
  const generating =
    upscaling !== null || setup.stillStatus === 'queued' || setup.stillStatus === 'generating'
  const current = selectedRevision ?? setup.stillAssetRevisionId
  const canApprove =
    cardApproved && current != null && current !== setup.approvedRevisionId && !generating

  const patchSetup = (patch: { framing?: string; name?: string; stillPrompt?: string }) =>
    void command(sceneId, { type: 'setup.update', setupId: setup.id, patch })

  return (
    <div className="glass-panel space-y-2 p-3">
      <div className="flex items-center gap-2">
        <Badge tone={isMaster ? 'accent' : 'neutral'}>{setup.code}</Badge>
        <input
          key={`name-${setup.updatedAt}`}
          defaultValue={setup.name}
          className={clsx(CELL_INPUT_CLS, 'max-w-56 font-medium')}
          onBlur={(e) => e.target.value !== setup.name && patchSetup({ name: e.target.value })}
        />
        <span className="text-[10px] uppercase tracking-wide text-neutral-500">{setup.kind}</span>
        {setup.stale && (
          <span
            className="flex items-center gap-1 text-[11px] text-amber-300"
            title="The plan or the master changed after this still was approved — regenerate or re-approve"
          >
            <TriangleAlert size={11} aria-hidden /> stale
          </span>
        )}
        <span className="ml-auto text-[11px] text-neutral-500">{setup.stillStatus}</span>
      </div>

      <div className="flex gap-3">
        {/* current still / placeholder */}
        <div className="h-20 w-32 shrink-0 overflow-hidden rounded-md border border-white/[0.08] bg-black/40">
          {current ? (
            <img
              src={thumbUrl(projectId, current)}
              alt={`${setup.code} still`}
              className="h-full w-full object-cover"
              onError={(e) => {
                e.currentTarget.style.visibility = 'hidden'
              }}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-[10px] text-neutral-600">
              No still
            </div>
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-1.5">
          <textarea
            key={`framing-${setup.updatedAt}`}
            defaultValue={setup.framing}
            rows={2}
            placeholder="Camera position + framing"
            className={AREA_CLS}
            onBlur={(e) =>
              e.target.value !== setup.framing && patchSetup({ framing: e.target.value })
            }
          />
          {setup.eyeline && (
            <p className="text-[11px] text-neutral-500" title="Eyeline law for this setup">
              👁 {setup.eyeline}
            </p>
          )}
          {setup.error && <p className="text-[11px] text-red-300">{setup.error}</p>}
        </div>
      </div>

      {/* actions */}
      <div className="flex flex-wrap items-center gap-1.5">
        {setup.kind === 'crop' ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={!cardApproved || !masterApproved || generating}
            title={
              masterApproved
                ? 'Cut this single out of the approved master — the eyeline is guaranteed'
                : 'Approve the master first — crops are cut from its pixels'
            }
            onClick={() => setCropOpen(true)}
          >
            <Crop size={12} aria-hidden /> Crop…
          </Button>
        ) : (
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={!cardApproved || gateLocked || generating}
              title={
                gateLocked
                  ? 'Approve the master first — derived setups inherit its wardrobe, light, and seating'
                  : isMaster
                    ? 'Generate the master still — frame WIDE, singles get cropped out of it'
                    : 'Generate with the approved master as the first reference'
              }
              onClick={() => void generateStill(sceneId, setup.id)}
            >
              {generating ? (
                <Loader2 size={12} className="animate-spin" aria-hidden />
              ) : (
                <ImagePlus size={12} aria-hidden />
              )}
              {attempts.length ? 'Regenerate' : 'Generate'}
            </Button>
            {attempts.length > 0 && (
              <Button
                ref={retryAnchor}
                size="sm"
                variant="ghost"
                disabled={!cardApproved || gateLocked || generating}
                onClick={() => setRetryOpen(true)}
              >
                <RefreshCw size={12} aria-hidden /> Retry with note…
              </Button>
            )}
          </>
        )}
        {setup.kind === 'crop' &&
          current &&
          ([2, 4] as const).map((scale) => (
            <Button
              key={scale}
              size="sm"
              variant="ghost"
              disabled={generating || !cardApproved}
              title="Upscale this selected crop with ESRGAN. Review and approve the new result separately."
              onClick={() => {
                const sourceRevisionId = current
                setUpscaling(scale)
                void ipc
                  .upscaleSceneCrop({ projectId, setupId: setup.id, sourceRevisionId, scale })
                  .then(({ setup: updated }) => setSelectedRevision(updated.stillAssetRevisionId))
                  .catch((error: unknown) =>
                    toast({
                      title: 'Crop upscale failed',
                      detail: error instanceof Error ? error.message : String(error)
                    })
                  )
                  .finally(() => {
                    setUpscaling(null)
                    void useCoverageStore.getState().fetchCard(sceneId)
                  })
              }}
            >
              {upscaling === scale && <Loader2 size={12} className="animate-spin" aria-hidden />}
              Upscale {scale}×
            </Button>
          ))}
        <Button
          size="sm"
          disabled={!canApprove}
          title="Freeze this still as the setup's canon — every ledgered clip of this setup starts from it"
          onClick={() => current && void approveStill(sceneId, setup.id, current)}
        >
          <Check size={12} aria-hidden />
          {setup.approvedRevisionId && current === setup.approvedRevisionId
            ? 'Approved'
            : 'Approve'}
        </Button>
      </div>

      {/* attempt history — every reject stays visible with its note + judge score */}
      {attempts.length > 0 && (
        <div className="flex gap-2 overflow-x-auto pb-1">
          {[...attempts].reverse().map((attempt) => {
            const judgement = judgements[attempt.assetRevisionId]
            const isApproved = attempt.assetRevisionId === setup.approvedRevisionId
            const isSelected = attempt.assetRevisionId === current
            return (
              <button
                key={attempt.id}
                type="button"
                onClick={() => setSelectedRevision(attempt.assetRevisionId)}
                title={attempt.note ?? undefined}
                className={clsx(
                  'w-24 shrink-0 overflow-hidden rounded-md border text-left transition-colors',
                  isSelected ? 'border-accent' : 'border-white/[0.08] hover:border-white/[0.25]'
                )}
              >
                <img
                  src={thumbUrl(projectId, attempt.assetRevisionId)}
                  alt="Attempt"
                  className="h-14 w-full object-cover"
                  onError={(e) => {
                    e.currentTarget.style.visibility = 'hidden'
                  }}
                />
                <div className="space-y-0.5 px-1 py-0.5">
                  <div className="flex items-center gap-1 text-[9px]">
                    {isApproved && <Check size={9} className="text-emerald-300" aria-hidden />}
                    {judgement?.status === 'judged' && judgement.score != null ? (
                      <span
                        className={
                          (judgement.score ?? 0) >= 7 ? 'text-emerald-300' : 'text-amber-300'
                        }
                        title={judgement.critique ?? judgement.issues.join('\n')}
                      >
                        VLM {judgement.score}/10
                      </span>
                    ) : (
                      <span className="text-neutral-600">unjudged</span>
                    )}
                  </div>
                  {attempt.note && (
                    <p className="truncate text-[9px] text-neutral-500">{attempt.note}</p>
                  )}
                </div>
              </button>
            )
          })}
        </div>
      )}

      {retryOpen && (
        <Popover anchorEl={retryAnchor.current} onClose={() => setRetryOpen(false)} role="dialog">
          <div className="w-72 space-y-2 p-3">
            <textarea
              value={retryNote}
              onChange={(e) => setRetryNote(e.target.value)}
              rows={3}
              placeholder="What must change? Concrete observations steer the retry…"
              className={AREA_CLS}
            />
            <div className="flex justify-end">
              <Button
                size="sm"
                disabled={!retryNote.trim()}
                onClick={() => {
                  setRetryOpen(false)
                  void generateStill(sceneId, setup.id, retryNote)
                  setRetryNote('')
                }}
              >
                Retry
              </Button>
            </div>
          </div>
        </Popover>
      )}

      {cropOpen && master?.approvedRevisionId && (
        <CropRectEditor
          projectId={projectId}
          masterRevisionId={master.approvedRevisionId}
          setupName={`${setup.code} ${setup.name}`}
          initialRect={setup.cropRect}
          aspect={aspect}
          onClose={() => setCropOpen(false)}
          onUse={(rect) => {
            setCropOpen(false)
            void command(sceneId, {
              type: 'setup.update',
              setupId: setup.id,
              patch: { cropRect: rect }
            })
            void crop(sceneId, setup.id, rect)
          }}
        />
      )}
    </div>
  )
}

// ---------------------------------------------------------------- ledger ----

const STAMP_DOT: Record<LedgerStampState, { cls: string; label: string }> = {
  unassigned: { cls: 'bg-neutral-600', label: 'No setup assigned' },
  blocked: { cls: 'bg-neutral-500', label: 'Setup still not approved yet' },
  pending: { cls: 'bg-sky-400', label: 'Setup approved — not stamped yet' },
  stamped: { cls: 'bg-emerald-400', label: 'On setup — first frame bound' },
  drifted: { cls: 'bg-amber-400', label: 'Off setup — image no longer matches; re-stamp' }
}

function LedgerRow({
  card,
  scene,
  rowId,
  onOpenClip
}: {
  card: SceneCard
  scene: StoryboardScene
  rowId: string
  onOpenClip: () => void
}) {
  const command = useCoverageStore((s) => s.command)
  const select = useStoryboardStore((s) => s.select)
  const [expanded, setExpanded] = useState(false)

  const row = card.ledger.find((r) => r.id === rowId)
  if (!row) return null
  const clip = scene.clips.find((c) => c.id === row.clipId)
  const setup = card.setups.find((s) => s.id === row.setupId)
  const state = ledgerStampState(row, clip, setup)
  const dot = STAMP_DOT[state]

  const patch = (p: {
    blocking?: Record<string, string>
    stateAxis?: string
    deltaPrompt?: string
    setupId?: string | null
  }) => void command(scene.id, { type: 'ledger.update', ledgerRowId: row.id, patch: p })

  return (
    <div className="glass-panel space-y-1.5 px-2.5 py-2">
      <div className="flex items-center gap-2">
        <span
          role="img"
          aria-label={dot.label}
          title={dot.label}
          className={clsx('h-2 w-2 shrink-0 rounded-full', dot.cls)}
        />
        <button
          type="button"
          title="Open this clip"
          className="min-w-0 flex-1 truncate text-left text-xs text-neutral-200 hover:text-white hover:underline"
          onClick={() => {
            select(row.clipId)
            onOpenClip()
          }}
        >
          {clip?.title ?? 'Missing clip'}
        </button>
        <Select
          value={row.setupId ?? ''}
          onChange={(e) => patch({ setupId: e.target.value || null })}
          aria-label="Setup for this clip"
          className="!w-40 !py-1 !text-xs"
        >
          <option value="">— no setup —</option>
          {sortSetups(card.setups).map((s) => (
            <option key={s.id} value={s.id}>
              {s.code} · {s.name}
            </option>
          ))}
        </Select>
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-neutral-500 hover:bg-white/[0.06] hover:text-neutral-300"
        >
          {expanded ? 'Less' : 'Delta…'}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 pl-4">
        {Object.entries(row.blocking).map(([name, blocking]) => (
          <span
            key={name}
            className="hairline rounded-full bg-white/[0.04] px-2 py-0.5 text-[10px] text-neutral-300"
          >
            {name}: {blocking}
          </span>
        ))}
        {card.stateAxisLabel && (
          <span className="text-[10px] text-neutral-500">
            {card.stateAxisLabel}: {row.stateAxis || '—'}
          </span>
        )}
      </div>
      {expanded && (
        <div className="space-y-1.5 pl-4">
          <LabeledArea
            label="Blocking"
            hint='One state per character — "Rob: standing; The Net: seated"'
            rows={1}
            value={formatBlocking(row.blocking)}
            onCommit={(text) => patch({ blocking: parseBlocking(text) })}
          />
          {card.stateAxisLabel && (
            <LabeledArea
              label={card.stateAxisLabel}
              rows={1}
              value={row.stateAxis}
              onCommit={(stateAxis) => patch({ stateAxis })}
            />
          )}
          <LabeledArea
            label="Delta prompt"
            hint="Only the delta from the setup still — motion, expression, the state change. Never re-describe the room."
            rows={3}
            value={row.deltaPrompt}
            onCommit={(deltaPrompt) => patch({ deltaPrompt })}
          />
          {row.originalVideoPrompt != null && (
            <p className="flex items-center gap-1 text-[10px] text-neutral-600">
              <Scissors size={10} aria-hidden /> Original prompt saved — Remove coverage can restore
              it.
            </p>
          )}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- shared ----

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <h4 className="text-[11px] font-medium uppercase tracking-wide text-neutral-400">{children}</h4>
  )
}

function LabeledArea({
  label,
  hint,
  value,
  rows,
  mono = false,
  onCommit
}: {
  label: string
  hint?: string
  value: string
  rows: number
  mono?: boolean
  onCommit: (value: string) => void
}) {
  return (
    <label className="block space-y-1">
      <span className="text-[11px] uppercase tracking-wide text-neutral-500" title={hint}>
        {label}
      </span>
      <textarea
        key={value}
        defaultValue={value}
        rows={rows}
        placeholder={hint}
        className={clsx(AREA_CLS, mono && 'font-mono text-[11px]')}
        onBlur={(e) => e.target.value !== value && onCommit(e.target.value)}
      />
    </label>
  )
}

function buildCardUpdate(
  sceneId: string,
  patch: {
    floorPlan?: string
    floorPlanLayout?: import('@shared/domain/floorplan').Floorplan | null
    lineOfAction?: string
    fixedNotes?: string
    stateAxisLabel?: string
    status?: 'draft' | 'approved'
  }
): SceneCardCommandOf<'card.update'> {
  return { type: 'card.update', sceneId, patch }
}

type SceneCardCommandOf<T extends string> = Extract<
  import('@shared/domain/scene-card').SceneCardCommand,
  { type: T }
>
