# Third-party notices

## OpenCut (opencut-classic)

Portions of the editor (RF-EDIT program, docs/redesign-editor.md) are ported or adapted
from OpenCut — https://github.com/OpenCut-app/opencut-classic — pinned commit
`cf5e79e919144200294fb9fed22a222592a0aeea`, MIT License:

> Copyright 2026 OpenCut
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this
> software and associated documentation files (the "Software"), to deal in the Software
> without restriction, including without limitation the rights to use, copy, modify,
> merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
> permit persons to whom the Software is furnished to do so, subject to the following
> conditions:
>
> The above copyright notice and this permission notice shall be included in all copies
> or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
> INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
> PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
> HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
> CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE
> OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

Ported/adapted files carry a pointer to this notice. Current list:

- `src/renderer/features/editor/timeline/useEdgeAutoScroll.ts` (from
  `apps/web/src/timeline/hooks/use-edge-auto-scroll.ts`)
- `src/renderer/spike/compositor-gates.ts` (API usage patterns from
  `apps/web/src/services/renderer/compositor/`)
- `rust/` — full fork of the upstream `rust/` workspace (crates
  bridge/compositor/effects/gpu/masks/time + the `wasm` bindings crate), MIT license
  copy at `rust/LICENSE`. Built by `npm run build:wasm` into
  `src/renderer/vendor/compositor-wasm/` (committed artifact + `.b64` sidecar).
- `src/renderer/features/editor/preview-engine/types.ts` (from
  `apps/web/src/services/renderer/compositor/types.ts`)
- `src/renderer/features/editor/preview-engine/compositor.ts` (from
  `apps/web/src/services/renderer/compositor/wasm-compositor.ts`)
- `src/renderer/features/editor/preview-engine/video-cache.ts` (from
  `apps/web/src/services/video-cache/service.ts`)
- `src/renderer/features/editor/preview-engine/audio-manager.ts` (from
  `apps/web/src/core/managers/audio-manager.ts`)
- `src/shared/subtitles/` (from `apps/web/src/subtitles/`)

## opencut-wasm (npm)

`opencut-wasm@0.2.10` — MIT License, same copyright as above. Compiled WebAssembly build
of the OpenCut Rust crates (compositor/effects/masks/gpu). Consumed as a dependency;
`src/renderer/spike/opencut_wasm_bg.b64` is a base64 copy of its `.wasm` artifact
(regenerate with `npm run gen:spike-wasm`).

## mediabunny (npm)

`mediabunny@1.29.1` — Mozilla Public License 2.0. Used as an unmodified dependency
(WebCodecs demux/decode/encode/mux). Source: https://github.com/Vanilagy/mediabunny

## signalsmith-stretch (npm)

`signalsmith-stretch@1.3.2` — MIT License, Copyright (c) Geraint Luff / Signalsmith
Audio Ltd. Official JS/WASM AudioWorklet release of the Signalsmith Stretch
pitch-preserving time-stretch library; used as an unmodified dependency for the
editor's retime feature (RF-EDIT W10f). Source:
https://github.com/Signalsmith-Audio/signalsmith-stretch

## onnxruntime-node (npm)

`onnxruntime-node@1.29.0` — MIT License, Copyright (c) Microsoft Corporation. Native
ONNX inference runtime used by the identity-QC feature (main process only). License
copy: `resources/licenses/onnxruntime/LICENSE`. Source:
https://github.com/microsoft/onnxruntime

## OpenCV Zoo models (identity QC)

- `resources/models/identity/face_detection_yunet_2023mar.onnx` — YuNet face detection,
  MIT License, Copyright (c) 2020 Shiqi Yu. License copy:
  `resources/licenses/opencv-zoo-yunet/LICENSE`.
- `resources/models/identity/face_recognition_sface_2021dec.onnx` — SFace face
  recognition, Apache License 2.0. License copy:
  `resources/licenses/opencv-zoo-sface/LICENSE`.

Both from https://github.com/opencv/opencv_zoo, used as unmodified model weights.

## HyperFrames (motion vocabulary, adapted)

Campaign Maker's easing names and bezier set, the closed-form damped spring
(`springProgress`), the slam / pop / rise / push-in / press / exit presets and
the montage choreography (`src/shared/campaign/{composition,resolve,ops,montage}.ts`)
adapt ideas and formulas from the HyperFrames agent skills
(`hyperframes-animation`, `hyperframes-creative`) by HeyGen, licensed under the
Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0). No
HyperFrames code runs in the app; compositions are rendered by Campaign Maker's
own WebGPU pipeline. Pixel Point text-effect specs referenced by those skills
are unlicensed and were not used.

## HyperFrames runtime (npm `hyperframes@0.8.47`, vendored)

`resources/hyperframes/hyperframe.runtime.iife.js` is copied unmodified from the
`hyperframes` CLI package (`dist/hyperframe.runtime.iife.js`) by HeyGen, Apache
License 2.0. License copy: `resources/hyperframes/LICENSE-hyperframes.txt`. It is
inlined into preview compositions compiled by `src/shared/campaign/design-compile.ts`
(campaign-design-v1); renders go through the HyperFrames CLI, which injects its own
copy of the runtime.

## GSAP (npm `gsap@3.14.2`, vendored)

`resources/hyperframes/gsap.min.js` is copied unmodified from `gsap@3.14.2`
(`dist/gsap.min.js`), Copyright GreenSock / Webflow, under the GSAP Standard
"No Charge" License (https://gsap.com/standard-license). The file's copyright
header is retained; the license text as retrieved is in
`resources/hyperframes/LICENSE-gsap.txt`. Used as the animation runtime of compiled
HyperFrames compositions.
