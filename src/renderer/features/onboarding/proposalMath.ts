import type { OnboardingProposal, SheetAttempt } from '@shared/domain/onboarding'

// Pure state math for the Cast/Locations proposal cards — extracted so the
// card state machine is testable without rendering. Card state derives from
// session data only; the sole local UI state anywhere is filmstrip selection.

export type CardMode = 'editing' | 'no-image' | 'generating' | 'gate' | 'approved' | 'failed'

export function cardMode(p: OnboardingProposal): CardMode {
  if (p.status !== 'approved') return 'editing'
  switch (p.sheet.imageStatus) {
    case 'none':
      return 'no-image'
    case 'queued':
    case 'generating':
      return 'generating'
    case 'ready':
      return 'gate'
    case 'approved':
      return 'approved'
    case 'failed':
      return 'failed'
  }
}

/** Proposals the stage shows — discards are gone, not greyed. */
export function visibleProposals(list: readonly OnboardingProposal[]): OnboardingProposal[] {
  return list.filter((p) => p.status !== 'discarded')
}

export function approvedCount(list: readonly OnboardingProposal[]): number {
  return visibleProposals(list).filter((p) => p.status === 'approved').length
}

/** Rail suffix like "2/4" — null when there is nothing to count yet. */
export function stageCount(list: readonly OnboardingProposal[]): string | null {
  const visible = visibleProposals(list)
  if (visible.length === 0) return null
  return `${approvedCount(list)}/${visible.length}`
}

/** Newest attempt that actually produced pixels, else the newest attempt. */
export function defaultAttemptIndex(attempts: readonly SheetAttempt[]): number {
  for (let i = attempts.length - 1; i >= 0; i--) {
    if (attempts[i]!.revisionId) return i
  }
  return Math.max(0, attempts.length - 1)
}

/** Approved locations whose master still isn't frozen — the ONLY thing that
 *  blocks leaving the Locations stage (masters block; coverage never does). */
export function unfrozenMasters(locations: readonly OnboardingProposal[]): string[] {
  return visibleProposals(locations)
    .filter((p) => p.status === 'approved' && p.sheet.approvedRevisionId === null)
    .map((p) => p.name)
}

/** Approved, speaking characters — the Voices stage's whole roster. */
export function speakingCharacters(
  characters: readonly OnboardingProposal[]
): OnboardingProposal[] {
  return visibleProposals(characters).filter(
    (p) => p.status === 'approved' && p.speaks && p.entityId !== null
  )
}

/** Coverage labels proposed by the LLM that don't have a view yet. */
export function pendingCoverageLabels(p: OnboardingProposal): string[] {
  const existing = new Set(p.coverageViews.map((v) => v.label.trim().toLowerCase()))
  return p.coverageLabels.filter((label) => !existing.has(label.trim().toLowerCase()))
}

/** A story that reads as a real script/prose vs. a bare logline. The Script
 *  stage collapses the former into a preview and offers drafting for the
 *  latter. Threshold is deliberately generous — a logline is a sentence or
 *  two; anything with real length or multi-paragraph structure is a story. */
export function storyIsSubstantial(story: string): boolean {
  const trimmed = story.trim()
  return trimmed.length >= 400 || trimmed.split(/\n\s*\n/).length >= 3
}

export type JudgeTone = 'pass' | 'fail' | 'unjudged'

export function judgeTone(score: number | null): JudgeTone {
  if (score === null) return 'unjudged'
  return score >= 7 ? 'pass' : 'fail'
}

export function judgeLabel(score: number | null): string {
  return score === null ? 'unjudged' : `VLM ${score}/10`
}

// ---- Character sheets (turnaround built from the approved portrait) --------

export const CHARACTER_SHEET_VIEW_LABEL = 'character sheet'

/** The entity view a built turnaround lands on — matched by label, case-insensitively,
 *  the same rule the backend uses to reuse it. */
export function characterSheetView<V extends { label: string }>(views: readonly V[]): V | null {
  return views.find((v) => v.label.trim().toLowerCase() === CHARACTER_SHEET_VIEW_LABEL) ?? null
}

export interface SheetIdentityCheck {
  facesDetected: number
  minCosine: number
  meanCosine: number
}

/** "4 faces · min cosine 0.72" — the SFace panel check vs. the approved portrait. */
export function sheetIdentityLabel(check: SheetIdentityCheck): string {
  const faces = `${check.facesDetected} face${check.facesDetected === 1 ? '' : 's'}`
  return `${faces} · min cosine ${check.minCosine.toFixed(2)}`
}

/** Amber below the SFace match threshold (or when no face was found at all). */
export function sheetIdentityOk(check: SheetIdentityCheck, threshold: number): boolean {
  return check.facesDetected > 0 && check.minCosine >= threshold
}
