import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CampaignService } from './service'

describe('campaign chat local paths', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  function harness(confirm: boolean) {
    const messages: Array<{ role: string; text: string }> = []
    const store = {
      appendMessage: vi.fn((_id: string, message: { role: string; text: string }) => messages.push(message)),
      listDeliverables: vi.fn().mockReturnValue([]),
      listConcepts: vi.fn().mockReturnValue([])
    }
    const campaign = { id: 'campaign', stage: 'brief', brief: { readyForConcepts: false } }
    const service = Object.create(CampaignService.prototype) as CampaignService
    const addRoot = vi.fn()
    const importPaths = vi.fn().mockResolvedValue('')
    const interviewTurn = vi.fn().mockResolvedValue(undefined)
    Reflect.set(service, 'deps', { confirmImport: vi.fn().mockResolvedValue(confirm), pathAuthorizer: { addRoot } })
    Reflect.set(service, 'context', () => ({ store, campaign, projectPath: '/tmp' }))
    Reflect.set(service, 'mentionables', () => [])
    Reflect.set(service, 'changed', vi.fn())
    Reflect.set(service, 'notify', (_id: string, text: string) => messages.push({ role: 'assistant', text }))
    Reflect.set(service, 'visibleImages', () => [])
    Reflect.set(service, 'withBusy', (_id: string, _label: string, task: () => Promise<void>) => task())
    Reflect.set(service, 'interviewTurn', interviewTurn)
    Reflect.set(service, 'importPaths', importPaths)
    Reflect.set(service, 'state', () => ({ projectId: 'project' }))
    return { service, messages, addRoot, importPaths, interviewTurn }
  }

  it('confirms an existing path before authorizing and importing it', async () => {
    const root = mkdtempSync('/private/tmp/campaign-chat-path-')
    roots.push(root)
    const file = join(root, 'my logo.png')
    writeFileSync(file, 'image')
    const test = harness(true)
    await test.service.sendMessage('project', `Use "${file}"`, [])
    expect(test.addRoot).toHaveBeenCalledWith(file)
    expect(test.importPaths).toHaveBeenCalledWith('project', [file], false)
    expect(test.interviewTurn).toHaveBeenCalledOnce()
  })

  it('keeps a declined path out of imports and passes web-link context only to the agent', async () => {
    const root = mkdtempSync('/private/tmp/campaign-chat-path-')
    roots.push(root)
    const file = join(root, 'reference.png')
    writeFileSync(file, 'image')
    const test = harness(false)
    await test.service.sendMessage('project', `${file}\n${join(root, 'missing.png')}\nhttps://example.com/asset`, [])
    expect(test.addRoot).not.toHaveBeenCalled()
    expect(test.importPaths).not.toHaveBeenCalled()
    expect(test.messages.some((message) => message.text.includes('Skipped importing'))).toBe(true)
    expect(test.messages.some((message) => message.text.includes("I couldn't find:"))).toBe(true)
    expect(test.messages.some((message) => message.text.includes("I can't download web links"))).toBe(false)
    expect(test.interviewTurn.mock.calls[0]?.[1]).toContain('https://example.com/asset')
    expect(test.interviewTurn.mock.calls[0]?.[1]).toContain('if a link is just a destination/CTA URL, treat it as information')
  })

  it('treats a CTA destination as information without a canned chat reply', async () => {
    const test = harness(true)
    await test.service.sendMessage('project', 'Send people to https://example.com/signup', [])
    expect(test.messages).toHaveLength(1)
    expect(test.messages[0]).toMatchObject({ role: 'user', text: 'Send people to https://example.com/signup' })
    expect(test.interviewTurn.mock.calls[0]?.[1]).toContain('https://example.com/signup')
  })
})
