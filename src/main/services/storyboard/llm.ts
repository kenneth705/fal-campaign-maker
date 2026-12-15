import { llmBreakdownSchema, type LlmBreakdown } from '@shared/domain/storyboard'
import type { z } from 'zod'
import type { StoryboardServiceOptions } from './drafts'

const wait = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds))

/** Output budget for breakdown/planning completions. Large boards with
 *  dialogue overflowed the old 16k cap (field-hit 2026-08-09: both retry
 *  attempts truncated mid-string at ~43k chars), and a REVISION of a 58-clip
 *  board plus a 10-clip act addition overflowed 32k (field-hit 2026-08-18 —
 *  reproduce-exactly output scales with board size). 64k is within the
 *  suggested breakdown models' completion limits (claude-opus-5: 128k). */
export const MAX_COMPLETION_TOKENS = 64_000
export const BREAKDOWN_TIMEOUT_MS = 15 * 60 * 1000
/** completion_tokens at/over this ⇒ the output was cut off at the cap. */
export const TRUNCATION_THRESHOLD = MAX_COMPLETION_TOKENS - 16

export class JsonRetryError extends Error {
  constructor(
    message: string,
    readonly rawOutputs: string[],
    readonly lastError: string,
    readonly truncated: boolean
  ) {
    super(message)
    this.name = 'JsonRetryError'
  }
}

export function parseJson<T>(
  raw: string,
  schema: z.ZodType<T>
): { success: true; data: T } | { success: false; error: string } {
  let stripped = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  const firstBrace = stripped.indexOf('{')
  const lastBrace = stripped.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace >= firstBrace)
    stripped = stripped.slice(firstBrace, lastBrace + 1)
  let value: unknown
  try {
    value = JSON.parse(stripped)
  } catch (error) {
    return { success: false, error: `JSON parse error: ${(error as Error).message}` }
  }
  const parsed = schema.safeParse(value)
  return parsed.success
    ? { success: true, data: parsed.data }
    : {
        success: false,
        error: parsed.error.issues
          .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
          .join('; ')
      }
}

export class StoryboardLlm {
  constructor(private readonly options: Pick<StoryboardServiceOptions, 'adapter' | 'logger'>) {}

  /**
   * One text round-trip to the OpenRouter endpoint.
   *
   * `options` defaults to the breakdown's sampling, so the breakdown and planning
   * callers are unaffected by construction. Enhance overrides all three: a
   * one-line rewrite wants low temperature, a small cap, and a short deadline.
   */
  async submitAndWait(
    modelId: string,
    systemPrompt: string,
    userPrompt: string,
    options?: {
      temperature?: number
      maxTokens?: number
      timeoutMs?: number
      onSubmitted?: (requestId: string) => void
    }
  ): Promise<{
    output: string
    usage: { inputTokens: number | null; outputTokens: number | null }
    /** Output hit the token cap — the text is unfinished, never a valid result. */
    truncated: boolean
  }> {
    const endpoint = 'openrouter/router'
    const maxTokens = options?.maxTokens ?? MAX_COMPLETION_TOKENS
    const timeoutMs = options?.timeoutMs ?? BREAKDOWN_TIMEOUT_MS
    const { requestId } = await this.options.adapter.submit(endpoint, {
      prompt: userPrompt,
      system_prompt: systemPrompt,
      model: modelId,
      temperature: options?.temperature ?? 0.4,
      max_tokens: maxTokens
    })
    options?.onSubmitted?.(requestId)
    // 15 minutes by default: a dense board (40+ clips, ~27k completion tokens)
    // regularly runs past six, and timing out discards a breakdown that was
    // still coming.
    const deadline = Date.now() + timeoutMs
    while (true) {
      if (Date.now() >= deadline) {
        try {
          await this.options.adapter.cancel(endpoint, requestId)
        } catch (error) {
          this.options.logger.warn('Storyboard breakdown cancellation failed', {
            requestId,
            error: error instanceof Error ? error.message : String(error)
          })
        }
        throw new Error(`Request timed out after ${Math.round(timeoutMs / 60_000)} minutes`)
      }
      const status = await this.options.adapter.status(endpoint, requestId)
      if (status.phase === 'completed') break
      await wait(1500)
    }
    const result = await this.options.adapter.result(endpoint, requestId)
    const root = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
    const data =
      root['data'] && typeof root['data'] === 'object'
        ? (root['data'] as Record<string, unknown>)
        : root
    if (typeof data['output'] !== 'string') throw new Error('Breakdown result has no output text')
    const usage =
      data['usage'] && typeof data['usage'] === 'object'
        ? (data['usage'] as Record<string, unknown>)
        : {}
    const token = (primary: string, alternate: string): number | null => {
      const value = usage[primary] ?? usage[alternate]
      return typeof value === 'number' && Number.isFinite(value) ? value : null
    }
    const outputTokens = token('completion_tokens', 'output_tokens')
    return {
      output: data['output'],
      usage: {
        inputTokens: token('prompt_tokens', 'input_tokens'),
        outputTokens
      },
      // Output at the cap means the model was cut off mid-sentence. Callers fail
      // loudly rather than persisting half a prompt (spec §12).
      // Same 16-token slack as TRUNCATION_THRESHOLD: providers report a hair
      // under the cap often enough that an exact comparison misses real cut-offs.
      truncated: outputTokens !== null && outputTokens >= maxTokens - 16
    }
  }

  async submitJsonWithRetry<T>(
    modelId: string,
    systemPrompt: string,
    userPrompt: string,
    parse: (raw: string) => { success: true; data: T } | { success: false; error: string },
    opts?: {
      temperature?: number
      maxTokens?: number
      timeoutMs?: number
      attempts?: number
      onSubmitted?: (requestId: string) => void
    }
  ): Promise<{
    data: T
    rawOutput: string
    usage: { inputTokens: number | null; outputTokens: number | null }
  }> {
    const attempts = opts?.attempts ?? 2
    if (attempts < 1) throw new Error('JSON submission attempts must be at least 1')
    const rawOutputs: string[] = []
    let lastError = ''
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const attemptPrompt =
        attempt === 0
          ? userPrompt
          : `${userPrompt}\n\nYour previous response failed validation: ${lastError}\n\nPrevious raw output:\n${rawOutputs[attempt - 1]}\n\nRespond with only valid JSON matching the schema.`
      const response = await this.submitAndWait(modelId, systemPrompt, attemptPrompt, {
        ...(opts?.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(opts?.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts?.onSubmitted ? { onSubmitted: opts.onSubmitted } : {})
      })
      rawOutputs.push(response.output)
      const parsed = parse(response.output)
      if (parsed.success) {
        return { data: parsed.data, rawOutput: response.output, usage: response.usage }
      }
      lastError = parsed.error
      const effectiveMaxTokens = opts?.maxTokens ?? MAX_COMPLETION_TOKENS
      if (
        response.usage.outputTokens != null &&
        response.usage.outputTokens >= effectiveMaxTokens - 16
      ) {
        throw new JsonRetryError(
          `The model output hit the ${effectiveMaxTokens.toLocaleString()}-token limit and was cut off.`,
          rawOutputs,
          lastError,
          true
        )
      }
    }
    throw new JsonRetryError(
      `The model output did not match the required JSON schema: ${lastError}`,
      rawOutputs,
      lastError,
      false
    )
  }

  parseBreakdown(
    raw: string
  ): { success: true; data: LlmBreakdown } | { success: false; error: string } {
    return parseJson(raw, llmBreakdownSchema)
  }
}
