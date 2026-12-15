import { Fragment, type ReactNode } from 'react'

// Minimal markdown renderer for the exact constructs the planning prompt
// whitelists: **bold**, `inline code`, "- " bullet lists, and fenced code
// blocks. Everything else renders as plain text. Pure React elements — no
// innerHTML, so CSP-safe by construction and no dependency needed.

function inline(text: string, keyPrefix: string): ReactNode[] {
  // Split on **bold** and `code` spans, longest-first so ** wins over *.
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return parts.map((part, i) => {
    const key = `${keyPrefix}-${i}`
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={key} className="font-semibold text-neutral-100">
          {part.slice(2, -2)}
        </strong>
      )
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code key={key} className="rounded bg-black/40 px-1 py-0.5 font-mono text-[0.85em]">
          {part.slice(1, -1)}
        </code>
      )
    }
    return <Fragment key={key}>{part}</Fragment>
  })
}

export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = []
  const lines = text.split('\n')
  let i = 0
  let blockIndex = 0

  while (i < lines.length) {
    const line = lines[i] as string

    if (/^```/.test(line)) {
      const code: string[] = []
      i += 1
      while (i < lines.length && !/^```/.test(lines[i] as string)) {
        code.push(lines[i] as string)
        i += 1
      }
      i += 1 // closing fence (or EOF)
      blocks.push(
        <pre
          key={blockIndex++}
          className="overflow-x-auto whitespace-pre-wrap rounded bg-black/40 p-2 font-mono text-[11px] leading-relaxed"
        >
          {code.join('\n')}
        </pre>
      )
      continue
    }

    if (/^\s*-\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*-\s+/.test(lines[i] as string)) {
        items.push((lines[i] as string).replace(/^\s*-\s+/, ''))
        i += 1
      }
      blocks.push(
        <ul key={blockIndex++} className="list-disc space-y-0.5 pl-5">
          {items.map((item, j) => (
            <li key={j}>{inline(item, `li-${blockIndex}-${j}`)}</li>
          ))}
        </ul>
      )
      continue
    }

    if (!line.trim()) {
      i += 1
      continue
    }

    const paragraph: string[] = []
    while (
      i < lines.length &&
      (lines[i] as string).trim() &&
      !/^```/.test(lines[i] as string) &&
      !/^\s*-\s+/.test(lines[i] as string)
    ) {
      paragraph.push(lines[i] as string)
      i += 1
    }
    blocks.push(<p key={blockIndex++}>{inline(paragraph.join('\n'), `p-${blockIndex}`)}</p>)
  }

  return <div className="space-y-2 whitespace-pre-wrap [&_pre]:whitespace-pre-wrap">{blocks}</div>
}
