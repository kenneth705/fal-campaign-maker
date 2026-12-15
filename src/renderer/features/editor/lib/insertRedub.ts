import type { StoreApi } from 'zustand'
import type { AudioRedubSegment } from '@shared/domain/audio-redub'
import { EditorOpError } from '@shared/editor/ops'
import { buildRedubPlacement, type RedubPlacementResult } from '@shared/editor/redubPlacement'
import { ipc } from '../../../lib/ipc'
import { toast } from '../../../ui/kit/Toast'
import type { EditorStoreState } from '../store/types'

/**
 * Renderer glue for redub placement — the placement semantics live in the
 * pure @shared/editor/redubPlacement builder. Fetch succeeded-but-unplaced
 * redubs, place the ones whose segments are on the mounted timeline as ONE
 * applyExternal undo entry, then stamp placed_at (idempotent, disassembly's
 * pattern).
 */

export type PlaceRedubsOutcome = {
  placed: number
  withoutClips: number
  partiallyCovered: number
  overlap: boolean
}

const NOTHING_PLACED: PlaceRedubsOutcome = {
  placed: 0,
  withoutClips: 0,
  partiallyCovered: 0,
  overlap: false
}

export async function placeFinishedRedubs(
  store: StoreApi<EditorStoreState>,
  projectId: string,
  isDisposed: () => boolean = () => false
): Promise<PlaceRedubsOutcome> {
  const { redubs, knownResultRevisionIds } = await ipc.listAudioRedubs({ projectId })
  const ready = redubs.filter(
    (redub): redub is AudioRedubSegment & { resultRevisionId: string } =>
      redub.state === 'succeeded' &&
      redub.placedAt === null &&
      redub.resultRevisionId !== null &&
      redub.outputDurationSeconds !== null
  )
  if (ready.length === 0 || isDisposed()) return NOTHING_PLACED

  await store.getState().refreshMediaIndex()
  if (isDisposed()) return NOTHING_PLACED

  // Re-run replacement may only remove clips playing a KNOWN redub asset.
  // knownResultRevisionIds covers every take ever minted (redone rows point
  // only at their NEWEST asset, but the superseded take's clips must still be
  // replaceable).
  const redubRevisionIds = new Set(knownResultRevisionIds)

  // Synchronous against one document read — no interleaving (house pattern).
  const doc = store.getState().doc
  let result: RedubPlacementResult
  try {
    result = buildRedubPlacement(
      doc,
      ready.map((redub) => ({
        redubId: redub.id,
        segmentId: redub.segmentId,
        segmentStartSeconds: redub.segmentStartSeconds,
        segmentEndSeconds: redub.segmentEndSeconds,
        resultRevisionId: redub.resultRevisionId,
        outputDurationSeconds: redub.outputDurationSeconds ?? 0
      })),
      redubRevisionIds,
      () => crypto.randomUUID()
    )
  } catch (error) {
    if (error instanceof EditorOpError && error.code === 'INSERT_OVERLAP') {
      return { ...NOTHING_PLACED, overlap: true }
    }
    throw error
  }
  if (result.placedRedubIds.length === 0) {
    return {
      ...NOTHING_PLACED,
      withoutClips: result.segmentsWithoutClips.length,
      partiallyCovered: result.partiallyCovered.length
    }
  }
  store.getState().applyExternal(() => result.doc)

  // placed_at must never outrun the document: flush the save and only stamp
  // once the rewrite is durably on disk. If the flush leaves the doc dirty or
  // conflicted, the rows stay unplaced — the next sweep re-places idempotently
  // (stale redub clips are replaced, not duplicated).
  await store.getState().flushSave()
  const { save } = store.getState()
  if (save.dirty || save.conflict) {
    return {
      ...NOTHING_PLACED,
      withoutClips: result.segmentsWithoutClips.length,
      partiallyCovered: result.partiallyCovered.length
    }
  }
  await ipc.markAudioRedubsPlaced({ projectId, redubIds: result.placedRedubIds })
  return {
    placed: result.placedRedubIds.length,
    withoutClips: result.segmentsWithoutClips.length,
    partiallyCovered: result.partiallyCovered.length,
    overlap: false
  }
}

export function toastRedubPlacement(outcome: PlaceRedubsOutcome): void {
  if (outcome.overlap) {
    toast({
      title: 'Redubs not placed',
      detail: 'The Redub track is occupied at that spot — clear it and reopen the timeline.',
      tone: 'warning',
      sticky: true
    })
    return
  }
  if (outcome.placed > 0) {
    toast({
      title: `Redub placed on ${outcome.placed} line${outcome.placed === 1 ? '' : 's'}`,
      detail: 'Originals are muted on their stem track — unmute to A/B.',
      tone: 'success'
    })
  }
  if (outcome.partiallyCovered > 0) {
    toast({
      title: `${outcome.partiallyCovered} line${outcome.partiallyCovered === 1 ? '' : 's'} left as-is`,
      detail:
        'Their clips extend beyond the redubbed span — trim them back to the line and reopen the timeline to place.',
      tone: 'warning',
      sticky: true
    })
  }
}
