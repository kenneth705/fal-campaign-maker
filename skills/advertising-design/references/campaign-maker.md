# Campaign Maker integration

Applies to the independent `ad Maker` / Campaign Maker repo, not the original `fal-movie-maker`. Inspect live code before assuming this September 30, 2026 snapshot is current. The skill supplies design judgment; it does not automatically expand renderer capabilities.

## Installed guidance and source of truth

- Portable skill: `skills/advertising-design/` in the Campaign Maker repo; installed in Codex's skills folder.
- Research corpus and collection method: `docs/research/advertising/` in the repo. The atlas is the distilled working reference; do not stuff the whole corpus into each prompt.
- Runtime digest: `src/main/services/campaign/advertising-guidance.ts` consumed by `prompts.ts` and `pipeline.ts`. Keep its design principles consistent with this skill when changing them. The Electron app reads the compiled digest, not SKILL.md dynamically.
- Follow project AGENTS/CLAUDE rules for launch, credentials, approval gates, immutable revisions, exports and Kirby. Use `campaign-maker-ad-maker` for existing review evidence. The source Movie Maker app/data is out of scope.

## Map design intent into supported fields

| Design decision | Current field | What survives |
|---|---|---|
| Audience promise + mechanism | `hook`, `message`, `whyItFits` | Concept rationale and revisions |
| Spatial intent | `compositionIdea` | Limited edge/split/band selection; not arbitrary geometry |
| Final words | `headline`, `subhead`, `cta` | Editable composited text; honor the concept prompt's word budgets (not enforced by the string schema) |
| Art plate | `mediaPlan` background prompt | Image generation/reference styling |
| Motion intent | `mediaPlan` footage prompt | One animated background/source shot |
| Breadth showcase | `montage` subjects/prompts, `beats` | Optional short-slice montage with preset timing |
| Required footage/characters | supplied `mediaPlan` assets, `overlays` | Existing asset-role route; do not generate substitutes |
| Voice and sound | `voScript`, `voDirection`, `musicDirection`, `sfxDirection` | Existing audio generation and transcription route |
| Color relationship | `palette` | Supported brand/foreground/accent colors |

Honor the user's asset names and roles exactly. Keep real logos and type in their composited layers. Describe visual proof in supported background/footage assets. Although the schema names `hero`, separately generated hero items are not currently routed to rendered content; don't depend on one until that is implemented and tested.

## Known production limits

**Layout:** `compositionIdea` is reduced to `edge`, `split` or `band`; remaining geometry is determined later. A detailed prose grid does not create a new layout family. Background images are generated in broad aspect families before exact per-placement text boxes are known, so copy-safe zones are not enforced precisely. Inspect the plate with the actual layout. A future fix needs typed layout intent and resolved regions passed to generation—not more adjectives.

**Motion:** runtime choreography and montage windows are preset. Storyboard guidance improves choices but cannot promise a bespoke narrative edit, exact match cuts, arbitrary two-up composites or custom timings. Offer a supported treatment, or mark the advanced treatment as a separate implementation/finishing requirement.

For supplied footage, an empty generated `montage` does not suppress the supplied-clip edit. The current source-selection path uses the longest supplied clip behind opening/closing copy; middle slices follow the runtime's plan and may repeat clips. Source audio is disabled in that slice path. Exact windows depend on duration/VO and must be read from `supplied-plan.ts` / `montage.ts` before making a frame-accurate promise. Three files do not necessarily mean three visibly different worlds, styles or capabilities: inspect them first.

The fal layout can still add default glow, ghost text and other ornaments even when the concept copy is restrained. Inspect actual documents and use supported scoped layer edits to remove conflicting defaults when authorized. Do not invent a persistent label/new text-layer route; verify the current operation schema or use existing supported text slots. Internal provenance and capability notes normally belong in the production handoff, not in the consumer headline.

**QC:** technical score and bounded auto-fix cover visible legibility/composition. Creative and art-direction concerns remain advisory. Three sampled frames cannot establish pacing, reading holds, transitions, sync or audio. Inspect full exports during morning testing. Passing QC is not “agency-ready,” real-world performance or human approval.

**Editability:** PSD is layered output; AE is a portable JSX/media handoff. Do not claim a native AEP until After Effects creates it. One WebGPU composition drives previews/exports. Do not create an alternate picture compositor to implement this skill.

## Use the skill for the H3 campaign

Start from Kenneth's actual current brief and supplied footage/characters, not an old discovery summary. Separate approved H3 product claims from illustrative generated results. A broad showcase can communicate range; it cannot establish speed or price without evidence. Preserve the three-benefit idea if still requested, while giving each placement a clear entry point.

Useful questions to resolve in the creative work: Is the first frame about a marketer's outcome or an anonymous cinematic scene? Does each supplied shot prove a different capability? Is the triangle communicating relationships or merely taking up space? Does the mascot keep its requested corner without forcing the main message to become unreadable? Don't silently drop required elements to improve an aesthetic score.

## Morning test

Use an isolated fresh Campaign Maker workspace, not a copied workspace database with absolute paths. Rebuild through the established launcher/build path; don't close the user's live window. Generate fresh concepts for the same brief to test the new digest; existing concepts and approved masters are not rewritten automatically.

Compare the same placements/brief/assets with the previous version. Check the idea and proof first, then actual-size static readability, then full motion and sound. Log exact versions and real user critique. If an idea is good but the runtime flattens it, record an implementation limitation rather than “fixing” the skill into the same three templates.
