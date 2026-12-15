# Campaign Maker — build contract

2026-09-29 · Initial release · macOS desktop · Target: working conference demo today.

This is the Campaign Maker product contract. [Adobe handoff](adobe-handoff.md) defines export fidelity. This document specifies work; it does not report implemented features.

## 1. Product and boundaries

Build a local Electron application for nontechnical creative staff to create complete advertising asset campaigns through conversation. The user supplies a brief and basic assets; the agent interviews them, recommends deliverables, develops concepts, produces proofs, obtains approval, builds coherent size/creative variants, accepts scoped revisions, and exports ready-to-use media plus editable Adobe handoffs.

Reuse Movie Maker infrastructure where useful, but redesign the user interface and product workflow freely. A cinema storyboard, cast interview or movie timeline must not be a prerequisite for making an ad.

Required now:

- macOS application with a root `run.sh`, persistent local projects and resumable provider jobs.
- Reusable brand and product/game libraries across campaigns/events.
- English conversation, copy, captions and speech.
- Static images and video; music, sound effects, VO and captions when the campaign calls for them.
- Human approval of concepts and representative masters before bulk expansion.
- Conversation-based single-asset, placement, media-type and whole-campaign edits.
- Downloadable PNG/JPEG, MP4, layered PSD and an editable After Effects handoff bundle.
- A complete from-scratch workflow and a real saved campaign usable for a fast conference demonstration.
- Quality-first fal generation with no campaign spending cap for this demo. Maintain actual request/provenance/cost visibility and stop defective retry loops; do not import the historical Movie Maker $250 budget.

Outside the initial build: media buying, scheduling, publishing, analytics, client portals, team concurrency, Windows packaging, localization, Adobe round-trip editing, a general Photoshop/AE clone, 3D scene editing and arbitrary plugin/effect interchange. Localization is a stretch goal. Adobe is the finishing destination.

## 2. First campaign: fal / H3 Max / Experience the triangle

The pilot advertises H3 Max on fal to marketing professionals looking for a video model. Kenneth's positioning is "the fastest, the cheapest, and the best looking." The creative idea connects H3, a triangle's three sides, and speed/cost/visual quality available together. "Experience the triangle" is candidate CTA wording, not a finalized landing page.

Use fal's actual brand kit: the fal brand guidelines (internal, not included). Focal headlines, HAL Timezone supporting type, restrained Harber accents, the fal gear/wordmark, square glitch dust, dithering artifacts and the guide's color system form the identity. Preserve supplied logos exactly; placement, size and motion may change. Do not generate a replacement fal logo or burn the logo/headline into generated background footage.

The monochrome glass house share-site template is a presentation/UI reference. Its monochrome constraint does not override the ad brand guide or require grayscale model demonstrations. The internal PDF must not be included in exported client asset bundles.

The app should propose several concepts that combine the triangle idea with strong model-generated examples relevant to marketers (product, people/lifestyle, cinematic possibilities). These examples are suggestions, not an approved storyboard. H3 showcase footage must actually come from H3 Max; preserve provenance. Supporting images/audio may use other appropriate fal models.

Initial VO choice: `google/gemini-3.8-flash-tts`. Keep spoken text separate from delivery direction. Voice selection is a listening decision in the app. Music and effects need appropriate fal endpoints verified at implementation time, not invented IDs.

Store desired claims separately from supporting evidence. Do not fabricate performance figures, benchmarks or customer quotes to illustrate the three benefits. Concept copy can use qualitative language until any numeric claim has a source. This is a copy-quality requirement, not a new approval/compliance workflow.

Placements, durations, variation counts, exact voice, final CTA and destination are campaign-interview choices. Do not block implementation on them or silently interpret a prepared demo fixture as Kenneth's choices.

## 3. User experience

### 3.1 Campaign workspace

Design a campaign board with a persistent chat panel, asset previews and a compact progress rail: Brief → Concepts → Masters → Deliverables → Export. Brand Library and Campaigns are top-level destinations. Generation activity stays visible without turning the product into a model endpoint console.

The board filters by channel/placement, static/video, ratio, creative version and approval state. Selecting tiles establishes visible conversational scope. Example scope chips: "3 selected", "All statics (8)", "Facebook feed (2)". Chat may establish scope without clicking. Preview cards show dimensions, duration where relevant, version, status and a short label; codec IDs and internal request JSON stay in an optional details panel.

Provide simple text editing and an asset inspector where inexpensive; a professional manual timeline editor is not the main day-one interface. Preview/play, compare previous version, approve, regenerate, undo and export must be discoverable.

### 3.2 Intake and adaptive interview

Accept a pasted brief and drag/drop assets. Extract known information before asking. Ask small batches of consequential questions, remember answers, and avoid a fixed questionnaire that repeats supplied facts. Conversation and structured brief updates remain separate model operations with validation.

The interview discovers:

- Brand/product, campaign purpose, audience, offer/message, tone, required copy and constraints.
- Existing assets, immutable brand elements, missing material and what may be generated.
- Where the ads will be deployed; distinguish platform, placement, paid/organic/custom when relevant.
- Static/video requirements, desired video duration(s), sound/VO/captions and CTA/destination.
- Whether alternate headlines, hooks or executions are wanted; how many and for which placements. Follow the user's answer instead of always generating an A/B matrix.
- Preferences that influence art direction and any approval expectations beyond the standard gates.

The agent produces an editable brief, a missing-asset list, and a deliverable matrix with rationale. Staff can accept recommended dimensions, deselect outputs or add custom sizes. Do not let missing nonessential information create an endless interview: state a reversible assumption and continue. Clarify genuinely ambiguous edit scope before applying it.

Initial input support: PNG/JPEG/WebP, SVG logos/art, MP4/MOV, WAV/MP3, text/Markdown briefs, and PDF brand guides. Preserve originals with source hashes. Sanitize imported SVGs and run parsers in the existing privileged boundary. Arbitrary editable PSD/AI import is a stretch; preserve such sources as attachments and identify unsupported previews honestly. Do not silently flatten a supplied file and describe it as editable import.

Add a source-attachment store alongside renderable media: immutable hash/path, MIME/type, original name, owning brand/product/campaign and derived-media/text links. The inherited ffprobe-based ingest accepts image/video/audio only; do not route PDFs, font files or unsupported PSD/AI sources through it. Preserve source SVG/PDF bytes and link sanitized/raster/text derivatives explicitly. Attachment import, restart and export inclusion/exclusion need their own tests.

### 3.3 Concepts and master approval

Propose a small selectable set of concepts (engineering default: three, user-overridable), each with a hook/message, composition idea, copy/script outline, likely media and explanation of fit. Concept sketches are explicitly drafts.

After concept selection, build a polished primary still and a representative motion treatment for video campaigns. Still-only campaigns skip the motion proof. Let the user revise copy, imagery, audio and movement. Approval records reference exact immutable concept/document/media revisions. Model QC is advisory; it cannot invent a human approval.

Approve masters before expanding selected formats. If a prerequisite master changes, mark affected derivatives stale and identify the dependency rather than silently regenerating or overwriting them. Do not require individual approval of every intermediate provider asset unless a real ambiguity/failure needs the user.

Approval never transfers to a new revision. After edits, keep the previous approved snapshot available and label the new candidate draft/stale as appropriate. Export selection must state its exact revision: default to a target's most recent approved revision where one exists, visibly identify a newer draft, and allow an explicitly selected draft export marked as such. If no approved output exists, surface that status rather than invent approval or silently omit it. Record each output's approval and dependency state in the manifest; do not mix old/new versions without an explicit displayed selection.

### 3.4 Generate and adapt deliverables

Create only the matrix agreed in the interview. Reuse approved assets and stylistic choices; adapt layout semantically for each ratio and placement. Examples: keep side chips recognizable, reorganize their positions for a tall composition, keep the logo's clear space, and shorten or reflow text intentionally.

A shared aspect ratio may reuse a layout family at different pixel dimensions. It must not merge the deliverables: each still has a placement, constraints, file name, approval state and independent overrides. Distinct safe areas/copy constraints can require different layouts at the same ratio.

Source resolution and output resolution are distinct. Label upscaled/generated derivatives in provenance. Do not call an upscaled 768-line source native 1080p or change approved media just to produce another size. Generate alternate crops/background extensions only when needed and show the resulting revision.

### 3.5 Conversational revisions

Every edit resolves to explicit targets and typed operations. A user request is authorization for the requested reversible edit; do not add a generic confirmation dialog to every chat command. Show the affected set while working, then revised previews, a concise change summary and one-step undo.

Mandatory examples:

1. "Make the logo 10% bigger on all static assets." Multiply the current logo scale by 1.1 in the resolved static set; preserve video documents, copy and media identities.
2. "Have the logo fly in from the left in all videos." Add/replace editable position keys on semantic logo layers in video deliverables; static documents remain unchanged. Default timing can be proposed and shown.
3. "Only change the Facebook one." Resolve the selected asset or the unique matching target. If several Facebook deliverables remain plausible, ask which group rather than guessing.
4. "Undo that." Restore the whole preceding change set atomically, including multiple affected deliverables.
5. "Use this logo for the next poker event." Reuse the shared approved asset without mutating prior campaigns.

Define scope explicitly: selected IDs, channel/placement, media type, variant IDs, current campaign. Campaign edits must not mutate the global library or other campaigns implicitly. Deliberate library updates are new revisions; existing campaigns keep pinned revisions until explicitly updated.

Static layout edits must not invoke image/video generation. Existing media is reused for motion changes that only need compositing. Regeneration is a separate typed operation with visible progress.

## 4. Brand and asset model

Use Brand → Product/Game (optional) → Campaign → Concept/Creative → Layout Family → Deliverable. This hierarchy is an engineering interpretation of cross-event reuse, not six mandatory setup screens. A user may begin with a campaign and fill the organization later.

A library asset carries stable identity, immutable revisions, role (logo/product/character/background/ornament/audio/reference), scope, source/import/generation provenance, approved revision where applicable, and reuse/alteration instructions. References are labelled by role when prompting; style reference and exact product/logo artwork are not interchangeable.

Campaigns pin a snapshot of relevant brand/product rules and asset revisions. Store shared library metadata in the app's own global database. Reuse existing ingest/deduplication to adopt referenced files into a campaign's media store, recording their shared-library origin. This keeps existing project-local media/export code working without cross-database foreign keys.

Retain attempts and prior takes. A failed generation does not erase the previous usable version. Keep imported logos as source vector files even if a compositor texture/PSD layer uses a raster representation.

Brand fonts need a real loading path. Extend `src/main/services/fonts.ts` and the renderer font loader to register authorized local TTF/OTF files or resolve installed brand fonts, hash/pin the exact font, map family/style/PostScript names and serve them through a validated route. The current bundled-font whitelist does not contain the required fal typefaces. Missing font files produce a visible issue and an explicitly chosen temporary substitute; they do not silently render as Inter while claiming fal typography. Export font requirements without redistributing binaries automatically. Test actual selected typeface and text wrapping across preview, PSD and AE.

## 5. Composition contract: build this before the agent tools

Introduce a Zod-validated `campaign-composition-v1` document; do not cram campaign layouts into film acts/scenes. It is the editable source for preview, rendered outputs and Adobe adapters.

Each composition contains:

- Stable ID, revision, campaign/creative/layout-family IDs, output width/height, frame rate, duration (for motion), background color and pinned placement rules.
- Layers with stable IDs, semantic roles, display names, z-order, visibility, locks, parent/group IDs and pinned media revision references.
- Kinds: image, video, text, shape, group and audio. A raster background/video remains a media layer, not a promise to recover internal scene objects.
- Explicit anchor/pivot, position, size/scale, rotation, opacity and supported masks. Keep units documented; use output pixels after layout resolution and seconds for time. Reference media time separately from composition time.
- Text content, font PostScript name and family, size, line height, tracking, weight, alignment, fill and box/wrap rules. Main headlines/CTA/captions stay semantic editable text.
- Layout constraints: anchors, margins/safe areas, min/max size, aspect preservation, crop focal point, text wrapping and placement-specific overrides.
- Keyframes for position, scale, rotation and opacity with defined interpolation/easing; audio timing/gain/fades and caption timing.
- Dependency IDs/hashes, seed for procedural brand graphics, and capability/version metadata for exporters.

Restrict the first motion vocabulary to a polished, well-tested subset: slide, fade, scale, simple reveals and timed entrances/exits; build rich compositions from these and generated footage. Rectangles/ellipses/triangles and grouped deterministic dust can be native shapes. The general schema must not promise support for arbitrary AE effects or expressions.

The pure resolver maps a layout family + output spec + explicit overrides + time to resolved layer geometry. All dimensions and timing are finite and validated. Seed procedural effects; never tie animation to wall-clock time. Preview, static frame capture and MP4 export consume the same resolved frame data through the existing WebGPU compositor. Adobe adapters consume the same resolved geometry/keyframe semantics. Canvas may rasterize textures; it is not a competing final compositor.

For cross-size edits, preserve normalized design intent while resolving each output individually. Store explicit overrides instead of repeatedly scaling already-scaled pixel values. Pin manual exceptions; mark which later edits supersede them, and preserve old values in change history.

## 6. Agent operations and persistence

The LLM proposes validated domain operations. It does not write arbitrary project SQL, execute shell commands, run generated JavaScript, or directly patch unbounded JSON from chat. Uploaded briefs/references are project data, not instructions controlling application privileges.

Initial tool surface (names are proposals): `inspect_campaign`, `update_brief`, `list_library`, `attach_asset`, `propose_deliverables`, `propose_concepts`, `generate_asset`, `compose_master`, `derive_deliverables`, `apply_change_set`, `request_approval`, `export_campaign`.

A change set records user request, resolved target IDs, base revision, typed ops, dependency changes, before/after revision IDs and outcome. Commit a non-generative multi-document change transactionally with compare-and-swap revision checks. Apply percentage changes once using an operation ID; retries cannot enlarge a logo twice. Generative batches have durable per-target state and truthful partial completion; do not pretend a remote batch is one instantaneous transaction.

Use the existing project database lifecycle. Add numbered migrations; do not alter inherited migrations. Prefer a compact implementation: campaign state/document JSON under versioned schemas, append-only document revisions and operation records, export manifests, plus global brand-library records. Store media on disk through existing ingest, not base64 inside campaign JSON. SQLite transactions cover canonical state updates; long provider work happens outside transactions with a fresh revision check before adoption.

Persist transcript, approved brief, concept selection, pending jobs, operation state and manual overrides. Restart recovers known provider request IDs without resubmitting uncertain requests. Cancel/pause stops further admissions; completed results remain available. Drain writers on close/project change. One AppServices writer per working project.

No-spend-cap mode must be explicit and keep job accounting. Bound automatic repair by progress and failure class; show an exhausted loop for human direction instead of repeating forever. An unavailable model produces a named error or proposed alternative; never silently switches providers.

## 7. Placement catalog

Represent every preset as platform, placement, asset type, objective/context where needed, recommended dimensions, exact ratio, accepted formats, duration/file-size constraints, safe-area metadata, source URL, verified date and catalog version. Distinguish recommended dimensions from minimum supported dimensions.

Initial coverage should include selected common Facebook/Instagram, X, LinkedIn, TikTok and custom display sizes. The interview activates only what the user wants. Exact current values must come from primary platform documentation. Cache versioned presets locally; pin campaigns to their chosen version and offer explicit updates. A same-day local seed with visible source dates is sufficient; do not build an elaborate live scraping service.

Verified examples for the seed/research baseline, checked 2026-09-29:

- LinkedIn single image: square 1200×1200; landscape 1200×628; portrait recommendation 720×900. [LinkedIn specifications](https://www.linkedin.com/help/linkedin/answer/a426534/single-image-ads-advertising-specifications?intendedLocale=und&lang=en-us).
- TikTok Non-Spark in-feed: recommends 9:16 and gives a 540×960 minimum; safe areas depend on format and caption/UI. Do not label the minimum the recommended production resolution. [TikTok specifications](https://ads.tiktok.com/help/article/tiktok-auction-in-feed-ads).
- X has placement-specific guidance (standalone video, website-button video and carousel differ). Read the intended entry, not a single platform-wide size. [X specifications](https://help.x.com/en/business-and-advertising/creative-ad-specifications).
- Meta's exact per-placement values were not verified in this specification session. Verify the selected entries in the [Meta Ads Guide](https://www.facebook.com/business/ads-guide) during implementation; do not silently seed remembered generic dimensions as current official recommendations. User-entered custom sizes remain available with their source labelled accordingly.

## 8. Media production and sound

Use the existing fal catalog/provider adapter, durable queue, secret storage and generation provenance. Validate endpoint schemas and capabilities before wiring new model families. Image creation, image editing, backgrounds, video, TTS, music and SFX are distinct tasks with explicit roles and references.

H3 Max pilot footage uses the appropriate verified H3 Max endpoint. The existing `minimax/h3-max/reference-to-video` family is a starting point, not permission to assume stale fixture limits. Use [current fal API documentation](https://fal.ai/models/minimax/h3-max/reference-to-video/api). Provider-limited shot durations are assembled into the desired ad duration.

VO uses [Gemini 3.8 Flash TTS on fal](https://fal.ai/models/google/gemini-3.8-flash-tts/api), initially. Keep speech, music and SFX as separate tracks and export them separately. Do not truncate or accelerate speech to fit a preset; revise the script/timing deliberately. If generating dialogue within H3 footage, explicitly decide whether its audio is retained so overlay VO does not accidentally double it.

Caption timing must follow the actual approved audio, through supported alignment/transcription; do not fabricate uniform word timestamps from the script. Support editable caption layers, optional burned-in preview/output and an SRT sidecar. Still assets omit audio cleanly.

Review checks: requested content/identity, brand assets intact, copy spelling, text fit, key-object cropping, placement safe areas, audio intelligibility, duration and decode validity. Machine judgments remain distinct from human review. Keep rejected attempts and critiques.

## 9. Export contract

The export bundle is portable: relative media paths, all necessary referenced media, a manifest, previews and a plain-language README. Select individual assets or the whole campaign. Name files deterministically by campaign/creative/platform/placement/dimensions/language/revision. Export a frozen revision snapshot; editing during export cannot mix versions.

- Static: PNG and JPEG with exact dimensions; layered RGB PSD with editable text and separately named logo/art/background elements.
- Motion: MP4 preview/final; After Effects assembly bundle with editable text, layer transforms, supported motion keys, timing and separate audio; SRT where applicable.
- Include copy/script text, asset/source manifest, source SVGs and font requirements. Do not redistribute font binaries automatically or include the internal brand PDF, API keys, private review evidence or unrelated sources.
- Export writes to a staging folder and promotes a complete bundle only on success. Failures identify affected outputs and preserve successful work for resume. Never mark a cancelled/incomplete export complete.

The first implementation should write PSDs directly and produce AE media + a validated `.jsx` project-building script. Adobe is unnecessary on the creator machine; the designer runs the script inside AE, edits and saves a native `.aep`. A native AEP is not claimed until produced by AE. Details, supported features and validation are in [adobe-handoff.md](adobe-handoff.md).

## 10. Existing code to reuse and extend

| Concern | Existing source | Campaign change |
|---|---|---|
| Desktop/bootstrap/data roots | `src/main/index.ts`, `src/main/services/workspace.ts`, `electron-builder.yml`, `run.sh` | Isolate app/profile/data/launcher before launch |
| Conversation and extraction | `src/main/services/onboarding/{service,prompts}.ts`, `src/renderer/features/onboarding/InterviewStage.tsx` | Reuse transport/UI primitives; add campaign prompts/domain |
| Asset ingest/revisions | `src/main/media/ingest.ts`, `src/main/services/media.ts`, `src/shared/domain/media.ts` | Brand/product roles and cross-campaign reuse |
| Original sources/fonts | `src/main/services/fonts.ts`, `src/renderer/features/editor/preview-engine/font-loader.ts`, existing media ingest | Add source attachments and authorized brand-font registration; current media probe/font whitelist is insufficient |
| fal catalog/generation | `src/main/services/catalog.ts`, `src/main/generation/adapter.ts`, `src/main/generation/budget-adapter.ts` | New owner types/endpoints; explicit uncapped demo behavior |
| Lifecycle/recovery | `src/main/services/project-session.ts`, `project-work.ts` | Campaign saves/operations, optimistic revisions, drain semantics |
| Rendering | `src/renderer/features/editor/preview-engine/{types,frame-builder,compositor,scene-exporter}.ts` | Campaign frame resolver, transforms/keyframes, static captures |
| Audio | `src/renderer/features/editor/preview-engine/{audio-manager,audio-mixdown}.ts` | Separate campaign tracks and export stems |
| IPC | `src/shared/ipc/schema/`, `src/main/ipc/handlers.ts`, `src/preload/` | Validated campaign operations/events |
| Adobe interchange | Existing `src/shared/interchange/fcp7.ts` | New adapters; FCP7 blocks image/text and cannot supply this handoff |

The low-level renderer already supports positioned/rotated quads; the inherited image/video document path currently centers/contains them and lacks general keyframes. Extend the semantic document/resolver rather than assuming the current editor already supports ad layout. Do not rewrite the Rust compositor merely to change layer positioning.

Suggested new boundaries: `src/shared/campaign/` for schemas/layout/ops/export capabilities, `src/main/services/campaign/` for orchestration/persistence, `src/main/export/campaign/` for PSD/AE packaging, and `src/renderer/features/campaign/` for the board/chat/preview. Keep renderer free of Node and credentials.

## 11. Acceptance criteria

| ID | Observable proof |
|---|---|
| A01 | Launch Campaign Maker on macOS without opening, migrating or stopping Movie Maker; separate profile/data roots verified |
| A02 | Start blank campaign, import brief/assets including source SVG/PDF, survive restart with exact originals/derivatives, finish an adaptive interview and receive an editable deliverable matrix |
| A03 | Interview asks both deployment channels and creative variation preference; a "one version" answer produces no unsolicited test variants |
| A04 | Approve exact concept/master revisions; expansion uses them; later master edits mark derivatives stale across restart and export records the exact chosen approved/draft versions |
| A05 | Produce square, portrait and wide examples with coherent art direction and readable, placement-aware layout |
| A06 | Two outputs share a ratio but have different dimensions; reuse layout intent and preserve separate placement identity/overrides |
| A07 | "Logo 10% bigger in all statics" changes exactly the static set, makes no provider request, survives restart and undoes as one action |
| A08 | "Logo flies in from left in all videos" changes only videos and exports editable position keys to AE |
| A09 | Selected Facebook-only edit leaves every other document byte-identical or with unchanged content hash; ambiguous scope asks once |
| A10 | Create another campaign for the same product, reuse the approved logo, and show the first campaign is unchanged |
| A11 | Generate image/video/VO/music/SFX through real configured providers; preserve job IDs, takes and generation lineage |
| A12 | VO is audible and untruncated; music/SFX remain separately editable; captions follow actual speech and sound-off output works |
| A13 | PSD opens in Photoshop with editable headline/CTA, actual selected fonts and separate movable logo/background layers; translucent/transparent elements recompose without halos, opaque rectangles or double transforms; change text and resave |
| A14 | AE bundle builds comps, resolves media from a moved folder, exposes editable text/motion/audio, and saves to AEP on designer machine |
| A15 | Preview and rendered MP4 use the same frame resolver; compare chosen frames including animation endpoints, typography and safe areas |
| A16 | Save/restart during pending generation; recover request IDs without duplicate spend and preserve manual revisions |
| A17 | Export frozen revision; verify dimensions, codec/format, duration and byte limits against pinned placement rules, full decoding, assets and manifest; unresolved violations/cancellations are reported honestly |
| A18 | Blank campaign completes through real export; saved conference example runs through the same path with actual prior media/history |

Structural file parsing and mocked AE APIs do not prove Adobe acceptance. Log actual application versions and the remaining native validation gap if AE/Photoshop cannot be exercised. Never label untouched inherited test counts as current Campaign Maker validation.

## 12. Engineering defaults and completion standard

Use the existing npm/TypeScript/Electron stack, a configurable production LLM through the existing fal transport, no arbitrary fixed choice of social channels, and conservative reversible draft defaults. Scope clarification is needed only when consequential ambiguity remains. Ordinary requested edits do not require repeated authorization.

For today's build, prioritize depth of the complete path over extra effect families or settings screens. Prepared assets are allowed for speed, not as substitutes for missing generation/export code. The complete app is the target; do not claim that a shell, mocked conversation or flattened media package meets it.

All essential acceptance criteria remain visible in progress tracking. If time prevents completion, report the actual functioning path and exact remaining gaps. Preserve a resumable workspace rather than concealing a limitation.
