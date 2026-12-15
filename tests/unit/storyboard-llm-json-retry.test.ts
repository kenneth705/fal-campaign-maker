import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { FalQueueAdapter } from '@main/generation/adapter'
import { StoryboardLlm, parseJson } from '@main/services/storyboard/llm'
import type { Logger } from '@main/services/logger'

class RetryAdapter implements FalQueueAdapter {
  readonly prompts: string[] = []
  private resultIndex = 0

  constructor(private readonly outputs: string[]) {}

  async uploadFile(): Promise<string> {
    throw new Error('not used')
  }

  async submit(
    _endpointId: string,
    input: Record<string, unknown>
  ): Promise<{ requestId: string }> {
    this.prompts.push(String(input['prompt']))
    return { requestId: String(this.prompts.length) }
  }

  async status(): Promise<{ phase: 'completed' }> {
    return { phase: 'completed' }
  }

  async result(): Promise<unknown> {
    return {
      output: this.outputs[this.resultIndex++],
      usage: { prompt_tokens: 1, completion_tokens: 1 }
    }
  }

  async cancel(): Promise<void> {}

  async download(): Promise<void> {
    throw new Error('not used')
  }
}

const logger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  flush: () => undefined,
  filePath: ''
}

describe('StoryboardLlm.submitJsonWithRetry', () => {
  it('includes the prior raw output and validation error in attempt two', async () => {
    const adapter = new RetryAdapter(['{"wrong":true}', '{"name":"Mara"}'])
    const llm = new StoryboardLlm({ adapter, logger })
    const schema = z.object({ name: z.string() })

    const result = await llm.submitJsonWithRetry('test/model', 'system', 'original prompt', (raw) =>
      parseJson(raw, schema)
    )

    expect(result.data).toEqual({ name: 'Mara' })
    expect(adapter.prompts).toHaveLength(2)
    expect(adapter.prompts[1]).toContain('{"wrong":true}')
    expect(adapter.prompts[1]).toContain('name: Invalid input: expected string')
    expect(adapter.prompts[1]).toContain('Respond with only valid JSON matching the schema.')
  })
})
