/**
 * Caption commands (RF-EDIT W10): the two W8 engines get their call sites.
 *
 * - Import SRT/ASS: openTextFileDialog → parseSubtitleFile →
 *   buildCaptionImportOps → ONE applyExternal. Skipped cues and parser
 *   warnings toast loudly (spec §12).
 * - Seed from dialogue: fan out getAudioDisassembly per distinct segmentId on
 *   the doc's audio clips (the per-clip channel is the only segment source —
 *   results are merged by segment id), then buildCaptionSeedOps → ONE
 *   applyExternal. Counts + missing segments toast.
 */
import type { StoreApi } from 'zustand'
import type { AudioDialogueSegment } from '@shared/domain/audio-disassembly'
import { buildCaptionImportOps } from '@shared/editor/importCaptions'
import { applyOp } from '@shared/editor/ops'
import { buildCaptionSeedOps } from '@shared/editor/seedCaptions'
import { parseSubtitleFile } from '@shared/subtitles'
import { ipc } from '../../../lib/ipc'
import { toast } from '../../../ui/kit/Toast'
import { listEditorFontFamilies } from '../preview-engine/font-loader'
import type { EditorStoreState } from '../store/types'

export async function importCaptionsFromFile(store: StoreApi<EditorStoreState>): Promise<void> {
  try {
    const { file } = await ipc.openTextFileDialog({
      title: 'Import captions',
      filters: [{ name: 'Subtitles', extensions: ['srt', 'ass'] }]
    })
    if (!file) return // user cancelled

    const parsed = parseSubtitleFile({ fileName: file.name, input: file.data })
    const knownFontFamilies = await listEditorFontFamilies().catch(() => [])
    const state = store.getState()
    const result = buildCaptionImportOps({
      document: state.doc,
      cues: parsed.cues,
      playHeight: state.doc.settings.height,
      knownFontFamilies,
      mintId: () => globalThis.crypto.randomUUID()
    })
    if (result.created === 0) {
      toast({
        tone: 'error',
        title:
          parsed.skippedCueCount > 0
            ? `No usable cues in ${file.name} (${parsed.skippedCueCount} skipped).`
            : `No cues found in ${file.name}.`
      })
      return
    }
    state.applyExternal((doc) => result.ops.reduce((acc, op) => applyOp(acc, op), doc))

    const notes: string[] = [`${result.created} caption${result.created === 1 ? '' : 's'} imported`]
    if (parsed.skippedCueCount > 0) notes.push(`${parsed.skippedCueCount} cue(s) skipped`)
    toast({ tone: 'success', title: notes.join(' · ') })
    for (const warning of [...parsed.warnings, ...result.warnings]) toast({ tone: 'warning', title: warning })
  } catch (error) {
    toast({ tone: 'error', title: error instanceof Error ? error.message : String(error) })
  }
}

export async function seedCaptionsFromDialogue(
  store: StoreApi<EditorStoreState>,
  projectId: string
): Promise<void> {
  try {
    const state = store.getState()
    const segmentIds = [
      ...new Set(
        state.doc.timeline.clips
          .filter((clip) => clip.kind === 'audio' && clip.segmentId !== null)
          .map((clip) => (clip.kind === 'audio' ? clip.segmentId! : ''))
      )
    ]
    if (segmentIds.length === 0) {
      toast({ tone: 'info', title: 'No dialogue segments on this timeline — run Disassemble first.' })
      return
    }

    // Each call returns its whole disassembly's segments; merge by id and stop
    // asking once a segment is already covered.
    const segmentById = new Map<string, AudioDialogueSegment>()
    for (const segmentId of segmentIds) {
      if (segmentById.has(segmentId)) continue
      try {
        const result = await ipc.getAudioDisassembly({ projectId, segmentId })
        for (const segment of result.segments) segmentById.set(segment.id, segment)
      } catch {
        // missing disassembly rows surface via missingSegmentIds below
      }
    }

    const result = buildCaptionSeedOps({
      document: store.getState().doc,
      segments: [...segmentById.values()],
      mintId: () => globalThis.crypto.randomUUID()
    })
    if (result.ops.length > 0) {
      store.getState().applyExternal((doc) => result.ops.reduce((acc, op) => applyOp(acc, op), doc))
    }

    const notes: string[] = []
    if (result.created > 0) notes.push(`${result.created} created`)
    if (result.updated > 0) notes.push(`${result.updated} updated`)
    if (result.removedStale > 0) notes.push(`${result.removedStale} stale removed`)
    if (notes.length === 0) notes.push('captions already up to date')
    toast({ tone: 'success', title: `Captions: ${notes.join(' · ')}` })
    if (result.missingSegmentIds.length > 0) {
      toast({
        tone: 'error',
        title: `${result.missingSegmentIds.length} segment(s) have no stored dialogue data — those captions were not seeded.`
      })
    }
  } catch (error) {
    toast({ tone: 'error', title: error instanceof Error ? error.message : String(error) })
  }
}
