import { describe, expect, it } from 'vitest'
import { extractLocalPathCandidates, extractWebLinks } from '@shared/campaign/chat-paths'

describe('extractLocalPathCandidates', () => {
  it('finds quoted paths, escaped spaces, and file URLs', () => {
    expect(extractLocalPathCandidates(
      'Use "/Users/ken/Brand Assets/logo.svg", ~/Campaign\\ Files/brief.md, and file:///Volumes/Shared%20Drive/mood.pdf.'
    )).toEqual([
      '/Users/ken/Brand Assets/logo.svg',
      '~/Campaign Files/brief.md',
      '/Volumes/Shared Drive/mood.pdf'
    ])
  })

  it('accepts an entire unquoted line with spaces as one candidate', () => {
    expect(extractLocalPathCandidates('/private/tmp/My Campaign/brief notes.md')).toEqual([
      '/private/tmp/My Campaign/brief notes.md'
    ])
    expect(extractLocalPathCandidates('file:///Users/ken/My Campaign/brief notes.md')).toEqual([
      '/Users/ken/My Campaign/brief notes.md'
    ])
  })

  it('deduplicates paths and ignores ordinary relative paths and web links', () => {
    expect(extractLocalPathCandidates('Import /Users/ken/logo.png and "/Users/ken/logo.png"; see https://example.com/logo.png'))
      .toEqual(['/Users/ken/logo.png'])
  })
})

describe('extractWebLinks', () => {
  it('finds unique http and https links without trailing sentence punctuation', () => {
    expect(extractWebLinks('See https://example.com/a.pdf, http://site.test/b and https://example.com/a.pdf.'))
      .toEqual(['https://example.com/a.pdf', 'http://site.test/b'])
  })
})
