import { useState } from 'react'
import { clsx } from 'clsx'
import { LayoutGrid, Loader2 } from 'lucide-react'
import type { SheetStylePreset, SheetType } from '@shared/domain/character-sheet'
import type { OnboardingProposal } from '@shared/domain/onboarding'
import { COSINE_MATCH_THRESHOLD } from '@shared/domain/identity-qc'
import { useEntities } from '../../data/resources'
import { ipc } from '../../lib/ipc'
import { toast } from '../../ui/kit'
import { VisualIdentityPanel } from '../character-sheets/VisualIdentityPanel'
import { SheetOperationsPanel } from '../character-sheets/SheetOperationsPanel'
import { mediaUrl } from '../../lib/mediaUrl'
import { JudgeChip } from './AttemptFilmstrip'
import { characterSheetView, sheetIdentityLabel, sheetIdentityOk } from './proposalMath'
import { useOnboardingStore } from './onboardingStore'

// Portrait first, sheet second: the approved portrait is the identity decision;
// this section derives the multi-view turnaround FROM it (ideogram/character
// holds the likeness from pixels, not prose). The sheet lands on the entity's
// 'Character sheet' view — rebuilding adds a revision there, never destroys.

const SHEET_TYPES: Array<{ value: SheetType; label: string }> = [
  { value: 'production', label: 'Production (bust + turnaround + gear)' },
  { value: 'turnaround', label: 'Turnaround' },
  { value: 'turnaround-expressions', label: 'Turnaround + expressions' }
]

const STYLE_PRESETS: Array<{ value: SheetStylePreset | 'auto'; label: string }> = [
  { value: 'auto', label: 'Auto from film bible' },
  { value: 'photoreal-unretouched', label: 'Photoreal (unretouched)' },
  { value: 'editorial', label: 'Editorial' },
  { value: 'anime', label: 'Anime' },
  { value: 'stylized-3d', label: 'Stylized 3D' },
  { value: 'game-concept', label: 'Game concept' }
]

const selectClass =
  'rounded-md border border-white/[0.08] bg-black/40 px-2 py-1 text-[11px] text-neutral-300 focus:border-accent/50 focus:outline-none'

export function CharacterSheetSection({
  projectId,
  entityId,
  entityName,
  sheetBuild
}: {
  projectId: string
  entityId: string
  entityName: string
  sheetBuild: OnboardingProposal['sheetBuild']
}) {
  const approvedPortrait = useOnboardingStore(
    (state) =>
      state.session?.state.characters.find((item) => item.entityId === entityId)?.sheet
        .approvedRevisionId ?? null
  )
  const busy = useOnboardingStore((s) => s.sheetBuildBusy.includes(entityId))
  const cachedResult = useOnboardingStore((s) => s.sheetResults[entityId] ?? null)
  const candidateResult = sheetBuild?.result ?? cachedResult
  const buildCharacterSheet = useOnboardingStore((s) => s.buildCharacterSheet)

  const entities = useEntities(projectId)
  const character = entities.data?.find((e) => e.entity.id === entityId)
  const views = character?.views ?? []
  const descriptionMode = !approvedPortrait
  const sheetView = characterSheetView(views)
  const sheetRevisionId =
    candidateResult?.mode === 'description'
      ? candidateResult.revisionId
      : (sheetView?.activeRevisionId ?? sheetBuild?.revisionId ?? null)
  const result = candidateResult?.revisionId === sheetRevisionId ? candidateResult : null
  const persistedBuilding = sheetBuild?.status === 'building' || sheetBuild?.status === 'queued'
  const shownScore =
    result?.judgementScore ??
    (sheetBuild?.revisionId === sheetRevisionId ? sheetBuild?.score : null) ??
    null

  const [reviewBusy, setReviewBusy] = useState(false)
  const [reviewVersion, setReviewVersion] = useState(0)
  const [sheetType, setSheetType] = useState<SheetType>('production')
  const [stylePreset, setStylePreset] = useState<SheetStylePreset | 'auto'>('auto')

  const identity = result?.identityCheck ?? null
  const identityOk = identity ? sheetIdentityOk(identity, COSINE_MATCH_THRESHOLD) : null

  return (
    <div className="flex flex-col gap-2 rounded-md border border-white/[0.06] bg-black/20 p-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-auto flex items-center gap-1.5 font-meta text-[10px] uppercase tracking-wide text-neutral-500">
          <LayoutGrid size={11} aria-hidden /> Character sheet
        </span>
        <select
          value={sheetType}
          onChange={(e) => setSheetType(e.target.value as SheetType)}
          disabled={busy || persistedBuilding}
          aria-label="Sheet type"
          className={selectClass}
        >
          {SHEET_TYPES.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </select>
        <select
          value={stylePreset}
          onChange={(e) => setStylePreset(e.target.value as SheetStylePreset | 'auto')}
          disabled={busy || persistedBuilding}
          aria-label="Sheet style preset"
          className={selectClass}
        >
          {STYLE_PRESETS.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={
            busy || persistedBuilding || (descriptionMode && !character?.entity.description.trim())
          }
          onClick={() =>
            void buildCharacterSheet(entityId, {
              sheetType,
              mode: descriptionMode ? 'description' : 'portrait',
              ...(stylePreset !== 'auto' ? { stylePreset } : {})
            })
          }
          className="flex items-center gap-1.5 rounded-md border border-accent/40 px-2.5 py-1 text-[11px] text-accent transition-colors hover:bg-accent/10 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy || persistedBuilding ? (
            <Loader2 size={11} className="animate-spin" aria-hidden />
          ) : (
            <LayoutGrid size={11} aria-hidden />
          )}
          {busy
            ? 'Building sheet… (about a minute)'
            : sheetBuild || sheetRevisionId
              ? 'Rebuild'
              : descriptionMode
                ? 'Build from description'
                : 'Build character sheet'}
        </button>
      </div>

      {persistedBuilding && !busy && (
        <p className="font-meta text-[10px] text-amber-300">
          {sheetBuild?.status === 'queued'
            ? 'Queued — waiting for the current character sheet.'
            : `Building — ${sheetBuild?.attempts ?? 0} attempt(s) reviewed.`}
        </p>
      )}

      {(sheetBuild?.status === 'failed' || sheetBuild?.status === 'interrupted') && (
        <p
          className="rounded-md border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-xs text-red-300"
          role="alert"
        >
          Character sheet build failed: {sheetBuild.error ?? 'Unknown error'}
        </p>
      )}

      {sheetRevisionId && (
        <div className="relative">
          <img
            src={mediaUrl(projectId, sheetRevisionId)}
            alt={`${entityName} — character sheet`}
            className="w-full rounded-md bg-black/40 object-contain"
            loading="lazy"
          />
          {shownScore !== null && (
            <JudgeChip score={shownScore} className="absolute left-1.5 top-1.5" />
          )}
        </div>
      )}

      {sheetRevisionId && (
        <div className="flex gap-2">
          {(['judge', 'approve'] as const).map((verdict) => (
            <button
              key={verdict}
              type="button"
              disabled={reviewBusy || busy || persistedBuilding}
              className="rounded border border-white/10 px-2 py-1 text-xs disabled:opacity-40"
              onClick={() => {
                void (async () => {
                  setReviewBusy(true)
                  try {
                    await ipc.reviewCharacterSheet({
                      projectId,
                      entityId,
                      revisionId: sheetRevisionId,
                      verdict
                    })
                    setReviewVersion((value) => value + 1)
                    toast({
                      title:
                        verdict === 'approve' ? 'Displayed sheet approved' : 'Sheet review saved',
                      tone: 'success'
                    })
                  } catch (error) {
                    toast({
                      title: 'Sheet review failed',
                      detail: (error as Error).message,
                      tone: 'error'
                    })
                  } finally {
                    setReviewBusy(false)
                  }
                })()
              }}
            >
              {verdict === 'approve' ? 'Approve displayed sheet' : 'Judge displayed sheet'}
            </button>
          ))}
        </div>
      )}
      {sheetRevisionId && approvedPortrait && (
        <VisualIdentityPanel
          projectId={projectId}
          candidateRevisionId={sheetRevisionId}
          referenceRevisionId={approvedPortrait}
        />
      )}
      <SheetOperationsPanel
        projectId={projectId}
        targetId={entityId}
        refreshToken={String(reviewVersion)}
      />
      {result && (
        <p className="font-meta text-[10px] text-neutral-500">
          {result.attemptCount} attempt(s) · {result.endpoint} · seed {result.seed}
          {result.promptFallback
            ? ' · Description used directly: structured prompt extraction failed.'
            : ''}
          {result.judgeOutcome === 'all-attempts-failed'
            ? ' · Judge did not pass this sheet — inspect it before using it.'
            : ''}
        </p>
      )}

      {identity && (
        <p
          className={clsx(
            'font-meta text-[10px]',
            identityOk ? 'text-neutral-500' : 'text-amber-400'
          )}
          title={`SFace identity check vs. the approved portrait — match threshold ${COSINE_MATCH_THRESHOLD}`}
        >
          {sheetIdentityLabel(identity)}
          {identityOk ? '' : ' — below the identity match threshold; eyeball the panels'}
        </p>
      )}

      <p className="font-meta text-[10px] text-neutral-600">
        {result?.mode === 'description' || (!result && descriptionMode)
          ? 'Description-first: identity is unanchored. Review the character design and approve the sheet explicitly before using it as a reference.'
          : 'Built from the approved portrait. Review and approve the sheet; rebuilding preserves earlier revisions.'}
      </p>
    </div>
  )
}
