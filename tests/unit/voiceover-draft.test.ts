import { describe, expect, it, vi } from 'vitest'
import type { FalQueueAdapter } from '@main/generation/adapter'
import type { Logger } from '@main/services/logger'
import { VoiceoverService } from '@main/services/voiceover'

class DraftAdapter implements FalQueueAdapter {
  readonly prompts: string[] = []
  readonly systemPrompts: string[] = []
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
    this.systemPrompts.push(String(input['system_prompt']))
    return { requestId: String(this.prompts.length) }
  }

  async status(): Promise<{ phase: 'completed' }> {
    return { phase: 'completed' }
  }

  async result(): Promise<unknown> {
    return { data: { output: this.outputs[this.resultIndex++] } }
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

function draftHarness(outputs: string[], sourceStory?: string) {
  const adapter = new DraftAdapter(outputs)
  const service = new VoiceoverService({
    adapter,
    logger,
    session: {
      getOpenProjectContext: () => ({
        db: {
          prepare: () => ({
            get: () => (sourceStory === undefined ? undefined : { source_story: sourceStory })
          })
        }
      })
    } as never,
    catalog: {} as never,
    media: {} as never,
    voices: {} as never
  })
  vi.spyOn(service, 'actBrief').mockReturnValue({
    actName: 'Act I',
    brief: 'ACT: Act I\n\nSCENE: The Message'
  })
  const save = vi.spyOn(service, 'saveNarrationSession').mockImplementation(() => undefined)
  return { adapter, service, save }
}

describe('VoiceoverService.draftNarration', () => {
  it('returns fenced narration and persists a panel-readable transcript', async () => {
    const reply = 'A complete pass:\n\n```narration\nThe rain remembered me.\n```'
    const { adapter, service, save } = draftHarness([reply])

    await expect(service.draftNarration('project-1', 'act-1')).resolves.toEqual({
      narration: 'The rain remembered me.',
      reply
    })
    expect(adapter.prompts).toHaveLength(1)
    expect(adapter.systemPrompts[0]).toContain('SCENE: The Message')
    expect(save).toHaveBeenCalledWith(
      'project-1',
      'act-1',
      [
        { role: 'user', content: adapter.prompts[0] },
        { role: 'assistant', content: reply }
      ],
      'The rain remembered me.'
    )
  })

  it('retries once with the raw output, then fails loudly when the block is still missing', async () => {
    const first = 'Whose point of view should this use?'
    const second = 'I still need more direction.'
    const { adapter, service, save } = draftHarness([first, second])

    await expect(service.draftNarration('project-1', 'act-1')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'The narration writer returned no narration block'
    })
    expect(adapter.prompts).toHaveLength(2)
    expect(adapter.prompts[1]).toContain(first)
    expect(adapter.prompts[1]).toContain('one fenced ```narration block')
    expect(save).not.toHaveBeenCalled()
  })
})

describe('narration factual grounding', () => {
  it('uses the exact saved edited draft for follow-up chat without changing fresh draft context', async () => {
    const { service, adapter } = draftHarness(['A suggestion.'], 'The crossing lasts three days.')
    const edited = '  Three days across the sea.\nWe kept our own words.  '
    vi.spyOn(service, 'getNarrationSession').mockReturnValue({
      transcript: [],
      narration: edited
    })
    const preview = service.previewNarrationDraft('project-1', 'act-1')
    await service.chat('project-1', 'act-1', [
      { role: 'assistant', content: '```narration\nNine days across the sea.\n```' },
      { role: 'user', content: 'Make the final sentence shorter.' }
    ])
    expect(adapter.systemPrompts[0]).toContain(`\n${edited}\n`)
    expect(adapter.systemPrompts[0]).toContain('superseding earlier assistant draft versions')
    expect(adapter.systemPrompts[0]).toContain('Never invent or alter facts')
    expect(adapter.prompts[0]).toContain('Nine days across the sea.')
    expect(preview.providerInput.system_prompt).not.toContain('CURRENT SAVED NARRATION DRAFT')
    expect(preview.providerInput.system_prompt).not.toContain(edited)
  })
  it('shares the full canonical story and grounding rules across preview, chat and drafted format repair', async () => {
    const story =
      'Act IV: Ten bots, four running and two out for repair during a heat dome.\n' +
      'Context '.repeat(100) +
      '\nAct V: The crossing lasts three days.'
    const { service, adapter } = draftHarness(
      [
        '```narration\nSupported chat.\n```',
        'Missing block',
        '```narration\nSupported draft.\n```'
      ],
      story
    )
    const preview = service.previewNarrationDraft('project-1', 'act-1')
    expect(adapter.prompts).toHaveLength(0)
    await service.chat('project-1', 'act-1', [{ role: 'user', content: 'Revise the narration.' }])
    await service.draftNarration('project-1', 'act-1')
    expect(adapter.systemPrompts).toEqual([
      preview.providerInput.system_prompt,
      preview.providerInput.system_prompt,
      preview.providerInput.system_prompt
    ])
    const context = preview.providerInput.system_prompt
    expect(context).toContain(story)
    expect(context).toContain(
      'Never invent or alter facts, dates, quantities/counts, durations, history, causes, or outcomes'
    )
    expect(context).toContain('Do not reveal future events or spoilers')
    expect(context).toContain('omit the disputed claim')
    expect(context).toContain('INNER lines; never restate or paraphrase')
    expect(context).toContain('roughly 150 spoken words per minute')
    expect(context).toContain('SCENE: The Message')
  })
  it.each([undefined, '', '   '])(
    'keeps absent or blank canon within supplied act without invented context: %s',
    (story) => {
      const { service } = draftHarness([], story)
      const context = service.previewNarrationDraft('project-1', 'act-1').providerInput
        .system_prompt
      expect(context).toContain('CANONICAL SOURCE STORY UNAVAILABLE')
      expect(context).toContain('Use only THE ACT below; do not invent missing facts or context.')
      expect(context).toContain('SCENE: The Message')
    }
  )
})
