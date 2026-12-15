import { clsx } from 'clsx'
import { AlertCircle, Info, Undo2 } from 'lucide-react'
import type { CampaignMessage } from '@shared/campaign/domain'
import { Chip } from '../../../ui/kit'
import { Markdown } from '../../../ui/Markdown'

export interface ChatMessageProps {
  message: CampaignMessage
  /** Needed to address attached images. */
  projectId: string | null
  /** Change set still undoable (applied, not undone). */
  canUndo: boolean
  onUndo: (changeSetId: string) => void
  candidateLabel: (id: string) => string
  onPickCandidate: (id: string) => void
  disabled: boolean
}

export function ChatMessage({
  message,
  projectId,
  canUndo,
  onUndo,
  candidateLabel,
  onPickCandidate,
  disabled
}: ChatMessageProps) {
  const { meta } = message
  const kind = meta.kind

  if (kind === 'status' || kind === 'error' || message.role === 'system') {
    const isError = kind === 'error'
    return (
      <li
        className={clsx(
          'flex items-start gap-1.5 px-1 text-[11px]',
          isError ? 'text-amber-300' : 'text-neutral-500'
        )}
      >
        {isError ? (
          <AlertCircle size={11} className="mt-0.5 shrink-0" aria-hidden />
        ) : (
          <Info size={11} className="mt-0.5 shrink-0" aria-hidden />
        )}
        <span className="whitespace-pre-wrap">{message.text}</span>
      </li>
    )
  }

  const mine = message.role === 'user'
  return (
    <li className={clsx('flex flex-col gap-1', mine ? 'items-end' : 'items-start')}>
      {meta.scopeLabel && (
        <Chip tone="accent" title="What this change applies to">
          {meta.scopeLabel}
        </Chip>
      )}
      <div
        className={clsx(
          'max-w-[88%] rounded-2xl px-3 py-2 text-sm',
          mine
            ? 'rounded-br-md bg-accent/25 text-white'
            : 'rounded-bl-md bg-white/[0.06] text-neutral-100'
        )}
      >
        {mine ? (
          <p className="whitespace-pre-wrap">{message.text}</p>
        ) : (
          <Markdown text={message.text} />
        )}
      </div>
      {meta.attachments && meta.attachments.length > 0 && projectId && (
        <div className="flex max-w-[88%] flex-wrap justify-end gap-1.5" aria-label="Attached images">
          {meta.attachments.filter((a) => a.source !== 'app').map((a) => (
            <img
              key={a.file}
              src={`falmm-media://chatimg/${projectId}/${a.file}`}
              alt={a.name}
              title={a.name}
              className="hairline h-16 max-w-[8rem] rounded-lg object-cover"
            />
          ))}
        </div>
      )}
      {meta.ambiguousCandidates && meta.ambiguousCandidates.length > 0 && (
        <div
          className="flex max-w-[88%] flex-wrap gap-1.5"
          role="group"
          aria-label="Which one did you mean?"
        >
          {meta.ambiguousCandidates.map((id) => (
            <button
              key={id}
              type="button"
              disabled={disabled}
              onClick={() => onPickCandidate(id)}
              className="hairline rounded-full bg-white/[0.04] px-2.5 py-1 text-xs text-neutral-200 transition-colors hover:border-accent/50 hover:bg-accent/15 disabled:opacity-50"
            >
              {candidateLabel(id)}
            </button>
          ))}
        </div>
      )}
      {meta.attachments?.some((a) => a.source === 'app') && (
        <p className="px-1 text-[10px] text-neutral-500" title={meta.attachments.filter((a) => a.source === 'app').map((a) => a.name).join('\n')}>
          Shared {meta.attachments.filter((a) => a.source === 'app').length} render(s) of what you’re looking at
        </p>
      )}
      {meta.changeSetId && canUndo && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => onUndo(meta.changeSetId!)}
          className="flex items-center gap-1 rounded px-1 text-[11px] text-neutral-400 underline-offset-2 hover:text-white hover:underline disabled:opacity-50"
        >
          <Undo2 size={11} aria-hidden /> Undo
        </button>
      )}
    </li>
  )
}
