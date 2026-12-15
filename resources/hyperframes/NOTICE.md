# Vendored HyperFrames runtime + GSAP

| File | Source | License |
| --- | --- | --- |
| `hyperframe.runtime.iife.js` | npm `hyperframes@0.8.47`, `dist/hyperframe.runtime.iife.js`, unmodified (HeyGen, https://github.com/heygen-com/hyperframes) | Apache License 2.0 — `LICENSE-hyperframes.txt` |
| `gsap.min.js` | npm `gsap@3.14.2`, `dist/gsap.min.js`, unmodified (GreenSock / Webflow) | GSAP Standard "No Charge" License — `LICENSE-gsap.txt` |

Used by `src/shared/campaign/design-compile.ts`: the preview target inlines
both files (plus the app's player bridge) into the compiled composition; the
render target references `gsap.min.js` relatively and lets the HyperFrames CLI
inject its own runtime. Update both files together with the pinned CLI version.
