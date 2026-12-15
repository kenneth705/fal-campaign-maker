import {
  MAX_JUDGED_ATTEMPTS,
  type ImageJudgement,
  type JudgeRubricKind
} from '@shared/domain/image-judgement'
import type { ImageJudgeService } from './image-judge'
import type { Logger } from './logger'

export interface JudgedGenerationRunnerOptions {
  judge: ImageJudgeService
  logger: Logger
}

export interface JudgedAttempt {
  attemptIndex: number
  jobId: string
  revisionId: string
  judgement: ImageJudgement | null
}

export interface RunJudgedParams {
  projectId: string
  rubricKind: JudgeRubricKind
  brief: string
  referenceRevisionIds: string[]
  referenceRoles?: Record<string, string>
  maxAttempts?: number
  judgeEnabled: boolean
  generateAttempt: (
    attemptIndex: number,
    retryAddendum: string | null
  ) => Promise<{ jobId: string; revisionId: string }>
  onAttempt?: (attempt: JudgedAttempt) => void
}

export interface RunJudgedResult {
  attempts: JudgedAttempt[]
  outcome: 'judged-pass' | 'all-attempts-failed' | 'unjudged'
  finalRevisionId: string
}

export class JudgedGenerationRunner {
  constructor(private readonly options: JudgedGenerationRunnerOptions) {}

  async runJudged(params: RunJudgedParams): Promise<RunJudgedResult> {
    const maxAttempts = params.maxAttempts ?? MAX_JUDGED_ATTEMPTS
    if (maxAttempts < 1) throw new Error('maxAttempts must be at least 1')

    const attempts: JudgedAttempt[] = []
    const priorCritiques: string[] = []
    let retryAddendum: string | null = null
    let previousFailIssues: string[] | null = null

    for (let attemptIndex = 0; attemptIndex < maxAttempts; attemptIndex += 1) {
      const generated = await params.generateAttempt(attemptIndex, retryAddendum)
      if (!params.judgeEnabled) {
        const attempt = { attemptIndex, ...generated, judgement: null }
        attempts.push(attempt)
        params.onAttempt?.(attempt)
        return { attempts, outcome: 'unjudged', finalRevisionId: generated.revisionId }
      }

      const judgement = await this.options.judge.judgeImage(params.projectId, {
        candidateRevisionId: generated.revisionId,
        brief: params.brief,
        referenceRevisionIds: params.referenceRevisionIds,
        ...(params.referenceRoles ? { referenceRoles: params.referenceRoles } : {}),
        rubricKind: params.rubricKind,
        priorCritiques
      })
      const attempt = { attemptIndex, ...generated, judgement }
      attempts.push(attempt)
      params.onAttempt?.(attempt)

      if (judgement.status === 'error') {
        return { attempts, outcome: 'unjudged', finalRevisionId: generated.revisionId }
      }
      if (judgement.verdict === 'pass') {
        return { attempts, outcome: 'judged-pass', finalRevisionId: generated.revisionId }
      }

      if (previousFailIssues && arraysEqual(previousFailIssues, judgement.issues)) {
        this.options.logger.warn('Consecutive image judge failures returned identical issues', {
          projectId: params.projectId,
          rubricKind: params.rubricKind,
          attemptIndex,
          issues: judgement.issues
        })
      }
      previousFailIssues = judgement.issues
      priorCritiques.push(...judgement.issues)
      if (judgement.critique) priorCritiques.push(judgement.critique)
      retryAddendum = retryPrompt(judgement)
    }

    const best = attempts.reduce((current, candidate) => {
      const currentScore = current.judgement?.score
      const candidateScore = candidate.judgement?.score
      if (candidateScore === null || candidateScore === undefined) return current
      if (currentScore === null || currentScore === undefined || candidateScore > currentScore) {
        return candidate
      }
      return current
    })
    return {
      attempts,
      outcome: 'all-attempts-failed',
      finalRevisionId: best.revisionId
    }
  }
}

function retryPrompt(judgement: ImageJudgement): string {
  const issues = judgement.issues.map((issue) => `- ${issue}`).join('\n')
  const critique = judgement.critique ? `\n${judgement.critique}` : ''
  return `A PREVIOUS ATTEMPT FAILED ART-DIRECTION REVIEW. You must fix:\n${issues}${critique}`
}

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}
