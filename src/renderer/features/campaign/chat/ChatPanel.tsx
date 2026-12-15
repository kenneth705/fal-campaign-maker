import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Camera, Loader2, MessageSquare, Paperclip, SendHorizontal, X } from 'lucide-react'
import { ipc } from '../../../lib/ipc'
import { useCampaignRenderer } from '../preview/RendererProvider'
import type { CampaignMessage } from '@shared/campaign/domain'
import { IconButton } from '../../../ui/kit'
import { useCampaignStore, type ChatImage } from '../campaignStore'
import { thumbnailTime } from '../preview/thumbnail-service'
import { renderViews, tilesInView } from './render-sheet'
import { MentionChips, MentionTextarea, useMentionAssets } from '../mentions/MentionTextarea'

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
const MAX_IMAGES = 4

async function toChatImage(file: Blob, name: string): Promise<ChatImage | null> {
  const mime = IMAGE_TYPES.find((t) => t === file.type)
  if (!mime || file.size > 15 * 1024 * 1024) return null
  const bytes = new Uint8Array(await file.arrayBuffer())
  return { name, mime, bytes, previewUrl: URL.createObjectURL(file) }
}
import { ChatMessage } from './ChatMessage'
import { ScopeBar } from './ScopeBar'
import { QuickActions } from './QuickActions'

const EMPTY_MESSAGES: CampaignMessage[] = []

/** The user request that preceded message `index` (for re-sending after a clarification). */
function previousUserText(messages: readonly CampaignMessage[], index: number): string | null {
  for (let i = index - 1; i >= 0; i--) {
    const m = messages[i]
    if (m && m.role === 'user') return m.text
  }
  return null
}

export function ChatPanel() {
  const messages = useCampaignStore((s) => s.state?.messages ?? EMPTY_MESSAGES)
  const deliverables = useCampaignStore((s) => s.state?.deliverables)
  const changeSets = useCampaignStore((s) => s.state?.changeSets)
  const serverBusy = useCampaignStore((s) => s.state?.busy ?? null)
  const sending = useCampaignStore((s) => s.sending)
  const lastRequest = useCampaignStore((s) => s.lastRequest)
  const sendMessage = useCampaignStore((s) => s.sendMessage)
  const setSelection = useCampaignStore((s) => s.setSelection)
  const undo = useCampaignStore((s) => s.undo)
  const [draft, setDraft] = useState('')
  const [images, setImages] = useState<ChatImage[]>([])
  const [capturing, setCapturing] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const projectId = useCampaignStore((s) => s.projectId)
  const mentionAssets = useMentionAssets()
  const selection = useCampaignStore((s) => s.selection)
  const renderer = useCampaignRenderer()

  // Unsent drafts survive a relaunch (per-viewer convenience; storage may be unavailable).
  const draftKey = projectId ? `campaign-draft:${projectId}` : null
  useEffect(() => {
    if (!draftKey) return
    try {
      const saved = localStorage.getItem(draftKey)
      if (saved) setDraft((cur) => cur || saved)
    } catch {
      // storage unavailable — nothing to restore
    }
  }, [draftKey])
  useEffect(() => {
    if (!draftKey) return
    try {
      if (draft) localStorage.setItem(draftKey, draft)
      else localStorage.removeItem(draftKey)
    } catch {
      // storage unavailable — draft lives only in memory
    }
  }, [draftKey, draft])

  const addFiles = useCallback(async (files: Array<{ blob: Blob; name: string }>) => {
    const next = (await Promise.all(files.map((f) => toChatImage(f.blob, f.name)))).filter((x): x is ChatImage => x !== null)
    if (next.length) setImages((cur) => [...cur, ...next].slice(0, MAX_IMAGES))
  }, [])

  const removeImage = (url: string) =>
    setImages((cur) => {
      URL.revokeObjectURL(url)
      return cur.filter((i) => i.previewUrl !== url)
    })

  /** Attach what the user is looking at: full-resolution renders of the selected tiles. */
  const attachSelected = useCallback(async () => {
    if (renderer.kind !== 'ready' || !projectId) return
    setCapturing(true)
    try {
      const views = (deliverables ?? []).filter((d) => selection.includes(d.id)).slice(0, MAX_IMAGES)
      const shots: Array<{ blob: Blob; name: string }> = []
      for (const d of views) {
        const { doc } = await ipc.campaignGetDocument({ projectId, documentId: d.documentId })
        if (doc.design) {
          // HyperFrames design: the HTML capture (the WebGPU compositor has no layers for it).
          const [view] = await renderViews(renderer.renderer, projectId, d)
          if (view) {
            URL.revokeObjectURL(view.previewUrl)
            shots.push({ blob: new Blob([view.bytes as Uint8Array<ArrayBuffer>], { type: view.mime }), name: `${d.label} r${d.headRevision}.jpg` })
          }
          continue
        }
        const { image } = await renderer.renderer.capture(doc, thumbnailTime(doc))
        const canvas = new OffscreenCanvas(image.width, image.height)
        canvas.getContext('2d')?.putImageData(image, 0, 0)
        shots.push({ blob: await canvas.convertToBlob({ type: 'image/png' }), name: `${d.label} r${d.headRevision}.png` })
      }
      await addFiles(shots)
    } finally {
      setCapturing(false)
    }
  }, [renderer, projectId, deliverables, selection, addFiles])
  const listRef = useRef<HTMLOListElement>(null)

  const working = sending || serverBusy !== null
  const labelById = useMemo(
    () => new Map((deliverables ?? []).map((d) => [d.id, `${d.label} · ${d.width}×${d.height}`])),
    [deliverables]
  )
  const undoable = useMemo(
    () =>
      new Set(
        (changeSets ?? [])
          .filter((c) => c.status === 'applied' && c.undoOf === null)
          .map((c) => c.id)
      ),
    [changeSets]
  )

  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages.length, working])

  const send = useCallback(async () => {
    const text = draft.trim() || (images.length ? 'See the attached screenshot.' : '')
    if (!text || sending) return
    const attached = images
    setDraft('')
    setImages([])
    // The agent sees what the user sees: renders of the tiles in view.
    let renders: ChatImage[] = []
    if (renderer.kind === 'ready' && projectId) {
      try {
        const views = tilesInView(deliverables ?? [], selection)
        for (const v of views) renders.push(...(await renderViews(renderer.renderer, projectId, v)))
        // IPC allows 8 images; the user's own screenshots always win the budget.
        renders = renders.slice(0, Math.max(0, 8 - attached.length))
      } catch (error) {
        console.warn('[campaign] could not render context for the agent', error)
        renders = []
      }
    }
    const ok = await sendMessage(text, undefined, [...attached, ...renders])
    for (const r of renders) URL.revokeObjectURL(r.previewUrl)
    if (!ok) {
      setDraft((current) => current || text)
      setImages(attached)
    } else {
      for (const i of attached) URL.revokeObjectURL(i.previewUrl)
    }
  }, [draft, images, sending, sendMessage, renderer, projectId, deliverables, selection])

  const pickCandidate = (index: number, id: string) => {
    const request = previousUserText(messages, index) ?? lastRequest
    setSelection([id])
    if (request) void sendMessage(request, [id])
  }

  return (
    <aside
      className="flex h-full flex-col border-r border-white/[0.06] bg-surface/30"
      aria-label="Campaign chat"
    >
      <ol
        ref={listRef}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4"
        aria-live="polite"
      >
        {messages.length === 0 && (
          <li className="m-auto flex max-w-64 flex-col items-center gap-2 text-center text-xs text-neutral-500">
            <MessageSquare size={24} aria-hidden className="text-neutral-600" />
            Tell me about the campaign — who it’s for, what it should say, and where it will run.
            You can paste a brief too.
          </li>
        )}
        {messages.map((m, i) => (
          <ChatMessage
            key={m.id}
            message={m}
            projectId={projectId}
            canUndo={m.meta.changeSetId ? undoable.has(m.meta.changeSetId) : false}
            onUndo={(id) => void undo(id)}
            candidateLabel={(id) => labelById.get(id) ?? id}
            onPickCandidate={(id) => pickCandidate(i, id)}
            disabled={working}
          />
        ))}
        {working && (
          <li className="flex items-center gap-2 text-xs text-neutral-400" role="status">
            <Loader2 size={12} className="animate-spin" aria-hidden />
            {serverBusy ?? 'Thinking…'}
          </li>
        )}
      </ol>

      <div className="flex flex-col gap-2 border-t border-white/[0.06] px-3 py-3">
        <QuickActions disabled={working} />
        <ScopeBar />
        {images.length > 0 && (
          <div className="flex flex-wrap gap-1.5" aria-label="Images to send">
            {images.map((img) => (
              <div key={img.previewUrl} className="group relative">
                <img src={img.previewUrl} alt={img.name} title={img.name} className="hairline h-14 w-20 rounded-lg object-cover" />
                <button
                  type="button"
                  aria-label={`Remove ${img.name}`}
                  onClick={() => removeImage(img.previewUrl)}
                  className="absolute -right-1 -top-1 rounded-full bg-black/80 p-0.5 text-neutral-300 hover:text-white"
                >
                  <X size={10} aria-hidden />
                </button>
              </div>
            ))}
          </div>
        )}
        <div
          className="hairline flex items-end gap-2 rounded-xl bg-white/[0.04] p-2 focus-within:border-accent/60"
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes('Files')) e.preventDefault()
          }}
          onDrop={(e) => {
            const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'))
            if (!files.length) return
            e.preventDefault()
            void addFiles(files.map((f) => ({ blob: f, name: f.name })))
          }}
        >
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            multiple
            hidden
            onChange={(e) => {
              const files = [...(e.target.files ?? [])]
              e.target.value = ''
              void addFiles(files.map((f) => ({ blob: f, name: f.name })))
            }}
          />
          <IconButton
            label="Attach a screenshot"
            size="sm"
            icon={<Paperclip size={13} aria-hidden />}
            onClick={() => fileRef.current?.click()}
            disabled={images.length >= MAX_IMAGES}
          />
          {selection.length > 0 && (
            <IconButton
              label="Attach the selected previews"
              size="sm"
              busy={capturing}
              icon={<Camera size={13} aria-hidden />}
              onClick={() => void attachSelected()}
              disabled={images.length >= MAX_IMAGES || renderer.kind !== 'ready'}
            />
          )}
          <MentionTextarea
            id="campaign-chat-input"
            assets={mentionAssets}
            projectId={projectId ?? ''}
            placement="above"
            onPaste={(e) => {
              const files = [...e.clipboardData.items]
                .filter((i) => i.kind === 'file' && i.type.startsWith('image/'))
                .map((i) => i.getAsFile())
                .filter((f): f is File => f !== null)
              if (!files.length) return
              e.preventDefault()
              void addFiles(files.map((f, n) => ({ blob: f, name: f.name || `pasted-${n + 1}.png` })))
            }}
            value={draft}
            onValueChange={setDraft}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void send()
              }
            }}
            rows={2}
            maxLength={20_000}
            placeholder="Ask for a change, answer a question, or describe the campaign…"
            aria-label="Message"
            className="max-h-40 min-h-[2.5rem] w-full resize-none bg-transparent text-sm text-neutral-100 placeholder:text-neutral-600 focus:outline-none"
          />
          <IconButton
            label="Send (Enter)"
            variant="primary"
            size="sm"
            busy={sending}
            disabled={!draft.trim() && images.length === 0}
            icon={<SendHorizontal size={13} aria-hidden />}
            onClick={() => void send()}
            className="rounded-full"
          />
        </div>
        <MentionChips text={draft} assets={mentionAssets} projectId={projectId ?? ''} />
        <p className="text-[10px] text-neutral-600">
          Enter to send · Shift+Enter for a new line · # to reference an asset · paste or drop a screenshot to show me what you mean
        </p>
      </div>
    </aside>
  )
}
