# Keeping Characters Consistent Across Shots

How a multi-shot AI film keeps the same face, the same wardrobe, the same place, and the
same look from clip to clip. Written for someone (or some agent) who has never built this
before: the principles first, then the exact machinery, then the failure modes that only
show up in the field.

The system described here is the one running in **fal Movie Maker**. File references point
at the real code so you can check any claim, and Appendix A traces the whole chain through
a real generation.

**How to read the claims in this doc.** Most of it describes implemented mechanism with a
`file:line` citation. Where it instead gives *craft advice* — how to shoot a good reference
image, when to cast — that is marked inline as advice. Where a technique is possible but
**not built**, that is marked too. If a passage has neither a citation nor a marker, treat
it as the author's reasoning rather than a description of the system.

---

## Part 0 — The problem, stated precisely

You have a 40-shot film. Each shot is a separate generation call to a video model. The
model has no memory between calls. If you write "Rob, a weathered fisherman in yellow
oilskins" into 40 prompts, you get **40 different men**, each plausibly matching the words
and none of them the same person. Wardrobe shifts, age drifts, the boat changes colour,
the harbour becomes a different harbour.

Text cannot carry identity. Words are a *distribution* over faces, not a face. Two
prompts with identical text land on different samples of that distribution, and no amount
of adjective-stacking narrows it enough. This is the single most important thing to
internalise: **consistency is not a prompting problem.**

The fix has one sentence:

> **Identity lives in an image, not in words. Generate the character's look exactly once,
> store it, and attach that same image as a reference input to every single generation
> that character appears in.**

Everything else in this document is plumbing around that sentence: where the image lives,
how it gets attached without the human remembering to attach it, how you address it inside
the prompt, what happens when the model only accepts four references and you have seven,
and how you stop the reference from silently changing under you six weeks later.

---

## Part 1 — The four pillars

Consistency in this system rests on four mechanisms. They are separable — you can
implement one without the others — but they compound.

| # | Pillar | What it fixes |
|---|--------|---------------|
| 1 | **Entity library with views** | *Who/where* — one canonical image per character look |
| 2 | **Mentions as structured nodes** | *Attachment* — referencing a character in text auto-attaches their image |
| 3 | **Layered prompt + additive references** | *Style* — project look inherited by every shot without retyping |
| 4 | **Revision snapshotting** | *Durability* — a shot generated in March stays reproducible in June |

### Pillar 1 — The entity library

An **entity** is a character or a location. It has a name, a prose description, and an
ordered list of **views**. A view is one canonical look — one angle, one costume, one
moment — and it holds exactly one active image.

```ts
// src/shared/domain/entities.ts
ReferenceEntity {
  id, projectId
  type: 'character' | 'location'
  name: string            // "Rob" — the exact string the LLM must use
  description: string     // prose; feeds the rendered prompt text
  defaultViewId: UUID | null   // used when a mention names no view
}

EntityView {
  id, entityId
  label: string           // "Front", "Three-quarter", "In the storm gear"
  metadata: { angle?, pose?, expression?, costume?, notes? }
  activeRevisionId: UUID | null   // ← THE IMAGE. This is the consistency anchor.
  orderKey: string
}
```

Two design decisions here matter more than they look:

**Views are the only canonical representation.** There is no "the character image" plus a
pile of loose extras. Every look is a named slot. Want Rob in the storm gear as well as
Rob in the pub? Those are two views, each with its own image, each separately mentionable.
When a shot needs the storm-gear Rob, you mention *that view*, not the character generally.

**`activeRevisionId` points at a revision, not a file.** Images in this system are
versioned assets (`asset_revisions`). Re-generating a view's image creates a new revision
and re-points the view; the old revision still exists and every job that already used it
still points at it. Nothing you generated in the past retroactively changes.

Creating an entity auto-creates its first view — `Front` for characters, `Main` for
locations — and sets it as the default (`src/main/services/entities.ts:121`). So the
minimum viable character is: name, description, one image.

**Where the view image comes from.** Upload, or pick a revision from the project's media
library, or generate it and set it as the view's active revision. It does not matter which
— what matters is that it is *fixed* before you shoot. The character sheet is
pre-production work. Do it first, look at it, approve it, and only then break the story
down.

> **Practical guidance for building the sheet** *(craft advice — not enforced anywhere in
> the code; take it as a recommendation, not a description of the system)*: generate the character in a neutral,
> well-lit, unambiguous frame. Front-on, plain background, full costume visible, neutral
> expression. A reference image that is itself dramatic — heavy shadow, extreme angle,
> motion blur — poisons every downstream shot, because the model reads the drama as part
> of the identity. Save the drama for the shots. For locations the same rule applies: a
> clear establishing view, not the moody one.

### Pillar 2 — Mentions: the attachment mechanism

The naive design is that a human attaches reference images to each shot by hand. Across 40
shots that fails — not technically, but socially. Someone forgets. The shot looks fine in
isolation. You notice in the edit.

So attachment is made a **side effect of writing**. Prompts are not strings. They are
structured documents:

```ts
// src/shared/domain/mention-document.ts
MentionDocument {
  version: 1
  nodes: Array<
    | { type: 'text', text: string }
    | { type: 'mention', entityType: 'character'|'location', entityId: UUID, viewId?: UUID }
  >
}
```

A mention is a **node**, never the literal string `"@Rob"`. That distinction buys you two
things:

1. **Renaming an entity cannot break anything.** The binding is by `entityId`. Rename Rob
   to Robert and every prompt in the project re-renders with the new name, no search and
   replace, no orphans.
2. **Writing the name attaches the image.** At generation time, every mention in the
   prompt contributes *both* rendered text *and* a reference image candidate (that
   entity's view's `activeRevisionId`). The human types `@Rob`; the pipeline uploads Rob's
   face. There is nothing to remember.

A mention with no explicit `viewId` resolves to the entity's `defaultViewId`; a mention
carrying a `viewId` uses that specific view. So a bare mention of Rob means "Rob, however
he normally looks", while a view-specific mention pins one exact sheet. (How the editor UI
exposes view selection is a separate question — the data model is what matters here.)

Mentions that point at a deleted entity are **surfaced, never dropped**: they render as
`[missing reference]` and come back in a `danglingMentions` array
(`src/shared/prompting/resolve.ts:96`). Silently degrading a prompt is worse than failing
it — you would ship a shot with a missing character and not know.

### Pillar 3 — Layers and additive references

Consistency of *look* (grade, film stock, lens feel, palette) is a different problem from
consistency of *identity*, and it gets a different mechanism.

The project has a four-level hierarchy: **project → act → scene → clip**. Every level owns
a prompt document and can own reference bindings. At generation time:

**Prompt text is additive, never overriding.** All non-empty layers render and join in
fixed order with labeled sections:

```
[Project]
Shot on 35mm, muted North-Atlantic palette, natural light only, handheld.

[Act Two]
The storm has broken; everything is wet and grey-green.

[Harbour Wall]
Night. Sodium lamps, rain coming in sideways.

[Clip 14]
Rob (weathered fisherman, mid-50s; Front view: yellow oilskins) hauls the net…
```

That is `resolveEffectivePrompt` (`src/shared/prompting/resolve.ts:124`). The project
style line is written **once** and reaches all 40 shots. Nobody retypes "muted
North-Atlantic palette" forty times, so nobody forgets it in shot 27, so shot 27 does not
stick out in the cut.

**References are additive too, collected clip → scene → act → project**, deduplicated by
revision, highest-priority occurrence wins (`resolveEffectiveReferences`,
`src/shared/prompting/resolve.ts:248`). A style plate bound at project level is a
candidate for every shot; a character sheet mentioned in one clip is a candidate for that
clip only.

Bindings carry a **role**, and the role determines which provider input the image lands in:

```ts
// src/shared/domain/references.ts
role: 'style' | 'character' | 'location' | 'general'   // any level; go in the reference array
    | 'first-frame' | 'last-frame'                      // clip-level only, at most one each
    | 'source-video' | 'audio-sample'                   // clip-level only, dedicated inputs
```

`first-frame` is a *hard continuity* tool, distinct from a reference: the video literally
begins on that exact image. Reference images influence; a first frame determines. Never
conflate them — and specifically, **never silently reinterpret a first-frame as a general
reference** (see Part 4 for the one place a controlled demotion is allowed, and how it is
announced in the prompt).

### Pillar 4 — Snapshotting

At submission the resolver writes the concrete revision IDs into the job's provenance:

```ts
provenance: {
  promptLayers: [...],            // each layer's rendered text
  effectivePrompt: "...",         // exactly what the provider saw
  referenceRevisionIds: [...],    // the exact images, by revision
  normalizedSettings: { ... },
  seed?: number
}
```

Because a job stores revision IDs and not entity IDs, changing Rob's view image tomorrow
does not alter yesterday's job, does not alter an in-flight job, and does not make the
history lie. You can look at any generated shot and answer "what exactly produced this?"
This is what makes diagnosing drift possible at all: when one shot looks wrong, you read
its `provenance_json` and see which reference it actually got.

---

## Part 2 — The pipeline, end to end

Here is the whole flow in order. The consistency machinery is threaded through every step;
this section is where you see how the pieces meet.

### Step 1 — Cast before you write

Build the entity library first. Characters and locations, each with a description and at
least one populated view. This is the *casting session*, and it is the highest-leverage
half-hour in the whole production. Nothing downstream can be more consistent than the
sheet it references.

### Step 2 — Break the story down with the roster in hand

An LLM converts the story into acts → scenes → clips. Critically, **the roster is injected
into the breakdown prompt** (`src/main/services/storyboard-prompt.ts:116`):

```
## Known characters
- Rob: weathered fisherman, mid-50s, yellow oilskins, close-cropped grey beard
- Maeve: Rob's daughter, late 20s, red waterproof, always carrying the radio

## Known locations
- Harbour Wall: concrete pier, sodium lamps, rusted bollards
```

with these two rules in the system prompt (`storyboard-prompt.ts:42`):

> - When a clip involves a known character or location, put the **EXACT name string** in
>   the clip's `characters`/`locations` array AND use that exact name inside the prompts.
> - **Never invent new named characters or locations.** People or places not in the list
>   are described generically in the prose ("a tall stranger", "a rain-slicked alley") and
>   left out of the arrays.

That second rule is doing a lot of work. An LLM left to itself will name a fisherman "Old
Tom" in shot 12, and now you have an entity that exists in the prose but has no sheet, no
image, and no consistency — a ghost character that will look different every time he
appears. Unnamed generic figures are honest: they signal "this person does not need to
match".

The breakdown returns `characters: ["Rob"]` per clip. Those strings are then matched
case-insensitively against the roster (`src/main/services/storyboard.ts:1541`):

```ts
const entity = byName.get(name.trim().toLocaleLowerCase())
entityTags.push({ name, entityType, entityId: entity?.type === entityType ? entity.id : null })
```

An unmatched tag keeps `entityId: null` and **stays visible in the UI as an unresolved
chip**. It is not dropped. The user sees "this clip claims a character I don't have" and
can either create the entity or fix the tag. Silence here would mean shots quietly
generating without their reference.

### Step 3 — Storyboard stills (the per-shot anchor)

Each clip gets a still image generated from its `imagePrompt`. This still is generated
**with the character sheets attached as references** — tag-derived refs plus
mention-derived refs, deduplicated (`src/main/services/storyboard.ts:997`):

```ts
const tagRefs     = clip.entityTags.map(tag => entity(tag)?.defaultRevisionId)
const mentionRefs = renderDocument(clip.imagePromptDocument, lookups)
                      .mentions.map(m => m.revisionId)
const referenceCandidates = [...new Set([...tagRefs, ...mentionRefs])]
```

The reference count then drives endpoint selection: `referenceImageCount > 0` resolves to
an `image-edit` capability endpoint rather than `text-to-image`
(`src/main/services/catalog.ts:424`), because a reference-capable endpoint is the only
kind that can *use* the sheet.

This step is where a huge amount of consistency actually gets won, and it is worth
understanding why. The still is a **cheap, reviewable, correctable checkpoint**. Images
cost cents and generate in seconds; video costs dollars and minutes. Getting Rob's face
right in a still, approving it, and *then* using that still to drive the video is
dramatically cheaper than iterating on video. The storyboard is not decoration. It is the
consistency gate.

### Step 4 — Apply: the board becomes real slots

"Apply" materialises the draft into the live project hierarchy. Two things happen that
matter here (`src/main/services/storyboard.ts:1200`):

**The slot's prompt document is the clip's document plus mentions for every tag chip not
already mentioned** (`slotPromptDocument`, `storyboard.ts:392`):

```ts
nodes: [
  ...clip.videoPromptDocument.nodes,
  ...clip.entityTags
      .filter(tag => tag.entityId && !alreadyMentioned(tag.entityId))
      .flatMap(tag => [{type:'text', text:' '}, {type:'mention', entityId: tag.entityId, …}])
]
```

So a character the LLM tagged but did not `@`-mention *still* becomes a mention on the
slot — which means their sheet *still* becomes a reference at video time. The tag→mention
promotion is the safety net under the LLM's prose.

**The storyboard still becomes a clip-level binding**, with the role the LLM chose:

```ts
role: clip.imageRole === 'first-frame' ? 'first-frame' : 'general'
```

`imageRole` is the LLM's judgement about how hard the anchor should be: `first-frame` when
the shot should literally *begin* on that frame (establishing shots, precise continuity
between adjacent clips), `reference` when the still only anchors look and composition.

### Step 5 — Video generation

Now the resolver runs for real (`src/renderer/features/genspace/requestBuilder.ts:76`).
Order of operations:

1. **Collect prompt layers** → project (+ act, + scene, depending on scope) + clip.
2. **Collect reference candidates** → explicit bindings per level + mention-derived refs.
3. **Query the endpoint's real capabilities** — how many reference images, does it have a
   dedicated first-frame input, does it take a source video.
4. **Fit the candidates to that capacity** — reserve dedicated slots, fill the rest by
   priority, report what got omitted.
5. **Number the images and rewrite the prompt to address them by number** (Part 3).
6. **Emit uploads by revision ID**; the main process resolves local paths (the sandboxed
   renderer never sees the filesystem).

---

## Part 3 — Addressing references inside the prompt

This is the part nobody tells you about, and it is where consistency quietly dies.

Modern reference-to-video endpoints take **all** reference images in a single flat array
(`image_urls: [...]`). The model receives four images and a prompt. Nothing in that
payload says which image is which. If your prompt says "Rob hauls the net while Maeve
watches from the wall", the model has to guess that image 1 is Rob and image 2 is Maeve —
and it often guesses wrong, or blends them, or applies Rob's oilskins to Maeve.

The fix is to **number the images and refer to them by number inside the prompt**.

The pipeline does this automatically. After references are resolved, the ones that landed
in the image array get stable 1-based indices in upload order, and the prompt is
**re-rendered** with a labeler that swaps each mention's descriptive text for a token
(`requestBuilder.ts:180`):

```
Rob (weathered fisherman, mid-50s; Front view: yellow oilskins) hauls the net…
                            ↓  re-rendered with the labeler  ↓
Rob (#Image1) hauls the net while Maeve (#Image2) watches from the wall.
```

Note that the *whole prompt* is re-resolved with the labeler, not patched — so the tokens
land wherever that entity is mentioned, in whatever layer.

**The numbering counts every image in the array, not just the mentions.** The example above
assumes the two character sheets are the only attachments. If the clip also carries a bound
storyboard still, that still occupies index 1 and the mentions shift to `#Image2` and
`#Image3`. Only mentions get relabeled — explicit bindings receive no token at all. See
Appendix A for a real job where exactly this happens.

### The token syntax is per-provider and getting it wrong is silent

```ts
// src/shared/catalog/reference-labels.ts
'#ImageN'   // default — Seedance and most others
'Image N'   // MiniMax H3, whose schema says: "referenced in the prompt as Image 1, Image 2…"
```

Two field-verified warnings:

- **Seedance's own documentation says `@ImageN`. It does not work. `#ImageN` works.**
  (Verified 2026-08-11.) Do not trust provider docs on this point; test it.
- When the token is wrong, **nothing errors**. The model just doesn't bind the reference,
  and you get a plausible-looking shot with the wrong face. This failure is invisible
  except by looking at the output, which is exactly the kind of failure that survives to
  the final cut.

So: keep a per-family table of token syntax, default to `#ImageN`, and **verify each new
family by generating a two-character shot and checking who is who.**

### The corollary: shorten the description when a reference carries the look

When Rob's face is attached as `#Image1`, the prompt should not also spend forty words
describing his face. Competing signals produce blends. The model guides say this
explicitly — e.g. the Seedance guide: *"When reference images are attached they are
numbered — refer to them inline as #Image1, #Image2. Keep subject descriptions short when
a reference carries the look."* And Nano Banana: *"With reference images attached it
preserves identity strongly: describe what should CHANGE (pose, outfit, setting), not what
the character looks like — the reference carries likeness."*

**Rule: the reference carries identity; the prompt carries action.**

---

## Part 4 — The reference budget

You will always have more references than the endpoint accepts. This is the constraint
that shapes the rest of the design.

### Capacity comes from the endpoint's real schema, not from a guess

```ts
// requestBuilder.ts:166
resolveEffectiveReferences(candidates, {
  maxReferences:       refControl ? (refControl.maxItems ?? 8) : 0,
  supportsFirstFrame:  Boolean(controlFor('firstFrameImage')),
  supportsLastFrame:   Boolean(controlFor('lastFrameImage')),
  supportsSourceVideo: Boolean(controlFor('referenceVideo')),
  supportsSourceAudio: Boolean(controlFor('sourceAudio')),
  unsupportedRoles:    refControl ? [] : ['style','character','location','general']
})
```

`maxItems` is read from the provider's own JSON schema (Seedance: 9, verified in
`resources/catalog-seed/bytedance__seedance-2.0__reference-to-video.json:97`). Endpoints
with no reference control at all get `maxReferences: 0` and every image role marked
unsupported.

### The allocation algorithm

1. **Split off roles the endpoint cannot take** → `unsupported[]`, excluded from the
   request, never reinterpreted.

   > ⚠️ **Known gap in this implementation.** `resolveEffectiveReferences` computes and
   > returns `unsupported[]`, but `buildGenerationRequest` reports only
   > `omittedReferences: references.omitted.length` — the *over-capacity* count. Nothing
   > consumes `unsupported`. So an over-capacity reference is surfaced to the user
   > (`BoardView.tsx:164`, `GenSpaceView.tsx:831`) while a reference the endpoint **cannot
   > accept at all** is dropped silently. This contradicts invariant 17 below and spec §6.2.
   > If you are copying this design, wire `unsupported` through to the user. If you are
   > working *in* this codebase, this is a real bug worth fixing.
2. **Stable-sort by priority** (clip=0, scene=1, act=2, project=3), preserving user order
   within a level.
3. **Deduplicate** on `role:revisionId`, keeping the highest-priority occurrence.
4. **Reserve dedicated slots first** — first-frame, last-frame, source-video,
   audio-sample. These occupy their own provider inputs and **never consume image-array
   capacity**.
5. **Fill remaining capacity** from the priority-ordered list; the tail becomes
   `omitted[]`, surfaced to the user *before* generation.

The priority order is the point: **the clip's own references win**. Rob's sheet, mentioned
in this clip, beats a project-level style plate. When you run out of room, you lose the
diffuse style influence, not the character's face.

### Scoping: why storyboard video generation drops inherited images

There is a `referenceScope: 'clip'` mode used by storyboard-driven video generation
(`requestBuilder.ts:86`). It limits reference **images** to the clip's own bindings and
its own mentions, while inherited layers still contribute prompt **text**.

The reason is empirical: project- and act-level style plates confuse video models. They
try to reproduce the plate's composition instead of using it as a look. Style direction
travels better as words; identity travels better as pixels. So:

> **Style → prompt text. Identity → reference images.**

In the same mode, act and scene *synopses* are dropped from the prompt too — they are
narration, not visual direction, and they derail the shot.

### The first-frame demotion (the one controlled reinterpretation)

Reference-to-video endpoints often have **no dedicated first-frame input**. If a clip has
a storyboard still bound as `first-frame` and the resolved endpoint can't take one, the
naive outcomes are both bad: drop the image (lose the anchor) or crash (lose the shot).

Instead, in clip scope, the first-frame binding is **demoted into the image array as the
first element**, and an explicit instruction is appended to the prompt
(`requestBuilder.ts:157`):

```
Start the video on #Image1 as the exact opening frame.
```

The instruction string is per-family, from the same `reference-labels.ts` table. This is a
reinterpretation, but a *declared* one — the intent survives in the prompt instead of
vanishing.

### Reference count drives endpoint choice

Note the direction of causation here, because it is easy to get backwards. You do not pick
an endpoint and then see what references fit. You count what the shot needs, and that
count picks the endpoint (`src/main/services/catalog.ts:419`):

```ts
if (hasReferenceVideo)               capability = 'reference-video-to-video'
else if (hasFirstFrame||hasLastFrame) capability = 'image-to-video'
else if (referenceImageCount > 0)     capability = 'reference-to-video'
else                                  capability = 'text-to-video'
```

And in the storyboard path, `@mentions` are counted *before* resolution precisely so that a
clip mentioning two characters resolves to a reference-capable endpoint, with the
first-frame still riding along in the same array (`videoRequests.ts:74`):

```ts
const mentionRefCount = unique(mentions.filter(m => m.revisionId !== null)).length
const totalRefs = boundRefCount + mentionRefCount
inputs = {
  hasFirstFrame:       totalRefs > 0 ? false : hasFirstFrame,
  referenceImageCount: totalRefs > 0 ? totalRefs + (hasFirstFrame ? 1 : 0) : 0,
  …
}
```

If you skip this, a clip with two character sheets resolves to plain `text-to-video`, the
sheets are dropped as unsupported, and you get two strangers.

---

## Part 5 — Consistency of *style*, which is a separate discipline

Identity is images. Style is words, applied uniformly. Three mechanisms:

**1. The project prompt layer.** One paragraph of look — stock, palette, light, lens,
grade — written once at project level, prepended to all 40 shots by the layer resolver.
This is the single highest-value line of text in the project.

**2. Per-model prompting guides.** Every model family has a guide describing how *that*
model wants prompts written — structure, vocabulary, what to avoid
(`src/shared/catalog/prompt-guides.ts`). The guides are injected into the breakdown LLM's
context so that all 40 prompts are authored in the *same idiom for the same target model*:

> *"Every videoPrompt you write will be sent to Seedance 2.0. Author each following this
> guide's conventions — structure, vocabulary, level of detail, and what to avoid."*

Consistency of prompt *form* produces consistency of output. Forty prompts written in the
same grammar, by one model, in one pass, drift far less than forty prompts written by a
human over three weeks.

A design detail worth copying: **the DB stores only user overrides; shipped defaults
resolve at read time** (`prompt_guide ?? DEFAULT_PROMPT_GUIDES[key]`). Defaults are never
materialised into the database, so improving a guide reaches every existing project on
update, and user edits still win.

**3. Inherited generation defaults.** Aspect ratio, resolution, fps, duration, and the
model family itself resolve down the hierarchy (project → act → scene → clip). Same model,
same aspect, same duration band across the film — mixing model families mid-film is a
consistency break as visible as a wardrobe change.

**4. Screenwriting guidance** shapes the *cut* rather than the frame, but it carries one
directly relevant instruction (`DEFAULT_SCREENWRITING_GUIDANCE`,
`src/shared/domain/storyboard.ts:265`):

> *"Keep continuity anchors: recurring props, wardrobe, or lighting that tie clips of a
> scene together — mention them in each clip's prompts."*

Named props and wardrobe are cheap, text-only continuity. Use them.

---

## Part 6 — Continuity across adjacent shots

Character consistency is *global* (Rob is Rob in shot 3 and shot 38). Continuity is
*local* (shot 15 must look like it happens two seconds after shot 14). Different tools:

- **`first-frame` binding** — the strongest tool, and fully implemented. The clip begins on
  an exact image. Reserve it for where it matters; it constrains the generation hard.
  *(Frame-chaining — extracting the last frame of shot 14 and binding it as shot 15's
  first frame — is a technique these primitives would support, but **it is not a wired
  feature**. A frame-extraction IPC exists inside the editor's regeneration path only, with
  no connection to reference bindings. Doing this today means exporting a frame and binding
  it by hand.)*
- **`imageRole: 'first-frame' | 'reference'`** — the LLM makes this call per clip during
  breakdown. Establishing shots and precise continuity get `first-frame`; everything else
  gets `reference`.
- **Location entities.** A location is an entity with views exactly like a character. The
  harbour wall gets a sheet, gets mentioned, and gets attached — so all six shots at the
  harbour are at the *same* harbour.
- **Takes, not overwrites.** Regenerating a shot creates a new take alongside the old one
  (`INSERT INTO clip_takes`, `src/main/generation/queue.ts:656`); the old take and its
  provenance survive. You can compare two candidates against the neighbouring shots and
  pick the one that cuts, rather than destroying the one you had.
- **Pinning.** Precisely: what is pinned is the *assembly binding* — the clip's placement
  on the editor timeline (`assembly_bindings.pinned`, command `assembly.setPinned`,
  `src/main/services/project-session.ts:643`). A pinned binding is not re-pointed when a
  newer take lands, so an approved shot stays approved. *(Craft advice: once a shot cuts
  correctly with its neighbours, pin it and stop touching it.)*

---

## Part 7 — Failure modes, in the order you will hit them

**1. "Every shot is a different person."**
No reference is reaching the model. Check, in order: does the character have a view with a
populated `activeRevisionId`; is the character actually mentioned or tagged on that clip;
did endpoint resolution pick a reference-capable capability; are the images in the
`uploads` array of the submitted job. Read the job payload directly:

```sh
sqlite3 "file:$HOME/Documents/fal Movie Maker/projects/<slug>/project.sqlite?mode=ro"
-- then look at generation_jobs.uploads_json and provenance_json
--   (effectivePrompt, referenceRevisionIds)
```

**2. "Two characters in one shot, and their features swapped/blended."**
The prompt is not addressing the images by index, or is using the wrong token syntax for
that family. Confirm the prompt contains `#Image1` / `Image 1` tokens and that the
numbering matches upload order.

**3. "The face is right but the wardrobe drifts."**
The reference view shows one costume; the prompt describes another; the model splits the
difference. Either add a view for that costume and mention *that* view, or stop describing
wardrobe in the prompt and let the sheet carry it.

**4. "It worked for the first three characters and broke on the fourth."**
Reference capacity. Check `omittedReferences` in the build result and the endpoint's
`maxItems`. Split the shot, or drop the project-level style plate for that clip.

**5. "A character appears who was never cast."**
The LLM invented a named character. This is what the "never invent named characters" rule
prevents; if it slips through, the tag arrives with `entityId: null` and shows as an
unresolved chip. Either cast them properly or rewrite them as generic.

**6. "An old shot changed."**
It shouldn't be able to. If it did, something stored an entity ID where it should have
stored a revision ID. Provenance must snapshot revisions at submit time.

---

## Part 8 — The invariants, condensed

If you reimplement this anywhere else, these are the rules that carry the weight. Several
trace to documented field failures in this codebase (the `#ImageN` token syntax, the
first-frame demotion, the capability leak at endpoint resolution); the rest are design
principles the implementation follows.

1. **Identity is an image, not words.** Generate the look once; attach it every time.
2. **One canonical slot per look.** Named views, one active image each, versioned.
3. **Mentions are structured nodes, not text.** Rename-safe, and writing the name is what
   attaches the image.
4. **Attachment is automatic.** If a human has to remember to attach a reference, they
   will not, in shot 27.
5. **A tag that didn't match an entity is shown, not dropped.** Same for a mention whose
   entity vanished.
6. **The LLM may never invent named characters.** Unnamed extras are described
   generically.
7. **Prompt layers add; they never override.** Project style reaches every shot for free.
8. **References are additive with clip-first priority.** When capacity runs out, style
   loses, identity wins.
9. **Capacity comes from the endpoint's actual schema.** Never hard-code a limit.
10. **Number the images and address them by number in the prompt.** Verify the token
    syntax per family — provider docs lie, and the failure is silent.
11. **When a reference carries the likeness, the prompt describes the action, not the
    face.** Competing signals blend.
12. **Never silently reinterpret a role.** If a first-frame must become a general
    reference, say so in the prompt text.
13. **Snapshot revision IDs into the job.** History must stay reproducible.
14. **Style travels as text; identity travels as pixels.** Do not attach style plates to
    video models.
15. **Cheap checkpoint before expensive generation.** Approve the still, then shoot the
    video.
16. **Revisions and takes, never destructive replacement.** You need the old one to
    compare against.
17. **No silent fallbacks anywhere.** A shot that generated without its reference is worse
    than a shot that failed to generate, because it survives to the cut. *(This codebase
    upholds it for over-capacity references and violates it for endpoint-unsupported ones
    — see the gap flagged in Part 4.)*

---

## Appendix A — The chain, verified against a real generation

Everything above describes a mechanism. This appendix is the mechanism *observed*, so you
don't have to take the description on faith.

**The code path**, link by link:

```
@mention in a prompt document
  → renderDocument() emits a MentionResolution carrying the view's activeRevisionId
  → candidatesFromLayers() turns it into a reference candidate (role character/location)
  → resolveEffectiveReferences() fits it to endpoint capacity, assigns array position
  → requestBuilder pushes { payloadPath: 'image_urls[]', revisionId } onto uploads,
    and re-renders the prompt so that mention reads "Name (#ImageN)"
  → queue.submitBatch() resolves revisionId → durable local absolute path
    (main process only; the renderer never sees paths)
  → at 'uploading-inputs': adapter.uploadFile(localPath) → URL,
    setPayloadPath() appends it to provider_input.image_urls
  → adapter.submit(endpointId, providerInput) → fal
```

`setPayloadPath` is at `src/main/generation/queue.ts:104`; the upload loop at
`queue.ts:513`; the submit at `queue.ts:526`. The `[]` suffix on a payload path means
array-append, which is why upload order and array index are the same thing.

**A real job.** Project *Test Project 2*, job `b18d63f5-4fec-481a-9bdd-5148e20516d6`,
Seedance `reference-to-video`, state `succeeded`. Four images were sent. Resolving each
uploaded revision back to its source:

| `image_urls` index | Source | Token in the submitted prompt |
|---|---|---|
| 0 | clip reference binding, role `general` (the storyboard still) | *(none — bindings are not labeled)* |
| 1 | entity view **John / Front** | `John (#Image2)` |
| 2 | entity view **Rob / Front** | `Rob (#Image3)` |
| 3 | entity view **Destiny Pawm / Main** | `Destiny Pawm (#Image4)` |

Three `@mentions` produced three character-sheet uploads and three matching `#ImageN`
tokens, numbered in upload order. The submitted `effectivePrompt` also shows the layer
join working — a `[Project]` section carrying the film's style paragraph above the clip's
own `[…]` section, with no act or scene sections present, which is exactly what
`referenceScope: 'clip'` is supposed to do.

**One real wrinkle this exposes.** Index 0 is the storyboard still, and it carries **no
token**, because only *mentions* get relabeled — explicit bindings don't. So the model
receives an unaddressed first image and the mention numbering begins at `#Image2`. Nothing
is broken (the still still functions as a look/composition anchor), but the prompt never
tells the model what image 1 is for. If you are rebuilding this, consider labeling bound
references too.

To re-run this check on any job:

```sh
DB="file:$HOME/Documents/fal Movie Maker/projects/<slug>/project.sqlite?mode=ro"
sqlite3 "$DB" "SELECT json_extract(provenance_json,'\$.effectivePrompt'),
                      json_extract(provider_input,'\$.image_urls')
               FROM generation_jobs WHERE id='<job-id>';"
```

---

## Appendix B — Code map

| Concern | File |
|---|---|
| Entity/view schema | `src/shared/domain/entities.ts` |
| Mention documents | `src/shared/domain/mention-document.ts` |
| Reference roles & rules | `src/shared/domain/references.ts` |
| Prompt + reference resolution (pure) | `src/shared/prompting/resolve.ts` |
| Per-family in-prompt token syntax | `src/shared/catalog/reference-labels.ts` |
| Per-family prompting guides | `src/shared/catalog/prompt-guides.ts` |
| Breakdown/planning prompts (roster injection) | `src/main/services/storyboard-prompt.ts` |
| Tag matching, still generation, apply | `src/main/services/storyboard.ts` |
| Entity CRUD, views, default view | `src/main/services/entities.ts` |
| Endpoint resolution by inputs | `src/main/services/catalog.ts` |
| Request building (capacity, numbering, uploads) | `src/renderer/features/genspace/requestBuilder.ts` |
| Storyboard→video request loop | `src/renderer/features/storyboard/videoRequests.ts` |
| Canonical spec | `docs/spec.md` §5.1, §5.4, §6.1, §6.2 |
