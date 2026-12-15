# Third-party licenses

- `ltx-desktop/` — LTX Desktop (Apache-2.0), source of the ported video editor. Upstream: https://github.com/Lightricks/LTX-Desktop @ 24a8440. Copied files carry Apache-2.0 headers and modification notices.
- `THIRD_PARTY_NOTICES.md` and `opencut-rust/LICENSE` — OpenCut-derived editor code and bundled WASM (MIT). Packaging copies these from the canonical files at the repository root and `rust/LICENSE`.
- `opencv-zoo-yunet/` — YuNet face-detection ONNX model (`resources/models/identity/face_detection_yunet_2023mar.onnx`), MIT, © 2020 Shiqi Yu. Upstream: https://github.com/opencv/opencv_zoo (models/face_detection_yunet).
- `opencv-zoo-sface/` — SFace face-recognition ONNX model (`resources/models/identity/face_recognition_sface_2021dec.onnx`), Apache-2.0. Upstream: https://github.com/opencv/opencv_zoo (models/face_recognition_sface).
- `onnxruntime/` — ONNX Runtime (`onnxruntime-node` npm package, bundled native inference runtime), MIT, © Microsoft Corporation. Upstream: https://github.com/microsoft/onnxruntime.

- `dinov2/` — DINOv2 ViT-S/14 visual embedding model and official source (Apache-2.0), Meta Platforms, Inc. Upstream https://github.com/facebookresearch/dinov2 at `7764ea0f912e53c92e82eb78a2a1631e92725fc8`. Reproducible ONNX export and pinned checkpoint in `tools/dinov2-export`; model provenance in `resources/models/identity/dinov2_vits14.json`.
