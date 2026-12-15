# Production service runner

`./tools/production/run.sh` bundles the real application bootstrap and runs it under Electron's Node runtime, so SQLite and media native dependencies use the same ABI as the app. Only Electron window event delivery is replaced with a no-window shim. The existing generation queue, sheet/judge services, media ingestion, and shared budget remain authoritative.

All mutable data stays in `projects/production-20260903/work/`; the CLI indexes the verified working copies in `work/.fal-movie-maker/app.sqlite`. Originals and `backups/` are never opened by this runner. Planning can migrate working-copy databases to the current schema. Full dated results append to `projects/production-20260903/run-events.jsonl`; console budget output reports reservation counts. Generated bundle and logs are ignored by Git.

```sh
./tools/production/run.sh inventory
./tools/production/run.sh inventory --project PROJECT_ID
./tools/production/run.sh catalog
./tools/production/run.sh video-plan --project PROJECT_ID
./tools/production/run.sh voice-plan --project PROJECT_ID
./tools/production/run.sh monologues --project PROJECT_ID --limit 1
./tools/production/run.sh narrate --project PROJECT_ID --limit 1
./tools/production/run.sh prepare-film --project PROJECT_ID
./tools/production/run.sh build-one-sheet --project PROJECT_ID --entity ENTITY_ID
./tools/production/run.sh sheets --project PROJECT_ID --limit 1
./tools/production/run.sh review-sheet --project PROJECT_ID --entity ENTITY_ID --revision REVISION_ID --verdict approve
./tools/production/run.sh images --project PROJECT_ID --family FAMILY_ID --limit 1
./tools/production/run.sh budget
```

`review-sheet --execute --verdict approve` records an explicit human approval through the existing service, without a provider call. `--verdict judge` runs the paid judge and requires the active budget. Both require an exact entity and revision.

After visual review, `review-images --project PROJECT_ID --review-manifest FILE --execute`
confirms the exact still revisions through the existing Storyboard service. The JSON
is `{ "projectId": "UUID", "items": [{ "clipId": "UUID", "revisionId": "UUID" }] }`.
All pairs and local image files are checked before confirmation; a changed revision
rejects the batch. Without `--execute` it validates and reports only. This command
does not judge images or call a provider.

`repair-images --project PROJECT_ID --family FAMILY_ID --review-manifest FILE` validates and reports a reviewed repair plan; add `--execute` to record intent, update prompts/references, and submit through the normal budgeted queue. Its strict JSON is `{ "projectId": "UUID", "items": [{ "clipId": "UUID", "revisionId": "UUID", "imagePrompt": "Reviewed replacement prompt", "addReferenceEntityIds": ["UUID"] }] }`. The optional reference list must be nonempty and contain unique project entity IDs. Each added entity requires a usable default image view and revision inside the working copy. Before any mutation, the helper checks every item and verifies that the selected endpoint can accept the complete reference array. Original tags and mentions remain; matching real entity tags and view mentions are added without duplicating existing bindings. Durable operations retain original prompts/tags, requested IDs, pinned revision/file hashes, and endpoint reference evidence. Existing takes remain available and generated repairs require separate visual review/confirmation. Stale revisions, active or uncertain jobs, and repeated repairs of the same reviewed revision are rejected.

`sheets --execute --limit N` builds eligible missing sheets sequentially (default one), using the service-approved portraits. It rechecks eligibility before each build, preserves any existing active sheet, reconciles billing after each result, and stops for review on an unjudged or failed judgement while retaining the generated asset. A judged pass awaiting human review does not stop the next candidate; the batch never approves sheets automatically. Optional `--entities ID,ID` narrows candidates.

The sheet/image/resume commands only show a plan unless `--execute` is supplied. Sheet selection uses the service's approved portrait by default; `--portrait REVISION_ID` is an explicit override still checked by the service. Images select missing images only, skipping active and ambiguous-submission jobs. Use `--clips ID,ID --limit N` for a bounded selection. Video planning writes `<projectId>-video-plan.json` with the app's actual requests and local reference/cost analysis; it never submits.

`voice-plan` prepares existing/missing monologue and narration requests with a deliberately denied adapter: it cannot upload or submit. Optional `--monologue-family`, `--monologue-fallback`, `--narration-family`, and `--narrator` select explicit planning choices. Its output is `<projectId>-voice-plan.json`.

`prepare-film --execute` is unpaid: it uses the actual assembly driver and document coordinator, preserves existing placed monologues, and places pending existing audio in descending timeline order. It prepares a validated Film document; it does not export video pixels.

Production requires an explicitly enabled reviewed budget configuration and `FAL_KEY` in the process environment. The runner never prints or persists that credential, and does not load it for planning. The shared reservation service rejects unknown endpoint/pricing rules before any submit, retains ambiguous/cancelled holds, and scopes spend to the configured project IDs.

```sh
./tools/production/run.sh configure-budget --config projects/production-20260903/budget-config.json
# Only after the operator has authorized this production action and supplied FAL_KEY:
./tools/production/run.sh build-one-sheet --project PROJECT_ID --entity ENTITY_ID --execute
./tools/production/run.sh images --project PROJECT_ID --family FAMILY_ID --clips CLIP_ID --limit 1 --execute
./tools/production/run.sh videos --project PROJECT_ID --plan PLAN_JSON --approved-hash SHA256 --limit 1
./tools/production/run.sh resume --project PROJECT_ID
./tools/production/run.sh resume --project PROJECT_ID --execute
./tools/production/run.sh reconcile-budget
```

`monologues --execute` uses the approved Chatterbox HD choice and assigned character samples, preserving existing recordings. `narrate --execute` uses the approved Eleven v3/Rachel choice. Both default to one item, require an active budget, and support `--clips` or `--acts` subsets respectively. Dry planning does not persist preferences or call providers.

`videos --execute` requires a frozen `video-plan` file and its reviewed SHA-256. Before admission, it rebuilds the app requests and verifies their payloads, reference file bytes, and conservative cost bounds against the approved plan. Changed/new inputs reject the run; completed/inflight slots are skipped. Use `--slots SLOT_ID,SLOT_ID --limit N` for a bounded selection (default one). Regenerate and review the plan after image generation changes references.

`videos-and-sheets` uses the same video approval checks and overlaps that queue with sequential sheet builds in one application session. For example: `./tools/production/run.sh videos-and-sheets --project PROJECT_ID --plan PLAN_JSON --approved-hash SHA256 --limit 10 --sheet-limit 2 --execute`. Both limits default to one; `--sheet-limit 0` disables sheets. Optional `--repair-entities ENTITY_ID,ENTITY_ID` explicitly selects existing sheets for repair. The runner validates sheet eligibility before admitting videos, preserves the exact approved video inputs, waits for both lanes after failures, and never approves generated sheets automatically. Omit `--execute` to inspect the bounded plan.

`media` and `videos-and-sheets` optionally accept `--continue-after-sheet-quality-review`. For missing sheets only, an exact returned `all-attempts-failed` result with a nonempty revision is retained **unapproved** and recorded as `sheetReviewPending`; the lane may continue to the next distinct prevalidated character. This never retries the same character or changes explicit sheet-repair behavior. Unjudged/unknown results, provider exceptions, portrait changes and uncertain charges still stop the lane. Default behavior stops on any nonpassing judgement. Completed rows remain in `sheetResults`, including when a later guard fails; `requiresSheetReview` identifies quality failures retained under this option. Human review is still required, and this option does not approve candidates or relax budget holds.

## Diagnosed sheet polish

Polish is a bounded repair of an existing production sheet, with at most two source candidates per campaign. The strict review manifest is `{ "projectId": "UUID", "items": [{ "entityId": "UUID", "sourceCandidateRevisionId": "UUID", "approvedPortraitRevisionId": "UUID", "critique": "Specific visually diagnosed correction", "seed": 2026090401 }] }`. Items must name distinct characters and their exact current sheets and formally approved portraits; the critique is limited to 1,200 characters. The dry plan freezes the original seven golden prompt slots, reference file hashes, seed, and reviewed pricing rule. Its base positive prompt remains within 280 words; the explicitly requested critique is a separate addendum.

```sh
./tools/production/run.sh sheet-polish-plan --project PROJECT_ID --review-manifest REVIEW_JSON --output PLAN_JSON
shasum -a 256 PLAN_JSON
./tools/production/run.sh polish-sheets --project PROJECT_ID --plan PLAN_JSON --approved-hash SHA256
# After reviewing the frozen plan and authorizing this bounded purchase:
./tools/production/run.sh polish-sheets --project PROJECT_ID --plan PLAN_JSON --approved-hash SHA256 --execute
./tools/production/run.sh recover-sheet-polish --project PROJECT_ID --operation OPERATION_ID --execute
```

The request is one Nano Banana Pro edit image at 4K, 16:9, PNG. Ordered `image_urls[]` uploads provide the candidate first and the approved portrait second; the portrait is the visual authority. Queue admission and operation/job association are persisted together. The generated image stays in the media library as an **unapproved free result** and leaves the active sheet unchanged. Repeating the same source purchase is blocked even after failure. Recovery only finishes the saved job and verifies any established result revision, asset, job, SHA-256, and checksum; it cannot replace changed completion evidence or admit a new job.

```sh
# Optional explicit paid judge; this does not adopt or approve the candidate:
./tools/production/run.sh judge-sheet-polish --project PROJECT_ID --operation OPERATION_ID --revision FREE_RESULT_REVISION_ID --execute
# After visually reviewing that exact free result, inspect then approve adoption:
./tools/production/run.sh adopt-sheet-polish --project PROJECT_ID --operation OPERATION_ID --revision FREE_RESULT_REVISION_ID
./tools/production/run.sh adopt-sheet-polish --project PROJECT_ID --operation OPERATION_ID --revision FREE_RESULT_REVISION_ID --execute
```

Adoption is unpaid and records explicit human approval. It copies into the existing sheet lineage without activating, saves the mapping, checks the copied bytes, and rechecks the current sheet and approved portrait before activation. The prior sheet remains available. A saved lineage baseline and checksum recover an interrupted copy without duplicating revisions or approvals. Use the returned adopted revision ID for later sheet review; it differs from the free result revision ID.

The one supported submission correction is the conclusively failed legacy payload error `image_urls: At least one image URL is required.` Numeric bracket paths previously became literal keys and left the image array empty. A correction manifest is `{ "projectId": "UUID", "items": [{ "operationId": "UUID", "jobId": "UUID", "acceptedRequestId": "UUID" }] }`. Verify each job-to-request mapping against the original acceptance logs: legacy terminal failures cleared the queue request ID, while the billing ledger retained it.

```sh
./tools/production/run.sh sheet-polish-correction-plan --project PROJECT_ID --review-manifest CORRECTION_JSON --output CORRECTED_PLAN_JSON
shasum -a 256 CORRECTED_PLAN_JSON
./tools/production/run.sh correct-sheet-polish --project PROJECT_ID --plan CORRECTED_PLAN_JSON --approved-hash SHA256
# Only after explicit review/authorization of the corrected submission:
./tools/production/run.sh correct-sheet-polish --project PROJECT_ID --plan CORRECTED_PLAN_JSON --approved-hash SHA256 --execute
```

Correction requires the exact original failed operation/job/error, no output, the saved malformed provider payload, the accepted ID in the project/endpoint budget ledger, unchanged reference bytes/current sheet/portrait, and unchanged reviewed pricing. Only the upload paths change. One new linked correction operation is permitted per original; correction chains and repeated admissions are refused. Original jobs, accepted IDs, errors, and billing holds remain intact. The corrected operation uses the same recovery, optional judging, and explicit adoption commands above. Network failures, ambiguous submissions, other provider rejections, and existing outputs are ineligible.

## Local media QA

`qa-media.py` reads a consistent SQLite snapshot without bootstrapping the app or calling providers. Use the project-local Python environment with Pillow installed and `ffmpeg`/`ffprobe` on `PATH`:

```sh
.venv/bin/python tools/production/qa-media.py images --project-dir WORK_PROJECT_DIR --out QA_IMAGES_DIR
.venv/bin/python tools/production/qa-media.py videos --project-dir WORK_PROJECT_DIR --out QA_VIDEOS_DIR
```

Images produce a decoded inventory, contact pages, and an **unapproved** `image-review-candidates.json`; select visually accepted pairs before using `review-images`. Videos receive a full FFmpeg decode, stream/duration/audio-level checks, and four sampled frames. Optional `--dense` samples roughly once per second; `--from-ordinal N --limit N` bounds inspection. Repeatable `--cache PREVIOUS_VIDEO_QA_JSON` reuses successful checks for the same immutable revision and file size. Reports and snapshots retain capture times and queue states.

The default read-only online backup supports an active project. Only use `--closed` after confirming there is no writer; immutable access is permitted only without a WAL. These checks do not listen to speech, judge every frame, approve media, validate native compositor playback, or export the Film. Native WebGPU preview/export remains the application rendering authority.

`reconcile-budget` performs authenticated billing reads only. It keeps holds when billing is absent or pagination is incomplete. `resume --execute` uses the existing queue recovery logic; it preserves accepted request IDs and never automatically resubmits an ambiguous failed job. Review unknown submissions against provider history before retrying them.

On completion or SIGINT/SIGTERM, the runner drains project work, sheet work, queue workers, and completion-spawned work before closing SQLite. A second signal does not force-close it. Durable queue rows, accepted request IDs, budget reservations, and run events remain available after interruption.

Verification: inventory, both project video plans, and a sheet dry run were exercised with no provider calls; `npx tsc -p tools/production/tsconfig.json` and `npx eslint tools/production/*.ts` validate this runner. The initial macOS `task_name_for_pid` signing diagnostic can appear under Electron's Node mode without preventing the harness from running.

Reviewed narration corrections use `repair-narrations --project ID --review-manifest PATH --approved-hash SHA256 [--execute]`. Omit `--execute` for a preflight that prepares the actual Rachel/ElevenLabs v3 request without submission. The manifest is strict JSON: `{ "projectId": "UUID", "items": [{ "actId": "UUID", "priorJobId": "UUID", "priorRevisionId": "UUID", "originalTextSha256": "SHA256 of exact saved original narration text", "correctedText": "Reviewed replacement narration" }] }`, with one or two unique acts. The approved hash covers the exact manifest bytes. Preflight requires current Rachel preferences, enabled campaign budget, unchanged successful latest narration/job/audio, and an unplaced prior recording. Each act may receive only one repair per campaign, including failed/uncertain attempts. A durable operation preserves the original session, transcript, text, job and revision before updating the session and queueing corrected speech. Existing audio remains intact. There is no writer-model call or automatic retry.
