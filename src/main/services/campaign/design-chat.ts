/**
 * Chat corrections on HyperFrames design masters (plan 2026-10-01, Stage C1).
 *
 * Kenneth: "When I give corrections, they should just happen." The edit model
 * sees a compact summary of every targeted design document and answers with
 * typed `DesignOp`s (validated by `designOpSchema`, never code), optional new
 * media requests, or a whole redesign. The service applies the ops at once as
 * one undoable change set; media jobs update the masters when they land.
 *
 * Pure module: no Node imports.
 */
import { isDustLayer } from '@shared/campaign/design-guards'
import { z } from 'zod'
import { designOpSchema, type DesignOp } from '@shared/campaign/design-ops'
import { DESIGN_FAMILIES, familyFor, resolveVariant, type CampaignDesign, type DesignFamily, type DesignLayer } from '@shared/campaign/design'
import { ADVERTISING_REVISION_GUIDANCE } from './advertising-guidance'

export const DESIGN_CHAT_PROMPT_VERSION = 'campaign-design-chat-2026-10-01.1'

export const designMediaRequestSchema = z.object({
  role: z.enum(['background', 'footage', 'vo', 'music', 'sfx', 'character']),
  /** background: the full new plate description; footage: camera move; music/sfx: the cue; vo: delivery. */
  prompt: z.string().min(1).max(2000),
  /** background only: true = adjust the CURRENT picture (darker, remove a thing), false = a new scene. */
  edit: z.boolean().optional(),
  style: z.string().max(600).optional(),
  voice: z.string().max(40).optional(),
  script: z.string().max(1200).optional()
})
export type DesignMediaRequest = z.infer<typeof designMediaRequestSchema>

export const designChatIntentSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('edit'),
      /** Which targeted documents: both masters (default), only the still, only the motion master. */
      apply: z.enum(['all', 'still', 'motion']).catch('all').default('all'),
      ops: z.array(designOpSchema).max(64).default([]),
      media: z.array(designMediaRequestSchema).max(4).default([]),
      /** True only when the user explicitly names an APPROVED master; otherwise approved masters are left alone. */
      includeApproved: z.boolean().catch(false).default(false),
      reply: z.string().max(600)
    }),
    z.object({
      kind: z.literal('redesign'),
      direction: z.string().min(1).max(1200),
      /** Which masters the redesign replaces: both (default), only the still, only the motion master. */
      apply: z.enum(['all', 'still', 'motion']).catch('all').default('all'),
      /** "based on the still" → that master is the basis (kept, and its layout/copy seed the new design). */
      basis: z.enum(['still', 'motion']).nullable().catch(null).default(null),
      includeApproved: z.boolean().catch(false).default(false),
      reply: z.string().max(600)
    }),
    z.object({ kind: z.literal('question'), reply: z.string().max(1200) }),
    z.object({ kind: z.literal('chat'), reply: z.string().max(2000) })
  ])
  .superRefine((v, ctx) => {
    if (v.kind === 'edit' && v.ops.length === 0 && v.media.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'an edit needs at least one op or one media request (or use kind "chat"/"question")' })
    }
  })
export type DesignChatIntent = z.infer<typeof designChatIntentSchema>

export interface DesignChatDoc {
  /** Composition id. */
  id: string
  label: string
  kind: 'static' | 'video'
  design: CampaignDesign
  /** The master's current head is the approved revision. */
  approved?: boolean
}

/**
 * Masters a request may change when nothing is selected: approved masters are
 * skipped unless the user named them (`includeApproved`, or `apply` naming
 * exactly that master). `basis` (redesign "based on the still") is never replaced.
 */
export function protectApproved<T extends { kind: 'static' | 'video'; approved?: boolean }>(
  docs: T[],
  opts: { apply: 'all' | 'still' | 'motion'; includeApproved: boolean; basis?: 'still' | 'motion' | null; selected: boolean }
): { targets: T[]; leftAlone: T[] } {
  const kindOf = (k: 'still' | 'motion') => (k === 'still' ? 'static' : 'video')
  let targets = docsForApply(docs, opts.apply)
  const leftAlone: T[] = []
  if (opts.basis) {
    const keep = targets.filter((d) => d.kind === kindOf(opts.basis!))
    leftAlone.push(...keep)
    targets = targets.filter((d) => !keep.includes(d))
  }
  if (!opts.selected) {
    const named = (d: T) => opts.includeApproved || (opts.apply !== 'all' && d.kind === kindOf(opts.apply))
    const skip = targets.filter((d) => d.approved && !named(d))
    leftAlone.push(...skip)
    targets = targets.filter((d) => !skip.includes(d))
  }
  return { targets, leftAlone }
}

/** Targeted documents for an intent's `apply`. Never empty when `docs` is not (falls back to all). */
export function docsForApply<T extends { kind: 'static' | 'video' }>(docs: T[], apply: 'all' | 'still' | 'motion'): T[] {
  if (apply === 'all') return docs
  const hit = docs.filter((d) => (apply === 'still' ? d.kind === 'static' : d.kind === 'video'))
  return hit.length ? hit : docs
}

const r = (n: number) => Math.round(n * 10) / 10
const fmtBox = (b: { x: number; y: number; w: number; h: number }) => `x${r(b.x)} y${r(b.y)} w${r(b.w)} h${r(b.h)}`

function styleNote(l: DesignLayer): string {
  const s = l.style
  const parts: string[] = []
  if (s.fontFamily) parts.push(s.fontFamily)
  if (s.fontWeight) parts.push(`w${s.fontWeight}`)
  if (s.fontSize !== undefined) parts.push(`size ${r(s.fontSize)}`)
  if (s.color) parts.push(`color ${s.color}`)
  if (s.background) parts.push(`bg ${s.background.length > 60 ? `${s.background.slice(0, 57)}…` : s.background}`)
  if (s.textTransform && s.textTransform !== 'none') parts.push(s.textTransform)
  if (s.textAlign) parts.push(`align ${s.textAlign}`)
  if (s.borderRadius) parts.push(`radius ${r(s.borderRadius)}`)
  if (s.textShadow) parts.push('text-shadow')
  return parts.join(', ')
}

function motionNote(l: DesignLayer): string {
  const m = l.motion
  if (!m) return ''
  const bits = [`on ${r(m.start)}–${r(m.end)} s`]
  if (m.enter) bits.push(`in ${m.enter.preset}@${r(m.enter.at)}`)
  if (m.exit) bits.push(`out ${m.exit.preset}@${r(m.exit.at)}`)
  if (m.keyframes?.length) bits.push(`${m.keyframes.length} keyframes`)
  return bits.join(' ')
}

/** Families this document shows (its own frame first) — the ones setBox `family` can name. */
export function familiesOf(design: CampaignDesign): DesignFamily[] {
  const self = familyFor(design.base.width, design.base.height)
  return [self, ...DESIGN_FAMILIES.filter((f) => f !== self && design.variants[f])]
}

/**
 * Compact, model-facing description of one design document: every layer with
 * its id / role / kind, the copy, its box in each family (frame percent), key
 * style and motion window, plus audio and plate briefs. Caption cue layers are
 * summarized as one line (they are VO-timed, not hand-edited).
 */
export function summarizeDesignDoc(doc: DesignChatDoc): string {
  const d = doc.design
  const families = familiesOf(d)
  const resolved = new Map(families.map((f) => [f, resolveVariant(d, f)] as const))
  const lines: string[] = []
  lines.push(`DOCUMENT ${doc.id} — ${doc.label}${doc.approved ? ' — APPROVED' : ''} — ${doc.kind === 'video' ? `video ${r(d.duration)} s` : 'static'} — own frame ${d.base.width}×${d.base.height} (${families[0]}); families: ${families.map((f) => `${f} ${resolved.get(f)!.base.width}×${resolved.get(f)!.base.height}`).join(', ')}`)
  lines.push(`mechanism: ${d.mechanism}; background colour ${d.background.color}`)
  lines.push(`fonts declared: ${[...new Set(d.fonts.map((f) => f.family))].join(', ') || '(none)'}`)
  const captions = d.layers.filter((l) => l.role === 'caption')
  lines.push('layers (id | role | kind | z | text | box per family | style | motion):')
  for (const l of [...d.layers].sort((a, b) => a.z - b.z)) {
    if (l.role === 'caption' && captions.length > 1 && l !== captions[0]) continue
    const boxes = families
      .map((f) => {
        const rl = resolved.get(f)!.layers.find((x) => x.id === l.id)!
        return `${f}: ${rl.visible ? fmtBox(rl.box) : 'hidden'}`
      })
      .join(' · ')
    const dust = isDustLayer(l) ? ' | (glitch dust node — "remove the glitch dust" = removeLayer on every dust node)' : ''
    const text = l.kind === 'text' ? ` | "${(l.text ?? '').replace(/\s+/g, ' ').slice(0, 140)}"` : l.src?.revisionId ? ` | media ${l.src.revisionId}${l.src.slot ? ` slot ${l.src.slot}` : ''}` : ''
    const style = styleNote(l)
    const motion = doc.kind === 'video' ? motionNote(l) : ''
    lines.push(`- ${l.id} | ${l.role} | ${l.kind} | z${l.z}${dust}${l.visible ? '' : ' | HIDDEN'}${l.opacity !== 1 ? ` | opacity ${r(l.opacity)}` : ''}${text} | ${boxes}${style ? ` | ${style}` : ''}${motion ? ` | ${motion}` : ''}`)
  }
  if (captions.length > 1) lines.push(`  (${captions.length} caption cue layers ${captions[0]!.id}… follow the voiceover timing)`)
  if (doc.kind === 'video') {
    lines.push(`audio: ${d.audio.length ? d.audio.map((a) => `${a.id} (${a.role}) start ${r(a.start)} s volume ${r(a.volume)}`).join('; ') : '(none)'}`)
  }
  for (const p of d.plateBriefs) lines.push(`plate brief ${p.id} (${p.family}): ${p.prompt.slice(0, 400)}`)
  return lines.join('\n')
}

/** Honest tool list for chat prompts (what this app can actually run on fal). */
export const CAMPAIGN_CAPABILITIES = `What this app can generate right now (all on fal, started from this chat — nothing needs to be enabled by anyone):
- Video: minimax/h3-max/image-to-video (animate a still — the client's photos or generated stills — 5 s clips cut short in the edit), minimax/h3-max/reference-to-video (talking character on green screen, keyed transparent), minimax/h3-max/text-to-video (montage shots).
- Images: fal-ai/nano-banana-pro (new plates/backgrounds) and fal-ai/nano-banana-pro/edit (edit the current picture or style from references).
- Sound: google/gemini-3.8-flash-tts (voiceover), fal-ai/elevenlabs/music (music), fal-ai/elevenlabs/sound-effects/v2 (sound effects), fal-ai/elevenlabs/speech-to-text/scribe-v2 (caption timing).
If asked which endpoint/model is used, name it from this list. Never tell the user to contact someone, ask an account team, or "enable" a pipeline, and never claim you cannot see the tools: when they ask for media, return the MEDIA entry and the app starts the job. If the app later reports that a job could not start, it gives the exact reason — repeat that reason plainly.`

export function designEditSystemPrompt(): string {
  return `You are the art director's hands inside an ad design tool. A creative types a correction about the campaign's HyperFrames master designs; you turn it into an exact edit that the app applies IMMEDIATELY (no confirmation, no regenerate button). You may SEE images: user screenshots and the app's own renders. Output ONLY JSON, one of:

1. {"kind":"edit","apply":"all"|"still"|"motion","ops":[DESIGN_OP,...],"media":[MEDIA,...],"includeApproved":bool,"reply":string}
2. {"kind":"redesign","direction":string,"apply":"all"|"still"|"motion","basis":null|"still"|"motion","includeApproved":bool,"reply":string}   // a substantially different layout / idea
3. {"kind":"question","reply":string}                       // genuinely ambiguous (rare)
4. {"kind":"chat","reply":string}                           // not a change request

"apply": which documents change — "all" (default: the still AND the motion master) unless the user names only the still/static or only the video/motion one.

DESIGN_OP (layer ids are the ids listed for each document; every document shares the ids of the layers it has — the app skips an op on a document without that layer):
- {"op":"setText","layerId":ID,"text":"..."}
- {"op":"setStyle","layerId":ID,"style":{...}}   // merge; a key set to null is removed. Keys: fontFamily (a declared font only), fontWeight 100–900, fontSize (% of the frame's short side), lineHeight, letterSpacing (em), textTransform none|uppercase|lowercase|capitalize, textAlign left|center|right, verticalAlign top|middle|bottom, color ("#RRGGBB" / rgba()), background (colour or linear-gradient(...)), borderRadius, padding, textShadow ("0 0.3cqmin 1cqmin rgba(0,0,0,0.6)"), boxShadow
- {"op":"setBox","layerId":ID,"box":{"x"?,"y"?,"w"?,"h"?},"family":"square"|"tall"|"landscape"}   // frame percent of THAT family's frame, top-left origin
- {"op":"setVisible","layerId":ID,"visible":false}   // hides it in every format; true shows it again
- {"op":"removeLayer","layerId":ID}   // delete a layer outright (e.g. every glitch dust node when asked to remove the dust)
- {"op":"setRotation","layerId":ID,"rotation":deg}
- {"op":"setZ","layerId":ID,"z":int}
- {"op":"setTiming","layerId":ID,"start":s,"end":s}                  // video only
- {"op":"setEnterExit","layerId":ID,"enter":{"preset":P,"at":s,"dur":s,"ease":E}|null,"exit":{...}|null}   // video only. enter presets: fade rise slide-left slide-right slide-up scale-in pop wipe blur-in type-on none; exit: fade sink slide-left slide-right slide-down scale-out pop-out wipe blur-out none; eases: linear in out in-out expo-out back-out elastic-out circ-out
- {"op":"setAudio","id":AUDIO_ID,"audio":{"volume"?:0–1.5,"start"?:s,"fadeIn"?:s,"fadeOut"?:s}}
- {"op":"removeAudio","id":AUDIO_ID}
- {"op":"replaceSrc","layerId":ID,"revisionId":REV}   // swap an image/video layer to one of the listed campaign assets (by its revision id)
- {"op":"addLayer","layer":{"id":slug,"role":ROLE,"kind":"image","z":int,"box":{...},"src":{"revisionId":REV},"fit":"contain"}}   // place a listed campaign asset that is not in the design yet

MEDIA (new generated media; the app submits the jobs now and swaps the result into the masters automatically when it lands — the previous version stays until then and undo restores it):
- {"role":"background","prompt":string,"edit":bool}   // the plate (hero picture). edit=false for a new scene ("a rainy neon street", "make it a city at night"): write a full plate description in the design's spirit — subject + action, viewpoint, light, materials, palette, mood — and no text, logos or UI; the app adds the copy-safe zones for each format. edit=true to adjust the current picture ("darker", "remove the car", "warmer light"): write it as an edit instruction. Motion masters with a moving plate are re-animated automatically.
- {"role":"footage","prompt":string}   // H3 Max image-to-video: EVERY still shot on the motion master (the client's supplied photos or generated stills) becomes a 5 s video clip (one job per still), cut to the design's shot lengths with hard cuts; also a new camera move for shots that are already H3 clips. Use for "make the stills/clips video", "animate the photos", "generate the videos", "I want them moving". Give ONE footage entry per request (it covers every shot); prompt = camera/subject motion.
- {"role":"music","prompt":string}     // describe genre, tempo, instrumentation, mood
- {"role":"sfx","prompt":string}
- {"role":"character","prompt":string}   // TALKING CHARACTER: the character (the design's character layer) is filmed on a green screen with H3 Max reference-to-video speaking the campaign lines, the green is keyed out and the transparent clip replaces the still character on the MOTION master (the still master keeps the image; the voiceover track stays as it is). Use for "animate the character", "make him talk / say the lines", "put X on a green background and knock it out". prompt = performance notes only (delivery, gestures, energy). Size/position words in the same request ("a bit bigger, lower") are ordinary setBox ops on the character layer with apply "motion".
- {"role":"vo","prompt":string,"style":string,"voice"?:string,"script"?:string}   // style = delivery direction; voice from: deep/gravelly Algenib, Gacrux, Charon, Orus, Alnilam; bright Puck, Fenrir, Zephyr; smooth Algieba, Umbriel. "script" ONLY if the user changed the words.

${CAMPAIGN_CAPABILITIES}

Rules — follow exactly:
- A direct correction is done NOW: "I don't want the logo there" / "remove the logo" / "lose the badge" → setVisible false on that layer (all formats). Never ask permission, never ask the user to click anything, never say you "will" do something later — it is already done when they read the reply.
- Position words: give one setBox PER FAMILY the document lists (its own frame first), each in that family's frame percent. Keep the layer's w/h unless asked to resize, keep it inside the frame with a ~4 % margin and clear of the other copy (check the listed boxes). "top right" ≈ x = 100 − 4 − w, y ≈ 4–6. Relative moves ("a bit higher") ≈ 3–6 %.
- Size words: "bigger"/"smaller" ≈ ×1.15 / ×0.87 on fontSize (text) or on w and h (other layers, keep the centre); "much" ≈ ×1.35. Grow the box if text needs room. fontSize scales every format automatically.
- Colour words → exact hex (yellow #FFD400 unless the brand palette has a yellow; use the brand's colours when asked for "brand colour").
- Text changes keep the user's exact words and capitalisation of quoted copy.
- Touch only what the user mentioned. Minimal ops. Do not change copy, media or layout that was not asked for.
- Timing/animation ops only affect the motion master; if the user asks for motion on the still, do it on the motion master and say so.
- A NEW background scene (edit=false) that makes on-canvas copy describing the old picture wrong (a typed "prompt" line, a caption naming the subject/scene) also gets a setText on that layer describing the NEW scene in the same voice and length. Headline/CTA/claims stay unchanged.
- New media only when the user asks for different imagery/sound. Fixing legibility is a style/layout edit, not new media.
- Placing a supplied VIDEO asset (listed with kind video, e.g. a talking-character clip) on the character: replaceSrc on the character layer with its revision id and apply "motion" (the app makes it a muted, transparent video layer; green screens are keyed automatically). Never put a video on the still.
- Approved masters (marked APPROVED in the document list) are left alone unless the user explicitly names that master; set "includeApproved": true only then. "apply" names a master only when the user names it.
- "redesign": "apply" = the master(s) the user wants redesigned ("redesign the motion one" → "motion"). "based on the still / like the still I cleaned up" → "basis":"still" and "apply":"motion" — the still is kept and its current layout and copy seed the new motion design.
- "redesign" only for a request to rethink the whole layout or idea ("try a completely different layout", "start over with a new design", "make the whole thing bolder"). Put the user's direction, concretely, in "direction". It replaces the targeted (non-approved) masters automatically (about 2–3 minutes).
- "reply": one or two short sentences in plain words saying what you changed (past tense) — e.g. "Removed the logo from the still and the motion master." For media: say what is being generated and that the master updates by itself when it is ready.

${ADVERTISING_REVISION_GUIDANCE}`
}

export function designEditUserPrompt(opts: {
  request: string
  docs: DesignChatDoc[]
  selectionNote: string
  assets: string[]
  palette?: string
  artDirection?: string
  mentions?: string[]
  recent: string
}): string {
  return `${opts.artDirection?.trim() ? `Campaign art direction (keep edits consistent with it unless the request changes it):\n<project_data>\n${opts.artDirection.trim().slice(0, 1500)}\n</project_data>\n\n` : ''}${(opts.mentions ?? []).length ? `Asset references in the request:\n<project_data>\n${opts.mentions!.join('\n')}\n</project_data>\n\n` : ''}${opts.palette ? `Brand palette: ${opts.palette}\n\n` : ''}Target: ${opts.selectionNote}

Design documents you are editing:
<project_data>
${opts.docs.map((d) => summarizeDesignDoc(d)).join('\n\n')}
</project_data>

Campaign assets you can place with replaceSrc / addLayer (name — role — revisionId — size):
${opts.assets.length ? opts.assets.join('\n') : '(none)'}

Recent conversation:
<project_data>
${opts.recent}
</project_data>

Request:
<project_data>
${opts.request}
</project_data>`
}

/** Short reply suffix naming what was touched, e.g. "Updated: still master, motion master." */
export function changedLabel(labels: string[]): string {
  return labels.length ? `Updated ${labels.join(' and ')}.` : ''
}

export type { DesignOp }
