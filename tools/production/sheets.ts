import type { AppServices } from '../../src/main/services/bootstrap'
import {
  sheetStylePresetSchema,
  type SheetStylePreset
} from '../../src/shared/domain/character-sheet'

/** Sequential service orchestration; persisted unjudged results remain available
 * for review, and never trigger another candidate automatically. */
export async function runMissingSheets(
  app: Pick<AppServices, 'characterSheet' | 'budget' | 'budgetPricing' | 'onboarding'>,
  projectId: string,
  options: {
    limit: number
    execute: boolean
    entityIds?: string[]
    stopping?: () => boolean
    stylePreset?: SheetStylePreset
    portraitRevisionIds?: Readonly<Record<string, string>>
    deferReconciliation?: boolean
  },
  emit: (event: Record<string, unknown>) => void
): Promise<{
  completed: number
  stoppedForReview: string | null
  results: Array<{
    entityId: string
    revisionId: string
    judgeOutcome: string | null
    requiresHumanReview: boolean
  }>
}> {
  if (!Number.isSafeInteger(options.limit) || options.limit < 1)
    throw new Error('--limit must be a positive integer')
  const stylePreset =
    options.stylePreset === undefined
      ? undefined
      : sheetStylePresetSchema.parse(options.stylePreset)
  const missing = app.characterSheet.listMissingSheets(projectId)
  const candidates = missing.candidates
    .filter((candidate) => !options.entityIds || options.entityIds.includes(candidate.entityId))
    .slice(0, options.limit)
  emit({
    projectId,
    plan: candidates.map((candidate) => ({
      ...candidate,
      approvedPortraitRevisionId: app.onboarding.getApprovedPortrait(projectId, candidate.entityId),
      portraitRevisionId: options.portraitRevisionIds?.[candidate.entityId] ?? null,
      stylePreset: stylePreset ?? null
    })),
    skipped: missing.skipped,
    execute: options.execute
  })
  if (!options.execute) return { completed: 0, stoppedForReview: null, results: [] }
  let completed = 0
  const results: Array<{
    entityId: string
    revisionId: string
    judgeOutcome: string | null
    requiresHumanReview: boolean
  }> = []
  for (const candidate of candidates) {
    if (options.stopping?.()) throw new Error('Stopped before starting the next character sheet')
    // Recheck just before admission: never overwrite a sheet that appeared
    // during the preceding asynchronous build.
    if (
      !app.characterSheet
        .listMissingSheets(projectId)
        .candidates.some((item) => item.entityId === candidate.entityId)
    ) {
      emit({ projectId, entityId: candidate.entityId, skipped: 'No longer missing or eligible' })
      continue
    }
    const portraitRevisionId = options.portraitRevisionIds?.[candidate.entityId]
    const result = await app.characterSheet.buildSheet(projectId, {
      entityId: candidate.entityId,
      ...(portraitRevisionId ? { portraitRevisionId } : {}),
      ...(stylePreset ? { stylePreset } : {})
    })
    emit({ projectId, entityId: candidate.entityId, result, budget: app.budget.getSnapshot() })
    if (options.deferReconciliation) {
      emit({
        projectId,
        entityId: candidate.entityId,
        reconciliationDeferred: 'explicit batch boundary; reservations retained',
        reservationRetained: true
      })
    } else
      try {
        const reconciled = await app.budgetPricing.reconcile(app.budget)
        emit({ projectId, reconciled, budget: app.budget.getSnapshot() })
      } catch (error) {
        emit({
          projectId,
          reconciliationDeferred: error instanceof Error ? error.message : String(error),
          reservationRetained: true
        })
      }
    completed += 1
    results.push({
      entityId: candidate.entityId,
      revisionId: result.revisionId,
      judgeOutcome: result.judgeOutcome,
      requiresHumanReview: result.requiresHumanReview ?? false
    })
    if (result.judgeOutcome !== 'judged-pass') {
      emit({
        projectId,
        entityId: candidate.entityId,
        stoppedForReview: true,
        revisionId: result.revisionId
      })
      return { completed, stoppedForReview: candidate.entityId, results }
    }
  }
  return { completed, stoppedForReview: null, results }
}
