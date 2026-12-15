import type { EditorClip } from './document'

/**
 * A/V link lifecycle rules (docs/plan.md "Editor Rebuild"):
 * - insert video-with-audio → both clips minted with one fresh linkId
 * - detach → linkId nulled on every group member
 * - split at t → left halves keep the original linkId, right halves share a fresh one
 * - duplicate → copies get a fresh shared linkId
 * - a group reduced to one member has its linkId nulled (normalize pass)
 */

export function membersOfLink(clips: EditorClip[], linkId: string): EditorClip[] {
  return clips.filter((clip) => clip.linkId === linkId)
}

export function linkPartnerIds(clips: EditorClip[], clipId: string): string[] {
  const clip = clips.find((candidate) => candidate.id === clipId)
  if (!clip || clip.linkId === null) return []
  const linkId = clip.linkId
  return clips
    .filter((candidate) => candidate.linkId === linkId && candidate.id !== clipId)
    .map((candidate) => candidate.id)
}

/** Null out linkIds on groups that no longer have at least two members. */
export function normalizeLinks(clips: EditorClip[]): EditorClip[] {
  const memberCount = new Map<string, number>()
  for (const clip of clips) {
    if (clip.linkId === null) continue
    memberCount.set(clip.linkId, (memberCount.get(clip.linkId) ?? 0) + 1)
  }
  let changed = false
  const normalized = clips.map((clip) => {
    if (clip.linkId !== null && (memberCount.get(clip.linkId) ?? 0) < 2) {
      changed = true
      return { ...clip, linkId: null }
    }
    return clip
  })
  return changed ? normalized : clips
}
