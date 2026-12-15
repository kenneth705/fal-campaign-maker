import '@testing-library/jest-dom/vitest'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Markdown } from './Markdown'

describe('Markdown', () => {
  it('renders bold and inline code', () => {
    render(<Markdown text={'This is **important** and `code`.'} />)
    expect(screen.getByText('important').tagName).toBe('STRONG')
    expect(screen.getByText('code').tagName).toBe('CODE')
  })

  it('renders dashed lists as bullet items', () => {
    render(<Markdown text={'Plan:\n- first beat\n- second beat'} />)
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('first beat')
  })

  it('renders fenced code blocks verbatim', () => {
    const { container } = render(
      <Markdown text={'Example prompt:\n```\nA courier runs, **not bold here**\n```'} />
    )
    const pre = container.querySelector('pre')
    expect(pre).not.toBeNull()
    expect(pre?.textContent).toBe('A courier runs, **not bold here**')
  })

  it('renders an unterminated fence without crashing', () => {
    const { container } = render(<Markdown text={'```\nunclosed fence'} />)
    expect(container.querySelector('pre')?.textContent).toBe('unclosed fence')
  })

  it('falls back to plain paragraphs for unsupported syntax', () => {
    render(<Markdown text={'# Not a heading\nJust text.'} />)
    expect(screen.getByText(/# Not a heading/)).toBeInTheDocument()
    expect(document.querySelector('h1')).toBeNull()
  })
})
