import { describe, expect, it } from 'vitest'
import type { OnboardingProposal, SheetAttempt } from '@shared/domain/onboarding'
import {
  cardMode,
  characterSheetView,
  defaultAttemptIndex,
  judgeLabel,
  judgeTone,
  pendingCoverageLabels,
  sheetIdentityLabel,
  sheetIdentityOk,
  storyIsSubstantial,
  speakingCharacters,
  stageCount,
  unfrozenMasters,
  visibleProposals
} from './proposalMath'

const attempt = (over: Partial<SheetAttempt> = {}): SheetAttempt => ({
  jobId: over.jobId ?? crypto.randomUUID(),
  revisionId: null,
  critique: null,
  judgementScore: null,
  at: '2026-08-26T12:00:00.000Z',
  ...over
})

const proposal = (over: Partial<OnboardingProposal> = {}): OnboardingProposal => ({
  key: over.key ?? crypto.randomUUID(),
  name: 'Rob',
  description: 'human operative with dark hair',
  status: 'proposed',
  speaks: false,
  voiceProfile: null,
  coverageLabels: [],
  entityId: null,
  sheet: { viewId: null, imageStatus: 'none', approvedRevisionId: null, attempts: [] },
  sheetBuild: null,
  coverageViews: [],
  ...over
})

describe('cardMode', () => {
  it('is editing until the proposal is approved, regardless of sheet state', () => {
    expect(cardMode(proposal())).toBe('editing')
    expect(cardMode(proposal({ status: 'discarded' }))).toBe('editing')
  })

  it('walks the approved image pipeline', () => {
    const approved = (imageStatus: OnboardingProposal['sheet']['imageStatus']) =>
      cardMode(
        proposal({
          status: 'approved',
          sheet: { viewId: null, imageStatus, approvedRevisionId: null, attempts: [] }
        })
      )
    expect(approved('none')).toBe('no-image')
    expect(approved('queued')).toBe('generating')
    expect(approved('generating')).toBe('generating')
    expect(approved('ready')).toBe('gate')
    expect(approved('approved')).toBe('approved')
    expect(approved('failed')).toBe('failed')
  })
})

describe('defaultAttemptIndex', () => {
  it('picks the newest attempt that produced pixels', () => {
    const attempts = [
      attempt({ revisionId: 'r1' }),
      attempt({ revisionId: 'r2' }),
      attempt() // still generating
    ]
    expect(defaultAttemptIndex(attempts)).toBe(1)
  })

  it('falls back to the newest attempt, and 0 on empty', () => {
    expect(defaultAttemptIndex([attempt(), attempt()])).toBe(1)
    expect(defaultAttemptIndex([])).toBe(0)
  })
})

describe('stage math', () => {
  it('visibleProposals drops discards; stageCount reads approved/visible', () => {
    const list = [proposal({ status: 'approved' }), proposal(), proposal({ status: 'discarded' })]
    expect(visibleProposals(list)).toHaveLength(2)
    expect(stageCount(list)).toBe('1/2')
    expect(stageCount([])).toBeNull()
  })

  it('unfrozenMasters names only approved locations without a frozen still', () => {
    const list = [
      proposal({ name: 'Bar', status: 'approved' }), // approved, unfrozen → blocks
      proposal({
        name: 'Void',
        status: 'approved',
        sheet: { viewId: null, imageStatus: 'approved', approvedRevisionId: 'rev', attempts: [] }
      }),
      proposal({ name: 'Street' }) // merely proposed → never blocks
    ]
    expect(unfrozenMasters(list)).toEqual(['Bar'])
  })

  it('speakingCharacters requires approved + speaks + a real entity', () => {
    const list = [
      proposal({ name: 'Marc', status: 'approved', speaks: true, entityId: crypto.randomUUID() }),
      proposal({
        name: 'Silent',
        status: 'approved',
        speaks: false,
        entityId: crypto.randomUUID()
      }),
      proposal({ name: 'Ghost', status: 'proposed', speaks: true })
    ]
    expect(speakingCharacters(list).map((p) => p.name)).toEqual(['Marc'])
  })

  it('pendingCoverageLabels dedupes against created views case-insensitively', () => {
    const p = proposal({
      coverageLabels: ['Wide establishing', 'Night', 'Reverse angle'],
      coverageViews: [{ label: 'night', viewId: null, imageStatus: 'none', attempts: [] }]
    })
    expect(pendingCoverageLabels(p)).toEqual(['Wide establishing', 'Reverse angle'])
  })
})

describe('storyIsSubstantial', () => {
  it('treats loglines as insubstantial and long or multi-paragraph text as a story', () => {
    expect(storyIsSubstantial('A rabbit wakes up in a noir city.')).toBe(false)
    expect(storyIsSubstantial('x'.repeat(400))).toBe(true)
    expect(storyIsSubstantial('Act I.\n\nRob enters.\n\nAct II.')).toBe(true)
  })
})

describe('judge chips', () => {
  it('passes at 7, fails below, mutes unjudged', () => {
    expect(judgeTone(7)).toBe('pass')
    expect(judgeTone(6.5)).toBe('fail')
    expect(judgeTone(null)).toBe('unjudged')
    expect(judgeLabel(8)).toBe('VLM 8/10')
    expect(judgeLabel(null)).toBe('unjudged')
  })
})

describe('character sheets', () => {
  it('finds the sheet view by label, case-insensitively, like the backend', () => {
    const views = [{ label: 'Front' }, { label: '  character SHEET ' }, { label: 'Back' }]
    expect(characterSheetView(views)?.label).toBe('  character SHEET ')
    expect(characterSheetView([{ label: 'Front' }])).toBeNull()
  })

  it('formats the SFace identity line and flags below-threshold matches', () => {
    const good = { facesDetected: 4, minCosine: 0.72, meanCosine: 0.81 }
    expect(sheetIdentityLabel(good)).toBe('4 faces · min cosine 0.72')
    expect(sheetIdentityLabel({ facesDetected: 1, minCosine: 0.5, meanCosine: 0.5 })).toBe(
      '1 face · min cosine 0.50'
    )
    expect(sheetIdentityOk(good, 0.363)).toBe(true)
    expect(sheetIdentityOk({ facesDetected: 4, minCosine: 0.2, meanCosine: 0.6 }, 0.363)).toBe(
      false
    )
    // No face found at all is never "ok", whatever the cosine says.
    expect(sheetIdentityOk({ facesDetected: 0, minCosine: 1, meanCosine: 1 }, 0.363)).toBe(false)
  })
})
