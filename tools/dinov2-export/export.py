"""Export only official DINOv2 LVD-142M ViT-S/14, without registers.

No user imagery, remote inference, or credentials. The ONNX runtime uses the
normalized class token for advisory visual similarity, not a face-ID decision.
"""
import hashlib
import json
import os
from pathlib import Path
import sys
import tarfile
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
CACHE = Path(__file__).resolve().parent / ".cache"
COMMIT = "7764ea0f912e53c92e82eb78a2a1631e92725fc8"
CODE_URL = f"https://github.com/facebookresearch/dinov2/archive/{COMMIT}.tar.gz"
WEIGHTS_URL = "https://dl.fbaipublicfiles.com/dinov2/dinov2_vits14/dinov2_vits14_pretrain.pth"
CODE_SHA256 = "c27dcdaf50e9fb5bbdf2bb529da357716372e19c6afab17d5350f3f0094aed4b"
WEIGHTS_SHA256 = "b938bf1bc15cd2ec0feacfe3a1bb553fe8ea9ca46a7e1d8d00217f29aef60cd9"
OUTPUT = ROOT / "resources/models/identity/dinov2_vits14.onnx"


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def download(url, destination):
    if destination.exists():
        return
    temporary = destination.with_suffix(destination.suffix + ".partial")
    urllib.request.urlretrieve(url, temporary)
    temporary.replace(destination)


def main():
    CACHE.mkdir(parents=True, exist_ok=True)
    archive = CACHE / f"dinov2-{COMMIT}.tar.gz"
    weights = CACHE / "dinov2_vits14_pretrain.pth"
    download(CODE_URL, archive)
    download(WEIGHTS_URL, weights)
    if sha256(archive) != CODE_SHA256 or sha256(weights) != WEIGHTS_SHA256:
        raise RuntimeError("Pinned official code or checkpoint checksum mismatch")
    source_dir = CACHE / f"dinov2-{COMMIT}"
    if not source_dir.exists():
        with tarfile.open(archive) as bundle:
            for member in bundle.getmembers():
                if not (CACHE / member.name).resolve().is_relative_to(CACHE.resolve()):
                    raise RuntimeError("Unsafe source archive member")
            bundle.extractall(CACHE)
    os.environ["XFORMERS_DISABLED"] = "1"
    os.environ["TORCH_HOME"] = str(CACHE / "torch")
    sys.path.insert(0, str(source_dir))
    import torch
    import onnx
    from dinov2.hub.backbones import dinov2_vits14

    torch.manual_seed(0)
    torch.set_num_threads(1)
    model = dinov2_vits14(pretrained=False).eval()
    model.load_state_dict(torch.load(weights, map_location="cpu"), strict=True)

    class NormalizedClassToken(torch.nn.Module):
        def __init__(self, backbone):
            super().__init__()
            self.backbone = backbone

        def forward(self, image):
            return torch.nn.functional.normalize(self.backbone(image), dim=-1)

    exported = NormalizedClassToken(model).eval()
    # Deterministic nonuniform vector verifies exported arithmetic in Node ORT.
    example = torch.linspace(-2, 2, 3 * 224 * 224).reshape(1, 3, 224, 224)
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    with torch.inference_mode():
        expected = exported(example).numpy().reshape(-1).tolist()
        torch.onnx.export(exported, example, OUTPUT, input_names=["image"],
                          output_names=["embedding"], opset_version=17,
                          do_constant_folding=True)
    onnx.checker.check_model(onnx.load(OUTPUT))
    manifest = {
        "model": "DINOv2 ViT-S/14", "variant": "LVD-142M, no registers",
        "upstreamRepository": "https://github.com/facebookresearch/dinov2",
        "upstreamCommit": COMMIT, "codeArchiveUrl": CODE_URL,
        "codeArchiveSha256": sha256(archive), "checkpointUrl": WEIGHTS_URL,
        "checkpointSha256": sha256(weights), "modelSha256": sha256(OUTPUT),
        "license": "Apache-2.0", "opset": 17,
        "exportVersions": {"torch": torch.__version__, "onnx": onnx.__version__},
        "input": {"name": "image", "shape": [1, 3, 224, 224], "order": "RGB NCHW",
                  "mean": [0.485, 0.456, 0.406], "std": [0.229, 0.224, 0.225],
                  "resize": "ROI crop, shortest side 256 bicubic, center crop 224"},
        "output": {"name": "embedding", "shape": [1, 384], "normalization": "L2 class token"},
    }
    OUTPUT.with_suffix(".json").write_text(json.dumps(manifest, indent=2) + "\n")
    (ROOT / "tests/fixtures/identity/dinov2-export-reference.json").write_text(
        json.dumps({"input": "linspace(-2,2,3*224*224), NCHW", "expected": expected}, indent=2) + "\n")
    license_dir = ROOT / "resources/licenses/dinov2"
    license_dir.mkdir(parents=True, exist_ok=True)
    (license_dir / "LICENSE").write_bytes((source_dir / "LICENSE").read_bytes())
    print(json.dumps({"path": str(OUTPUT), "bytes": OUTPUT.stat().st_size,
                      "modelSha256": manifest["modelSha256"]}, indent=2))


if __name__ == "__main__":
    main()
