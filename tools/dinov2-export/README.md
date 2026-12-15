# DINOv2 export

Run `./tools/dinov2-export/run.sh` from the repository. Requires Python 3.11;
dependencies use the project-local `.venv`. No paid API is used.

The exporter downloads the official Meta DINOv2 repository at commit
`7764ea0f912e53c92e82eb78a2a1631e92725fc8` and the official **LVD-142M ViT-S/14**
checkpoint. SHA-256 checks in `export.py` pin both downloads. It exports a static
224×224, CPU-compatible ONNX graph (opset 17) returning the L2-normalized 384-value
class token. No registers, Cell, or XRay variant is used.

Outputs:

- `resources/models/identity/dinov2_vits14.onnx` — bundled with existing identity models.
- `resources/models/identity/dinov2_vits14.json` — code, weights, graph hashes and transforms.
- `tests/fixtures/identity/dinov2-export-reference.json` — PyTorch arithmetic reference.
- `resources/licenses/dinov2/LICENSE` — upstream Apache 2.0 license.

`tests/integration/visual-identity.test.ts` runs the actual ONNX graph through
`onnxruntime-node`, compares its output to PyTorch, and checks persisted image/ROI
cache behavior. Run it with `npm run test:integration -- tests/integration/visual-identity.test.ts --maxWorkers=1`.

The image path uses an explicitly selected ROI, bicubic resize to a 256-pixel
short edge, center crop to 224, RGB float conversion, and official ImageNet mean
and standard deviation. The resize is FFmpeg bicubic, so pixels need not match
TorchVision/PIL bit-for-bit. The resulting preprocessing contract is fixed and
documented; this feature applies no uncalibrated identity threshold.

Comparisons are visual similarity evidence. SFace remains a separate face model.
Stylized imagery is explicitly marked a weak signal. Multiple subjects or sheet
panels require the user to select one region; nothing silently chooses a face.

Primary sources: [official model card](https://github.com/facebookresearch/dinov2/blob/7764ea0f912e53c92e82eb78a2a1631e92725fc8/MODEL_CARD.md),
[official transforms](https://github.com/facebookresearch/dinov2/blob/7764ea0f912e53c92e82eb78a2a1631e92725fc8/dinov2/data/transforms.py),
[official backbone loader](https://github.com/facebookresearch/dinov2/blob/7764ea0f912e53c92e82eb78a2a1631e92725fc8/dinov2/hub/backbones.py).
