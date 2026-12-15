import { describe, expect, it, vi } from 'vitest'
import type { ImageJudgement } from '@shared/domain/image-judgement'
import type { ImageJudgeService } from './image-judge'
import { JudgedGenerationRunner, type JudgedAttempt } from './judged-generation-runner'
import type { Logger } from './logger'

function judgement(partial: Partial<ImageJudgement>): ImageJudgement {
  return {
    id: 'j1',
    candidateRevisionId: 'rev',
    rubricKind: 'character-sheet',
    status: 'judged',
    verdict: 'fail',
    score: 5,
    issues: [],
    critique: null,
    referenceRevisionIds: [],
    brief: 'b',
    judgeModel: 'anthropic/claude-sonnet-5',
    promptVersion: 'v1',
    errorMessage: null,
    createdAt: new Date().toISOString(),
    ...partial
  }
}

const logger: Logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn()
} as unknown as Logger

function makeRunner(verdicts: Array<Partial<ImageJudgement>>): {
  runner: JudgedGenerationRunner
  judgeCalls: Array<{ candidateRevisionId: string; priorCritiques?: string[] }>
} {
  const judgeCalls: Array<{ candidateRevisionId: string; priorCritiques?: string[] }> = []
  let call = 0
  const judge = {
    judgeImage: async (_projectId: string, input: never) => {
      judgeCalls.push(input)
      const verdict = verdicts[Math.min(call, verdicts.length - 1)]
      call += 1
      return judgement({
        ...verdict,
        candidateRevisionId: (input as { candidateRevisionId: string }).candidateRevisionId
      })
    }
  } as unknown as ImageJudgeService
  return { runner: new JudgedGenerationRunner({ judge, logger }), judgeCalls }
}

function makeGenerator(): {
  generateAttempt: (i: number, addendum: string | null) => Promise<{ jobId: string; revisionId: string }>
  addenda: Array<string | null>
} {
  const addenda: Array<string | null> = []
  return {
    addenda,
    generateAttempt: async (attemptIndex, retryAddendum) => {
      addenda.push(retryAddendum)
      return { jobId: `job-${attemptIndex}`, revisionId: `rev-${attemptIndex}` }
    }
  }
}

const baseParams = {
  projectId: 'p1',
  rubricKind: 'character-sheet' as const,
  brief: 'the brief',
  referenceRevisionIds: [],
  judgeEnabled: true
}

describe('JudgedGenerationRunner', () => {
  it('passes on attempt 2 and accumulates the retry addendum + prior critiques', async () => {
    const { runner, judgeCalls } = makeRunner([
      { verdict: 'fail', score: 5, issues: ['jukebox missing'], critique: 'add the jukebox' },
      { verdict: 'pass', score: 8 }
    ])
    const generator = makeGenerator()
    const onAttempt = vi.fn<(a: JudgedAttempt) => void>()

    const result = await runner.runJudged({ ...baseParams, ...generator, onAttempt })

    expect(result.outcome).toBe('judged-pass')
    expect(result.finalRevisionId).toBe('rev-1')
    expect(result.attempts).toHaveLength(2)
    expect(onAttempt).toHaveBeenCalledTimes(2)
    expect(generator.addenda[0]).toBeNull()
    expect(generator.addenda[1]).toContain('A PREVIOUS ATTEMPT FAILED ART-DIRECTION REVIEW')
    expect(generator.addenda[1]).toContain('- jukebox missing')
    expect(generator.addenda[1]).toContain('add the jukebox')
    expect(judgeCalls[1]?.priorCritiques).toEqual(['jukebox missing', 'add the jukebox'])
  })

  it('promotes the best-scoring attempt when all attempts fail', async () => {
    const { runner } = makeRunner([
      { verdict: 'fail', score: 3, issues: ['a'] },
      { verdict: 'fail', score: 6, issues: ['b'] },
      { verdict: 'fail', score: 4, issues: ['c'] }
    ])
    const result = await runner.runJudged({ ...baseParams, ...makeGenerator(), maxAttempts: 3 })
    expect(result.outcome).toBe('all-attempts-failed')
    expect(result.finalRevisionId).toBe('rev-1')
    expect(result.attempts).toHaveLength(3)
  })

  it('generates exactly once, unjudged, when the judge is disabled', async () => {
    const { runner, judgeCalls } = makeRunner([{ verdict: 'pass', score: 9 }])
    const generator = makeGenerator()
    const result = await runner.runJudged({ ...baseParams, ...generator, judgeEnabled: false })
    expect(result.outcome).toBe('unjudged')
    expect(result.attempts).toHaveLength(1)
    expect(result.attempts[0]?.judgement).toBeNull()
    expect(judgeCalls).toHaveLength(0)
  })

  it('returns unjudged (never auto-pass) when the judge errors', async () => {
    const { runner } = makeRunner([{ status: 'error', verdict: null, score: null }])
    const result = await runner.runJudged({ ...baseParams, ...makeGenerator() })
    expect(result.outcome).toBe('unjudged')
    expect(result.attempts).toHaveLength(1)
    expect(result.finalRevisionId).toBe('rev-0')
  })

  it('warns when two consecutive failures return identical issues', async () => {
    const warn = vi.fn()
    const { runner } = makeRunner([
      { verdict: 'fail', score: 5, issues: ['same problem'] },
      { verdict: 'fail', score: 5, issues: ['same problem'] },
      { verdict: 'fail', score: 5, issues: ['same problem'] }
    ])
    ;(logger.warn as ReturnType<typeof vi.fn>).mockClear()
    Object.assign(logger, { warn })
    await runner.runJudged({ ...baseParams, ...makeGenerator(), maxAttempts: 3 })
    expect(warn).toHaveBeenCalledWith(
      'Consecutive image judge failures returned identical issues',
      expect.objectContaining({ issues: ['same problem'] })
    )
  })
})
