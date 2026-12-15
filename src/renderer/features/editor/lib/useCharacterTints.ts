import { useEffect, useMemo, useState } from 'react'
import { effectiveCharacterColor } from '@shared/domain/character-colors'
import type { EditorClip } from '@shared/editor/document'
import { ipc } from '../../../lib/ipc'
import { useEntities } from '../../../data/resources'
import { useProjectStore } from '../../project/projectStore'

/**
 * Resolves a clip's character tint for the timeline: dialogue audio clips via
 * their segment's character tag, caption text clips via their own characterId.
 * One project-wide segment→character read (refetched on project snapshot
 * changes, which covers setCharacter undo/redo); character colors ride the
 * shared entities resource (invalidated by Library edits).
 */
export function useCharacterTints(projectId: string): (clip: EditorClip) => string | null {
  const entities = useEntities(projectId).data
  const snapshot = useProjectStore((state) => state.snapshot)
  const [segmentCharacters, setSegmentCharacters] = useState<Map<string, string | null>>(
    () => new Map()
  )

  useEffect(() => {
    let cancelled = false
    void ipc
      .listDialogueSegmentTags({ projectId })
      .then(({ segments }) => {
        if (cancelled) return
        setSegmentCharacters(new Map(segments.map((s) => [s.id, s.characterId])))
      })
      .catch(() => {
        // Tint is decorative; a failed read falls back to untinted rather
        // than keeping a map that may predate the command that just ran.
        if (!cancelled) setSegmentCharacters(new Map())
      })
    return () => {
      cancelled = true
    }
  }, [projectId, snapshot])

  const characterColors = useMemo(() => {
    const colors = new Map<string, string>()
    for (const { entity } of entities ?? []) {
      if (entity.type === 'character') colors.set(entity.id, effectiveCharacterColor(entity))
    }
    return colors
  }, [entities])

  return useMemo(
    () => (clip: EditorClip) => {
      const characterId =
        clip.kind === 'audio' && clip.segmentId
          ? (segmentCharacters.get(clip.segmentId) ?? null)
          : clip.kind === 'text'
            ? (clip.characterId ?? null)
            : null
      return characterId ? (characterColors.get(characterId) ?? null) : null
    },
    [segmentCharacters, characterColors]
  )
}
