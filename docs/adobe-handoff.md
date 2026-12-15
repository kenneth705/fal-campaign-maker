# Adobe handoff — implementation decision and validation

2026-09-29. Proposed engineering route for the confirmed requirement: designers can finish the ads in Photoshop and After Effects; creators should preferably not need Adobe installed. No exporter has been implemented or validated in this specification session.

## Delivery design

Write layered PSD directly. For motion, export a folder containing source media and a generated `.jsx` that assembles editable compositions inside the designer's After Effects. The artist then saves an AEP normally. This satisfies the intended one-way handoff without requiring Adobe on Campaign Maker's machine; it does not promise an already-created native AEP.

Adobe documents ExtendScript and running JSX files through File → Scripts → Run Script File. This establishes the supported entry point, not proof that our future exporter preserves every property. [Adobe scripting documentation](https://helpx.adobe.com/after-effects/desktop/automate-in-after-effects/automate-animation/scripts.html).

Do not spend today's build reverse-engineering native AEP or generating undocumented AEPX structures. Do not use the existing Premiere/FCP7 path; it excludes image/text clips and omits features required by ads.

## Portable folder

```text
campaign-name-r0007/
  README.txt
  manifest.json
  copy/campaign-copy.txt
  previews/...
  static/<placement-and-size>.png
  static/<placement-and-size>.jpg
  photoshop/<placement-and-size>.psd
  after-effects/build-campaign.jsx
  media/<content-hash>.<ext>
  sources/<original-logo>.svg
  captions/<video>.srt
  fonts/required-fonts.json
```

The JSX locates the bundle relative to its own file. It must work after the folder is moved. The manifest freezes campaign/composition/media revisions, output specs, files/checksums, font identities, exported capabilities and any disclosed rasterized components. Never reference absolute developer paths or expiring provider URLs.

## Minimum editable contract

| Element | Photoshop | After Effects |
|---|---|---|
| Headline/body/CTA | Native editable horizontal text with font/size/color/alignment | Native text with content/style and supported animated properties |
| Logo/product cutout | Separate named layer; preserve original SVG/source alongside | Separate replaceable footage/layer; source included |
| Background/footage | Separate image layer | Replaceable footage, timing and source trim |
| Simple shapes/triangle | Native supported shape where reliable, otherwise separate transparent layer with disclosed rasterization | Native shape layers for supported primitives |
| Groups/order | Named groups and meaningful layer order | Precomps or parent/null hierarchy with named layers |
| Position/scale/rotation/opacity | Editable independent element layers; preserve representation/transform metadata where supported | Editable transforms and keyframes, including anchors/easing |
| Dust/dithering | Separate named artwork layers; deterministic source retained | Native grouped shapes where practical; unsupported complex effects may be isolated pre-rendered elements |
| Masks/effects | Only tested subset; record rasterization per element | Only tested native subset; isolate unsupported decoration rather than flattening all ad content |
| Audio | Not applicable | Separate VO/music/SFX layers with timing/gain/fades |
| Captions | Editable text when included in static frame | Timed native text plus SRT sidecar |

Generated scenery/video is a media element. It is not an editable reconstruction of every object visible inside its pixels. Main ad text, logo and authored entrance animation must never be flattened to hide an exporter gap.

## PSD implementation

Evaluate `ag-psd`, a JavaScript PSD reader/writer. Its current documentation describes limited text support and requires the caller to supply layer/composite raster data; some Photoshop features, color modes and bit depths are unsupported. Begin with horizontal text, RGB 8-bit and basic layers/groups. Pin the tested version. [Library documentation](https://github.com/Agamnentzar/ag-psd).

Use canonical compositor frame/layer captures for preview bitmap data and the semantic document for native text metadata. Supply consistent text-layer pixels and the composite preview; avoid stale caches and duplicate visible raster text. Match actual font PostScript names, line breaks, baseline/box positioning and tracking; preserve editable strings. Explicitly test whether Photoshop asks to update the text rendering, and document any unavoidable behavior rather than hiding it.

Isolated captures require transparent clear, an explicit premultiplied-to-straight alpha conversion contract for PSD pixels, and correctly bounded layer rectangles/offsets. The inherited opaque movie background cannot be used for every isolated layer. For initial raster artwork, bake resolved scale/rotation into a transparent element capture and store its resulting bounds; do not also apply the same transform in PSD metadata. Native text uses its mapped text geometry with matching cached pixels. Keep source artwork alongside the export. Test partially transparent overlapping layers for black/colored halos, unexpected opaque rectangles and doubled transforms.

Smart objects/vector text/masks are not "supported" just because a library type has a field. Prove each promised capability. Separate raster artwork layers with original SVG sources are a viable initial representation where native vector support is not reliable. Never silently replace all semantic layers with one composite.

## After Effects assembly implementation

Generate JSX from trusted templates and validated data. Encode all user copy/paths as data with safe serialization; never interpolate arbitrary user/model code. Account for ExtendScript's supported syntax/runtime and include a compatible data parser if needed; do not evaluate user text.

Build a campaign-specific root folder and named comps without closing or overwriting an existing unsaved project. Check files/fonts first and present a clear missing-resource report. Import each source once, instantiate layer instances separately, and map output dimensions/fps/duration exactly.

Map resolved composition position/anchor/scale/rotation/opacity, z-order, layer in/out points and media source offsets deliberately. Map supported easing or bake an explicitly documented supported sampling representation; verify motion at intermediate frames, not just start/end. Avoid proprietary third-party plugins in the initial bundle.

Create text layers for copy/captions, simple shapes for the triangle, and separate audio. A left-entry logo animation must expose position keys in AE. The script may leave the project ready for the artist's normal Save As; do not alter global Adobe security preferences or assume file-write permission is enabled. No network access is necessary to assemble a self-contained bundle.

## First engineering checkpoint: export before UI breadth

Use a tiny synthetic fixture with a background, transparent logo, headline in a genuinely loaded brand font, triangle, overlapping translucent ornaments, and a five-second logo entrance plus VO/music test tracks. This fixture tests file interchange; it is not a campaign proof or human-approved art.

1. Resolve square and portrait versions from the same semantic document.
2. Export PNG + PSD and MP4 + AE bundle using the same geometry/timing rules.
3. Parse PSD dimensions/layer names/text; then open in Photoshop, edit text/move the logo, save and reopen.
4. Run JSX in AE, inspect/edit logo keys and text, mute tracks independently, save/reopen AEP, and test a moved bundle folder.
5. Compare reference stills and several motion frames. Establish a practical tolerance for rasterization/antialiasing differences without accepting different line wraps, wrong geometry, missing elements or timing drift.
6. Record exact Adobe versions, tested features, script messages, screenshots/output evidence and unresolved differences in local QA artifacts.

A read-only directory scan found Photoshop 2026 in `/Applications`; it did not show After Effects there. Native tests remain unperformed. Do not install applications or claim AE compatibility by parsing a JSX file. The implementation agent must report if actual Adobe validation remains unavailable; other work can continue while that validation gap is explicit.

## Scope limits

Adobe modifications end the workflow. No importing the edited PSD/AEP back into Campaign Maker, no bidirectional synchronization, and no generic arbitrary effect conversion in today's build. Prefer a small well-proven editable vocabulary over a long unverified export feature list.
