#!/usr/bin/env python3
"""Local, read-only project QA. Never bootstraps the app or calls a provider.

Active project: online backup from a mode=ro connection to a temporary local DB.
Closed project: --closed permits immutable=1 only when no WAL is present.
Outputs are review candidates, never approvals. Pillow and ffmpeg/ffprobe required.
"""
import argparse
import datetime
import json
import sqlite3
import subprocess
import tempfile
import time
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


def dump(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n")


def source_file(root, relative):
    if not relative:
        return None
    file = (root / relative).resolve()
    if not file.is_relative_to(root):
        raise ValueError(f"Media path outside project: {relative}")
    return file if file.is_file() else None


def snapshot_rows(root, closed):
    source = root / "project.sqlite"
    wal = root / "project.sqlite-wal"
    # Never infer writer shutdown merely from WAL absence; --closed is explicit.
    immutable = closed and not wal.exists()
    connection = sqlite3.connect(source.as_uri() + ("?mode=ro&immutable=1" if immutable else "?mode=ro"), uri=True)
    try:
        connection.execute("PRAGMA query_only=ON")
        with tempfile.TemporaryDirectory(prefix="fal-qa-snapshot-") as temp:
            target = sqlite3.connect(str(Path(temp) / "snapshot.sqlite"))
            try:
                started = time.monotonic()

                def progress(_status, _remaining, _total):
                    if time.monotonic() - started > 30:
                        raise TimeoutError("Online QA snapshot exceeded 30 seconds; retry at a quieter boundary")

                connection.backup(target, pages=256, progress=progress, sleep=0.05)
                target.row_factory = sqlite3.Row
                check = target.execute("PRAGMA integrity_check").fetchone()[0]
                if check != "ok":
                    raise ValueError(f"Snapshot integrity failed: {check}")
                rows = [dict(row) for row in target.execute("""
                    SELECT d.project_id AS projectId,a.title AS actTitle,sc.title AS sceneTitle,
                      c.id AS clipId,c.title,c.applied_slot_id AS slotId,c.image_job_id AS imageJobId,
                      c.image_asset_revision_id AS generatedImageRevisionId,
                      c.confirmed_image_revision_id AS confirmedImageRevisionId,
                      ir.id AS imageRevisionId,ir.relative_path AS imagePath,ir.mime_type AS imageMime,
                      vr.id AS videoRevisionId,vr.relative_path AS videoPath,vr.mime_type AS videoMime,
                      t.generation_job_id AS videoJobId,j.state AS videoJobState,j.provider_input AS providerInput,
                      c.duration_seconds AS plannedDuration,c.dialogue,c.image_prompt AS imagePrompt,
                      c.entity_tags AS entityTags
                    FROM storyboard_clips c JOIN storyboard_scenes sc ON sc.id=c.scene_id
                    JOIN storyboard_acts a ON a.id=sc.act_id JOIN storyboard_drafts d ON d.id=a.draft_id
                    LEFT JOIN clip_slots s ON s.id=c.applied_slot_id
                    LEFT JOIN asset_revisions ir ON ir.id=COALESCE(c.image_asset_revision_id,c.confirmed_image_revision_id)
                    LEFT JOIN clip_takes t ON t.id=s.active_video_take_id
                    LEFT JOIN asset_revisions vr ON vr.id=COALESCE(t.asset_revision_id,s.active_asset_revision_id)
                    LEFT JOIN generation_jobs j ON j.id=t.generation_job_id
                    WHERE d.status='applied' ORDER BY a.order_key,sc.order_key,c.order_key,c.id
                """)]
                states = [dict(row) for row in target.execute("SELECT media_kind,state,COUNT(*) AS count FROM generation_jobs GROUP BY media_kind,state")]
            finally:
                target.close()
    finally:
        connection.close()
    if immutable and wal.exists():
        raise RuntimeError("A writer started during the closed-project snapshot; discard and retry without --closed")
    for ordinal, row in enumerate(rows, 1):
        row["ordinal"] = ordinal
        row["entityTags"] = json.loads(row["entityTags"])
        row["requestedDuration"] = json.loads(row.pop("providerInput") or "{}").get("duration")
    return rows, {"capturedUtc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                  "method": "closed-immutable-backup" if immutable else "online-read-only-backup",
                  "integrity": "ok", "queueStates": states}


def caption(draw, xy, text, width=58):
    # Pillow's bundled DejaVu font keeps Unicode titles legible.
    try:
        font = ImageFont.truetype("DejaVuSans.ttf", 12)
    except OSError:
        font = ImageFont.load_default()
    x, y = xy
    for line in str(text).splitlines():
        for start in range(0, max(1, len(line)), width):
            draw.text((x, y), line[start:start + width], fill="white", font=font)
            y += 15


def contact_pages(entries, output, prefix, columns=4, per_page=16):
    paths = []
    for start in range(0, len(entries), per_page):
        group = entries[start:start + per_page]
        canvas = Image.new("RGB", (columns * 360, ((len(group) + columns - 1) // columns) * 300), "#15151b")
        draw = ImageDraw.Draw(canvas)
        for index, entry in enumerate(group):
            x, y = (index % columns) * 360, (index // columns) * 300
            with Image.open(entry["file"]) as original:
                image = original.convert("RGB")
                image.thumbnail((352, 205))
                canvas.paste(image, (x + (360 - image.width) // 2, y))
            caption(draw, (x + 5, y + 208), entry["caption"])
        path = output / f"{prefix}-{start // per_page + 1:02d}.jpg"
        canvas.save(path, quality=92)
        paths.append(str(path))
    return paths


def inspect_images(rows, root, output):
    available, missing, entries, candidates = [], [], [], []
    for row in rows:
        file = source_file(root, row["imagePath"])
        if not file or not (row["imageMime"] or "").startswith("image/"):
            missing.append({"ordinal": row["ordinal"], "clipId": row["clipId"], "title": row["title"]})
            continue
        record = {**row, "fileBytes": file.stat().st_size}
        try:
            with Image.open(file) as image:
                image.verify()
            with Image.open(file) as image:
                record["width"], record["height"] = image.size
            record["decodeError"] = None
            entries.append({"file": file, "caption": f'{row["ordinal"]:03d} {row["title"]}\n{row["actTitle"]} / {row["sceneTitle"]}\nclip {row["clipId"]}\nrev {row["imageRevisionId"]}'})
            if row["imageRevisionId"] == row["generatedImageRevisionId"]:
                candidates.append({"clipId": row["clipId"], "revisionId": row["imageRevisionId"]})
        except Exception as error:
            record["decodeError"] = str(error)
        available.append(record)
    pages = contact_pages(entries, output, "stills")
    result = {"projectId": rows[0]["projectId"] if rows else None, "images": available, "missing": missing, "contactPages": pages}
    dump(output / "image-inventory.json", result)
    # Operator must review candidates and copy only accepted rows to the manifest
    # passed to review-images. This file has no authority to approve anything.
    dump(output / "image-review-candidates.json", {"projectId": result["projectId"], "items": candidates})
    return {"available": len(available), "missing": len(missing), "decodeErrors": sum(bool(r["decodeError"]) for r in available), "pages": pages}


def command(args, timeout=90):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout)


def inspect_videos(rows, root, output, cache_paths, dense):
    cached = {}
    for path in cache_paths:
        data = json.loads(path.read_text())
        for row in data.get("results", data.get("videos", [])) + data.get("reusedResults", []):
            cached[row.get("revisionId", row.get("videoRevisionId"))] = row
    results, missing, reused, reused_records = [], [], [], []
    for row in rows:
        file = source_file(root, row["videoPath"])
        if not file or not (row["videoMime"] or "").startswith("video/"):
            missing.append({"ordinal": row["ordinal"], "clipId": row["clipId"], "title": row["title"]})
            continue
        revision = row["videoRevisionId"]
        prior = cached.get(revision)
        # Revision files are immutable; size mismatch invalidates cached checks.
        if prior and prior.get("fileBytes") == file.stat().st_size and prior.get("decodeExit") == 0:
            reused.append({"ordinal": row["ordinal"], "revisionId": revision, "title": row["title"]})
            reused_records.append(prior)
            continue
        result = {**row, "revisionId": revision, "fileBytes": file.stat().st_size, "issues": []}
        try:
            probe = command(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(file)], 30)
            if probe.returncode:
                raise ValueError(probe.stderr)
            result["probe"] = json.loads(probe.stdout)
            duration = float(result["probe"]["format"]["duration"])
            result["duration"] = duration
            streams = result["probe"]["streams"]
            if not any(s["codec_type"] == "video" for s in streams):
                result["issues"].append("Missing video stream")
            if not any(s["codec_type"] == "audio" for s in streams):
                result["issues"].append("No audio stream")
            decoded = command(["ffmpeg", "-v", "error", "-threads", "1", "-i", str(file), "-f", "null", "-"])
            result["decodeExit"], result["decodeErrors"] = decoded.returncode, decoded.stderr.strip()
            if decoded.returncode or decoded.stderr.strip():
                result["issues"].append("Full decode reported errors")
            level = command(["ffmpeg", "-v", "info", "-threads", "1", "-i", str(file), "-vn", "-af", "volumedetect", "-f", "null", "-"])
            result["audioLevels"] = [line.split("]")[-1].strip() for line in level.stderr.splitlines() if "mean_volume:" in line or "max_volume:" in line]
            times = ([0.1] + list(range(1, int(duration))) + [max(.1, duration - .1)]) if dense else [.1, duration / 3, duration * 2 / 3, max(.1, duration - .1)]
            entries = []
            for index, instant in enumerate(times):
                frame = output / f'{row["ordinal"]:03d}-{revision}-frame-{index + 1:02d}.jpg'
                extracted = command(["ffmpeg", "-v", "error", "-threads", "1", "-ss", str(instant), "-i", str(file), "-frames:v", "1", "-vf", "scale=360:-2", "-y", str(frame)], 30)
                if extracted.returncode or not frame.exists():
                    result["issues"].append("Frame extraction failed")
                    continue
                entries.append({"file": frame, "caption": f'{row["ordinal"]:03d} {row["title"]}\n{instant:.2f}s / {duration:.3f}s\nrev {revision}'})
            result["contactPages"] = contact_pages(entries, output, f'{row["ordinal"]:03d}-{revision}-contact')
        except Exception as error:
            result["issues"].append(str(error))
        results.append(result)
        print(json.dumps({"ordinal": row["ordinal"], "title": row["title"], "issues": result["issues"]}), flush=True)
        dump(output / "video-qa.json", {"results": results, "reused": reused, "reusedResults": reused_records, "missing": missing})
    dump(output / "video-qa.json", {"results": results, "reused": reused, "reusedResults": reused_records, "missing": missing})
    return {"newChecks": len(results), "reusedChecks": len(reused), "missing": len(missing)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("kind", choices=["images", "videos"])
    parser.add_argument("--project-dir", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--closed", action="store_true", help="Operator asserts no writer is active; immutable permitted only without WAL")
    parser.add_argument("--from-ordinal", type=int, default=1)
    parser.add_argument("--limit", type=int)
    parser.add_argument("--cache", type=Path, action="append", default=[], help="Previous video-qa.json or earlier sample metadata.json; repeatable")
    parser.add_argument("--dense", action="store_true", help="One frame per second instead of four samples")
    args = parser.parse_args()
    if args.from_ordinal < 1 or (args.limit is not None and args.limit < 1):
        parser.error("Ordinal and limit must be positive")
    root, output = args.project_dir.resolve(), args.out.resolve()
    output.mkdir(parents=True, exist_ok=True)
    rows, evidence = snapshot_rows(root, args.closed)
    selected = [row for row in rows if row["ordinal"] >= args.from_ordinal]
    if args.limit is not None:
        selected = selected[:args.limit]
    dump(output / "storyboard-inventory.json", {"snapshot": evidence, "totalAppliedClips": len(rows), "selected": selected})
    summary = inspect_images(selected, root, output) if args.kind == "images" else inspect_videos(selected, root, output, args.cache, args.dense)
    dump(output / "summary.json", {"snapshot": evidence, "kind": args.kind, "totalAppliedClips": len(rows), "selectedClips": len(selected), **summary})
    print(json.dumps({"output": str(output), **summary}, indent=2))


if __name__ == "__main__":
    main()
