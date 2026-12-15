import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SCREENWRITING_GUIDANCE,
  MAX_SCREENWRITING_GUIDANCE_CHARS
} from '@shared/domain/storyboard'

// The shipped default guidance is a verbatim copy of one of the bake-off tiers
// (docs/guidance-bakeoff.md). It has to live inline — src/shared is bundled for
// the renderer, which has no filesystem — so this test is what keeps the copy and
// the archived source from drifting, and what catches a mangled backtick escape
// in the template literal (the doc contains `inline code` spans).
const SOURCE = 'skill/breakdown-guidance-deluxe-100.md'

describe('DEFAULT_SCREENWRITING_GUIDANCE', () => {
  it(`is byte-identical to ${SOURCE}`, () => {
    const archived = readFileSync(resolve(process.cwd(), SOURCE), 'utf8').replace(/\n+$/, '')
    expect(DEFAULT_SCREENWRITING_GUIDANCE).toBe(archived)
  })

  it('survives the guidance length cap with room to spare', () => {
    expect(DEFAULT_SCREENWRITING_GUIDANCE.length).toBeLessThan(MAX_SCREENWRITING_GUIDANCE_CHARS)
  })

  it('kept its inline code spans (escaping is intact)', () => {
    expect(DEFAULT_SCREENWRITING_GUIDANCE).toContain('`first-frame`')
    expect(DEFAULT_SCREENWRITING_GUIDANCE).toContain('`NAME: line`')
    expect(DEFAULT_SCREENWRITING_GUIDANCE).not.toContain('\\`')
  })
})
