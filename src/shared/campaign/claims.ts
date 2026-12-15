/**
 * Claim guard for spoken / on-screen copy (demo polish 2026-10-01): copy may
 * only make superlative, comparative or numeric performance claims that the
 * brief's approved claims list (or required copy) already contains. Pure.
 */
import type { CampaignBrief } from './domain'

/** Claim-shaped phrases (lower-case regex sources). */
const CLAIM_PATTERNS: RegExp[] = [
  /\b(?:fastest|quickest|highest|best|greatest|cheapest|lowest|smartest|strongest|sharpest|largest|biggest|most\s+(?:advanced|powerful|realistic|capable|accurate|reliable|affordable|cinematic|efficient))\b(?:[-\s]+(?:quality|performing|rated|resolution|fidelity))?/gi,
  /\b(?:number\s+one|no\.\s*1|#1|world'?s\s+first|first[-\s]ever|industry[-\s]leading|best[-\s]in[-\s]class|state[-\s]of[-\s]the[-\s]art|unmatched|unrivall?ed|unbeatable|top[-\s]rated|leading)\b/gi,
  /\b(?:faster|better|cheaper|sharper|more\s+realistic)\s+than\b(?:\s+\w+){0,3}/gi,
  /\b\d+(?:\.\d+)?\s*(?:%|x\b|×|times\s+(?:faster|cheaper|better))/gi
]

const UNAPPROVED = /\b(?:unconfirmed|unverified|tbc|tbd|to\s+be\s+confirmed|pending|not\s+approved|do\s+not\s+use)\b/i

const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}%#×]+/gu, ' ').replace(/\s+/g, ' ').trim()

/** The approved claim text the copy may draw on (claims list + required copy). */
export function approvedClaimText(brief: Pick<CampaignBrief, 'claims' | 'requiredCopy'>): string {
  return norm(
    [
      ...brief.claims.filter((c) => c.claim.trim() && !UNAPPROVED.test(c.claim) && !UNAPPROVED.test(c.evidence ?? '')).map((c) => c.claim),
      ...brief.requiredCopy
    ].join(' \n ')
  )
}

/** Claim phrases in `text` that the approved claims do not contain (deduplicated, as written). */
export function unsupportedClaims(text: string, brief: Pick<CampaignBrief, 'claims' | 'requiredCopy'>): string[] {
  const approved = approvedClaimText(brief)
  const found = new Map<string, string>()
  for (const re of CLAIM_PATTERNS) {
    for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
      const phrase = m[0].trim()
      const key = norm(phrase)
      if (!key || found.has(key)) continue
      // Approved when the phrase (or its claim word) appears in an approved claim.
      const head = key.split(' ').slice(0, key.startsWith('most ') ? 2 : 1).join(' ')
      if (approved.includes(key) || (head.length > 3 && approved.includes(head))) continue
      found.set(key, phrase)
    }
  }
  return [...found.values()]
}

/** Prompt rule shared by every copy-writing call. */
export function claimRule(brief: Pick<CampaignBrief, 'claims' | 'requiredCopy'>): string {
  const ok = brief.claims.filter((c) => c.claim.trim() && !UNAPPROVED.test(c.claim) && !UNAPPROVED.test(c.evidence ?? '')).map((c) => `“${c.claim.trim()}”`)
  return `CLAIMS: spoken and on-screen copy may only make performance, quality, speed, price, ranking or numeric claims (superlatives like fastest / best / highest-quality, comparisons, multipliers, percentages) that appear in the approved claims list: ${ok.length ? ok.join('; ') : '(none — use no such claims)'}. Describe the product concretely instead (what it does, what you see).`
}
