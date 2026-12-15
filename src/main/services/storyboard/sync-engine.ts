import { randomUUID } from 'node:crypto'
import type { Database } from '../../db/driver'
import type { ProjectCommand, ProjectSnapshot } from '@shared/domain/hierarchy'
import { AppError } from '@shared/ipc/envelope'
import { initialKeys, keyBetween, keysBetween } from '@shared/util/order-key'
import { planOrderKeyMoves } from '@shared/util/reorder'
import type { MentionDocument } from '@shared/domain/mention-document'
import {
  appliedSlotPromptDocument,
  storyboardCommandSchema,
  storyboardEntityTagSchema,
  type StoryboardClip,
  type StoryboardCommand,
  type StoryboardDraft,
  type StoryboardEntityTag
} from '@shared/domain/storyboard'
import {
  carryOverKey,
  textDocument,
  type ClipSyncState,
  type DraftRow,
  type StoryboardServiceOptions,
  type StoryboardDrafts
} from './drafts'

const NEW_CLIP_TITLE = 'New clip'

/** The slot prompt document an applied clip implies: the clip's video
 *  document (user @mentions intact) plus mentions for tag chips not already
 *  mentioned — the exact shape apply materializes.
 *  Future hook: for speech-capable video families (e.g. Veo, whose guide says
 *  quoted lines render as lip-synced dialogue), append the clip's dialogue as
 *  quoted lines here at apply time. In v1 dialogue never enters the prompt. */
export function slotPromptDocument(clip: {
  videoPromptDocument: MentionDocument
  entityTags: StoryboardEntityTag[]
}): MentionDocument {
  // Lives in src/shared so the renderer can verify a slot matches its clip
  // before generating from it. One definition, or the check is a coin flip.
  return appliedSlotPromptDocument(clip)
}

/**
 * Draft clips of a scene in the order they will be in AFTER `change` is
 * written — planned in memory because the project mirror has to be computed
 * before the batch that performs both writes.
 */
export function projectedSceneClips(
  db: Database,
  draftSceneId: string,
  change: { clipId: string; sceneId: string; orderKey: string } | null
): Array<{ id: string; orderKey: string; appliedSlotId: string | null }> {
  const rows = db
    .prepare(
      `SELECT id, order_key, applied_slot_id FROM storyboard_clips
         WHERE scene_id = ? ORDER BY order_key, id`
    )
    .all<{ id: string; order_key: string; applied_slot_id: string | null }>(draftSceneId)
  const projected = rows
    .filter((row) => !(change && row.id === change.clipId))
    .map((row) => ({
      id: row.id,
      orderKey: row.order_key,
      appliedSlotId: row.applied_slot_id
    }))
  if (change && change.sceneId === draftSceneId) {
    const existing = rows.find((row) => row.id === change.clipId)
    projected.push({
      id: change.clipId,
      orderKey: change.orderKey,
      appliedSlotId: existing?.applied_slot_id ?? null
    })
  }
  return projected.sort((a, b) =>
    a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : a.id < b.id ? -1 : 1
  )
}

/**
 * `slot.move`s that bring one live scene's slot order in line with the board.
 *
 * The keys come from the LIVE SLOTS, never from the draft: apply mints fresh
 * keys for the slots, so draft and slot keys are independent sequences that
 * merely happen to sort alike. Copying a draft key across mirrors a number that
 * means nothing, and the divergence is silent — no error, and the assembled
 * timeline keeps the old order.
 *
 * Returns [] when the scene already agrees, which is what makes this safe to
 * run on every structural command — and doubles as the repair path for scenes
 * whose order already drifted (Gen Space can reorder slots directly).
 */
export function planSlotOrderMirror(
  db: Database,
  input: {
    draftSceneId: string
    liveSceneId: string
    change: { clipId: string; sceneId: string; orderKey: string } | null
    /**
     * A slot arriving in this scene — either brand new (an insert) or adopted
     * from another scene (a cross-scene move). Always gets a key of its own,
     * because it has no comparable key in THIS scene's sequence; the caller
     * turns that key into a `slot.create` or a `slot.move` as appropriate.
     */
    incomingSlotId?: string
  }
): { moves: Array<{ slotId: string; orderKey: string }>; incomingSlotKey: string | null } {
  const liveSlots = db
    .prepare('SELECT id, order_key FROM clip_slots WHERE scene_id = ? ORDER BY order_key, id')
    .all<{ id: string; order_key: string }>(input.liveSceneId)
  const liveKeyById = new Map(liveSlots.map((slot) => [slot.id, slot.order_key]))

  const projected = projectedSceneClips(db, input.draftSceneId, input.change)
  const desired: Array<{ id: string; currentKey: string | null }> = []
  const claimed = new Set<string>()
  // Board order first, then any live slot with no board clip behind it (made
  // straight in Gen Space) — kept at the end rather than dropped, so a mirror
  // never silently removes a slot from the sequence.
  for (const clip of projected) {
    if (input.incomingSlotId && clip.id === input.change?.clipId) {
      desired.push({ id: input.incomingSlotId, currentKey: null })
      claimed.add(input.incomingSlotId)
      continue
    }
    const slotId = clip.appliedSlotId
    // Skip clips with no slot, and stamps left dangling by an undone apply.
    if (!slotId || !liveKeyById.has(slotId)) continue
    claimed.add(slotId)
    desired.push({ id: slotId, currentKey: liveKeyById.get(slotId) ?? null })
  }
  for (const slot of liveSlots) {
    if (!claimed.has(slot.id)) desired.push({ id: slot.id, currentKey: slot.order_key })
  }

  const planned = planOrderKeyMoves(desired)
  let incomingSlotKey: string | null = null
  const moves: Array<{ slotId: string; orderKey: string }> = []
  for (const move of planned) {
    if (input.incomingSlotId && move.id === input.incomingSlotId) {
      incomingSlotKey = move.orderKey
      continue
    }
    moves.push({ slotId: move.id, orderKey: move.orderKey })
  }
  return { moves, incomingSlotKey }
}

/** The commands that bring a live slot in line with a clip's new state —
 *  shared by the post-apply field mirror and the reconciling accept. */
export function slotSyncCommands(
  db: Database,
  slotId: string,
  before: ClipSyncState,
  after: ClipSyncState
): ProjectCommand[] {
  const commands: ProjectCommand[] = []
  if (after.title !== before.title) {
    commands.push({ type: 'slot.rename', slotId, name: after.title })
  }
  const beforeDoc = JSON.stringify(slotPromptDocument(before))
  const afterDoc = slotPromptDocument(after)
  if (JSON.stringify(afterDoc) !== beforeDoc) {
    commands.push({
      type: 'layer.setPromptDocument',
      ownerType: 'slot',
      ownerId: slotId,
      document: afterDoc
    })
  }
  if (after.durationSeconds !== before.durationSeconds) {
    const row = db
      .prepare('SELECT settings_override FROM clip_slots WHERE id = ?')
      .get<{ settings_override: string }>(slotId)
    let currentDefaults: Record<string, unknown>
    try {
      const parsed = JSON.parse(row?.settings_override ?? '{}') as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
      currentDefaults = parsed as Record<string, unknown>
    } catch {
      throw new AppError('INVALID_INPUT', `Clip slot ${slotId} has invalid default settings`)
    }
    commands.push({
      type: 'layer.setDefaults',
      ownerType: 'slot',
      ownerId: slotId,
      defaults: { ...currentDefaults, durationSeconds: after.durationSeconds }
    })
  }
  commands.push(
    ...imageBindingCommands(db, {
      slotId,
      oldRole: before.imageRole,
      newRole: after.imageRole,
      oldRevisionId: before.imageAssetRevisionId,
      newRevisionId: after.imageAssetRevisionId
    })
  )
  return commands
}

/**
 * Match a revision's clips to the predecessor's, for slot reuse on accept.
 * Pass 1 is the image carry-over key (title + imagePrompt, both unchanged);
 * pass 2 rescues prompt-only rewrites by matching a title that is unique
 * among the unmatched clips on BOTH sides. Anything else is treated as a new
 * clip — a wrong match would silently hand one clip's takes to another, so
 * ambiguity always loses to freshness.
 */
export function matchRevisionClips(
  revision: StoryboardDraft,
  predecessor: StoryboardDraft
): Map<string, StoryboardClip> {
  const clipsOf = (draft: StoryboardDraft) =>
    draft.acts.flatMap((a) => a.scenes).flatMap((s) => s.clips)
  const revisionClips = clipsOf(revision)
  const predecessorClips = clipsOf(predecessor)
  const matched = new Map<string, StoryboardClip>()
  const consumed = new Set<string>()

  const byKey = new Map<string, StoryboardClip[]>()
  for (const clip of predecessorClips) {
    const key = carryOverKey(clip.title, clip.imagePrompt)
    byKey.set(key, [...(byKey.get(key) ?? []), clip])
  }
  for (const clip of revisionClips) {
    const candidate = byKey
      .get(carryOverKey(clip.title, clip.imagePrompt))
      ?.find((p) => !consumed.has(p.id))
    if (candidate) {
      matched.set(clip.id, candidate)
      consumed.add(candidate.id)
    }
  }

  const titled = (clips: StoryboardClip[]) => {
    const groups = new Map<string, StoryboardClip[]>()
    for (const clip of clips) {
      const title = clip.title.trim()
      if (!title) continue
      groups.set(title, [...(groups.get(title) ?? []), clip])
    }
    return groups
  }
  const remainingP = titled(predecessorClips.filter((p) => !consumed.has(p.id)))
  const remainingR = titled(revisionClips.filter((r) => !matched.has(r.id)))
  for (const [title, rClips] of remainingR) {
    const pClips = remainingP.get(title)
    if (rClips.length === 1 && pClips?.length === 1) {
      matched.set(rClips[0]!.id, pClips[0]!)
      consumed.add(pClips[0]!.id)
    }
  }
  return matched
}

/**
 * Post-apply image swap: move the applied slot's storyboard-image binding to
 * the new revision/role (or remove it) so video generation uses what the
 * board shows. The singleton first-frame binding is replaced by role; a
 * 'general' binding only when it still points at the previous image —
 * references the user added themselves in Gen Space are never touched.
 */
export function imageBindingCommands(
  db: Database,
  input: {
    slotId: string
    oldRole: StoryboardClip['imageRole']
    newRole: StoryboardClip['imageRole']
    oldRevisionId: string | null
    newRevisionId: string | null
  }
): ProjectCommand[] {
  if (input.oldRevisionId === input.newRevisionId && input.oldRole === input.newRole) return []
  const oldRole = input.oldRole === 'first-frame' ? 'first-frame' : 'general'
  const newRole = input.newRole === 'first-frame' ? 'first-frame' : 'general'
  const existing =
    (input.oldRevisionId
      ? db
          .prepare(
            `SELECT id FROM reference_bindings
               WHERE owner_type = 'clip' AND owner_id = ? AND role = ? AND asset_revision_id = ?`
          )
          .get<{ id: string }>(input.slotId, oldRole, input.oldRevisionId)
      : undefined) ??
    (oldRole === 'first-frame'
      ? db
          .prepare(
            `SELECT id FROM reference_bindings
               WHERE owner_type = 'clip' AND owner_id = ? AND role = 'first-frame'`
          )
          .get<{ id: string }>(input.slotId)
      : undefined)
  // Adding a first-frame binding while one exists would violate the
  // singleton rule — clear any current first-frame when moving INTO it.
  const blockingFirstFrame =
    newRole === 'first-frame' && input.newRevisionId && !existing
      ? db
          .prepare(
            `SELECT id FROM reference_bindings
               WHERE owner_type = 'clip' AND owner_id = ? AND role = 'first-frame'`
          )
          .get<{ id: string }>(input.slotId)
      : undefined
  const commands: ProjectCommand[] = []
  if (existing) commands.push({ type: 'ref.remove', bindingId: existing.id })
  if (blockingFirstFrame) commands.push({ type: 'ref.remove', bindingId: blockingFirstFrame.id })
  if (input.newRevisionId) {
    commands.push({
      type: 'ref.add',
      bindingId: randomUUID(),
      ownerType: 'clip',
      ownerId: input.slotId,
      role: newRole,
      assetRevisionId: input.newRevisionId
    })
  }
  return commands
}

export class StoryboardSyncEngine {
  constructor(
    private readonly options: StoryboardServiceOptions,
    private readonly drafts: StoryboardDrafts
  ) {}

  storyboardCommand(projectId: string, input: StoryboardCommand): StoryboardDraft {
    const parsed = storyboardCommandSchema.safeParse(input)
    if (!parsed.success) {
      throw new AppError(
        'INVALID_INPUT',
        'Storyboard command failed validation',
        parsed.error.issues
      )
    }
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const command = parsed.data
    // ALL clip commands stay live after apply — the board and the project move
    // together (syncAppliedSlot for field edits, the structural mirror below
    // for order and removal). Deleting a clip deletes its slot, takes cascade;
    // the generated media assets stay in the library. Only scene/act updates
    // remain draft-row-only (they have no live mirror to keep in step).
    const draft = ['clip.update', 'clip.add', 'clip.move', 'clip.remove'].includes(command.type)
      ? this.drafts.requireClipPatchableDraft(db, projectId)
      : this.drafts.requireEditableDraft(db, projectId)
    const timestamp = new Date().toISOString()

    if (
      draft.status === 'applied' &&
      (command.type === 'clip.add' ||
        command.type === 'clip.move' ||
        command.type === 'clip.remove')
    ) {
      return this.applyStructuralCommand(projectId, draft, command, timestamp)
    }
    let syncBefore: ClipSyncState | null = null
    db.transaction(() => {
      switch (command.type) {
        case 'clip.update': {
          this.drafts.requireClipInDraft(db, draft.id, command.clipId)
          syncBefore = this.readClipSyncState(db, command.clipId)
          const patch = command.patch
          // Documents are canonical: setting one re-derives its plain text;
          // setting plain text directly resets the document to match.
          const videoText =
            patch.videoPromptDocument !== undefined
              ? this.drafts.docPlainText(patch.videoPromptDocument, projectId)
              : patch.videoPrompt
          const imageText =
            patch.imagePromptDocument !== undefined
              ? this.drafts.docPlainText(patch.imagePromptDocument, projectId)
              : patch.imagePrompt
          const videoDoc =
            patch.videoPromptDocument !== undefined
              ? JSON.stringify(patch.videoPromptDocument)
              : patch.videoPrompt !== undefined
                ? JSON.stringify(textDocument(patch.videoPrompt))
                : undefined
          const imageDoc =
            patch.imagePromptDocument !== undefined
              ? JSON.stringify(patch.imagePromptDocument)
              : patch.imagePrompt !== undefined
                ? JSON.stringify(textDocument(patch.imagePrompt))
                : undefined
          const assignments: string[] = []
          const values: unknown[] = []
          for (const [column, value] of [
            ['title', patch.title],
            ['video_prompt', videoText],
            ['image_prompt', imageText],
            ['video_prompt_document', videoDoc],
            ['image_prompt_document', imageDoc],
            ['image_role', patch.imageRole],
            ['dialogue', patch.dialogue],
            ['monologue', patch.monologue],
            ['duration_seconds', patch.durationSeconds],
            [
              'entity_tags',
              patch.entityTags === undefined ? undefined : JSON.stringify(patch.entityTags)
            ]
          ] as const) {
            if (value !== undefined) {
              assignments.push(`${column} = ?`)
              values.push(value)
            }
          }
          if (patch.imageAssetRevisionId !== undefined) {
            if (patch.imageAssetRevisionId !== null) {
              const revision = db
                .prepare(
                  `SELECT a.kind FROM asset_revisions r JOIN assets a ON a.id = r.asset_id
                   WHERE r.id = ? AND a.project_id = ?`
                )
                .get<{ kind: string }>(patch.imageAssetRevisionId, projectId)
              if (!revision) {
                throw new AppError('NOT_FOUND', 'Chosen media revision was not found')
              }
              if (revision.kind !== 'image') {
                throw new AppError('INVALID_INPUT', 'Storyboard images must be image assets')
              }
            }
            assignments.push(
              'image_asset_revision_id = ?',
              `image_status = '${patch.imageAssetRevisionId ? 'ready' : 'none'}'`,
              'image_error = NULL',
              'image_job_id = NULL'
            )
            values.push(patch.imageAssetRevisionId)
          }
          assignments.push('edited = 1', 'updated_at = ?')
          values.push(timestamp, command.clipId)
          db.prepare(`UPDATE storyboard_clips SET ${assignments.join(', ')} WHERE id = ?`).run(
            ...values
          )
          break
        }
        case 'clip.add': {
          this.drafts.requireSceneInDraft(db, draft.id, command.sceneId)
          const last = db
            .prepare(
              'SELECT order_key FROM storyboard_clips WHERE scene_id = ? ORDER BY order_key DESC, id DESC LIMIT 1'
            )
            .get<{ order_key: string }>(command.sceneId)
          db.prepare(
            `INSERT INTO storyboard_clips
               (id, scene_id, order_key, title, video_prompt, image_prompt, image_role,
                duration_seconds, entity_tags, edited, image_status, created_at, updated_at)
             VALUES (?, ?, ?, ?, '', '', 'reference', NULL, '[]', 1, 'none', ?, ?)`
          ).run(
            command.clipId,
            command.sceneId,
            command.orderKey ?? keyBetween(last?.order_key ?? null, null),
            NEW_CLIP_TITLE,
            timestamp,
            timestamp
          )
          break
        }
        case 'clip.remove':
          this.drafts.requireClipInDraft(db, draft.id, command.clipId)
          db.prepare('DELETE FROM storyboard_clips WHERE id = ?').run(command.clipId)
          break
        case 'clip.move':
          this.drafts.requireClipInDraft(db, draft.id, command.clipId)
          this.drafts.requireSceneInDraft(db, draft.id, command.sceneId)
          db.prepare(
            'UPDATE storyboard_clips SET scene_id = ?, order_key = ?, edited = 1, updated_at = ? WHERE id = ?'
          ).run(command.sceneId, command.orderKey, timestamp, command.clipId)
          break
        case 'scene.update': {
          this.drafts.requireSceneInDraft(db, draft.id, command.sceneId)
          const fields = Object.entries(command.patch)
          if (fields.length) {
            db.prepare(
              `UPDATE storyboard_scenes SET ${fields.map(([key]) => `${key} = ?`).join(', ')} WHERE id = ?`
            ).run(...fields.map(([, value]) => value), command.sceneId)
          }
          break
        }
        case 'act.update': {
          this.drafts.requireActInDraft(db, draft.id, command.actId)
          const fields = Object.entries(command.patch)
          if (fields.length) {
            db.prepare(
              `UPDATE storyboard_acts SET ${fields.map(([key]) => `${key} = ?`).join(', ')} WHERE id = ?`
            ).run(...fields.map(([, value]) => value), command.actId)
          }
          break
        }
      }
      db.prepare('UPDATE storyboard_drafts SET updated_at = ? WHERE id = ?').run(
        timestamp,
        draft.id
      )
    })
    if (syncBefore && command.type === 'clip.update') {
      this.syncAppliedSlot(projectId, syncBefore, this.readClipSyncState(db, command.clipId))
    }
    return this.drafts.loadDraft(db, this.drafts.requireDraftRow(db, projectId, draft.id))
  }

  /**
   * Everything it takes to turn ONE draft clip into a live project slot.
   *
   * Extracted from `apply` so inserting a clip into an already-applied board
   * produces a byte-identical slot instead of a near-miss. Two copies of this
   * would drift, and the difference would only show up as a clip that generates
   * subtly differently from its neighbours.
   */
  slotMaterializationCommands(
    clip: StoryboardClip,
    target: { slotId: string; sceneId: string; orderKey: string; bindingId: string }
  ): ProjectCommand[] {
    const commands: ProjectCommand[] = [
      {
        type: 'slot.create',
        slotId: target.slotId,
        sceneId: target.sceneId,
        name: clip.title,
        orderKey: target.orderKey
      },
      // The clip's video document (user @mentions intact) is the slot prompt;
      // tag chips not already mentioned are appended as mentions.
      {
        type: 'layer.setPromptDocument',
        ownerType: 'slot',
        ownerId: target.slotId,
        document: slotPromptDocument(clip)
      }
    ]
    if (clip.durationSeconds != null) {
      commands.push({
        type: 'layer.setDefaults',
        ownerType: 'slot',
        ownerId: target.slotId,
        defaults: { durationSeconds: clip.durationSeconds }
      })
    }
    if (clip.imageStatus === 'ready' && clip.imageAssetRevisionId) {
      commands.push({
        type: 'ref.add',
        bindingId: target.bindingId,
        ownerType: 'clip',
        ownerId: target.slotId,
        role: clip.imageRole === 'first-frame' ? 'first-frame' : 'general',
        assetRevisionId: clip.imageAssetRevisionId
      })
    }
    return commands
  }

  /**
   * `clip.add` / `clip.move` on an APPLIED board: write the draft row and mirror
   * the change onto the live project slots in ONE transaction.
   *
   * The nesting is inverted compared with `syncAppliedSlot` deliberately. Field
   * mirrors can afford two transactions because they diff before/after STATE, so
   * a lost rename re-converges on the next edit. Order has no such self-repair: a
   * draft move that commits while the slot mirror fails is permanent, invisible,
   * and has no re-trigger. So the project commands are planned first and the
   * draft write rides inside the same `executeBatch` — any guard rejection
   * (a cross-scene audio range, a missing scene) rolls back both halves, and the
   * board can never display an order the project does not have.
   */
  applyStructuralCommand(
    projectId: string,
    draft: DraftRow,
    command: Extract<StoryboardCommand, { type: 'clip.add' | 'clip.move' | 'clip.remove' }>,
    timestamp: string
  ): StoryboardDraft {
    const { db } = this.options.session.getOpenProjectContext(projectId)

    const forward: ProjectCommand[] = []
    let draftWrite: (transactionDb: Database) => void

    if (command.type === 'clip.remove') {
      this.drafts.requireClipInDraft(db, draft.id, command.clipId)
      const current = db
        .prepare('SELECT applied_slot_id FROM storyboard_clips WHERE id = ?')
        .get<{ applied_slot_id: string | null }>(command.clipId)
      const slotId = current?.applied_slot_id ?? null
      // Undone apply leaves a dangling applied_slot_id — deleting just the
      // draft row is then the whole removal.
      const slotIsLive =
        slotId !== null && Boolean(db.prepare('SELECT 1 FROM clip_slots WHERE id = ?').get(slotId))
      if (slotIsLive && slotId) forward.push({ type: 'slot.delete', slotId })
      draftWrite = (transactionDb) => {
        transactionDb.prepare('DELETE FROM storyboard_clips WHERE id = ?').run(command.clipId)
      }
      this.options.session.executeBatch(projectId, forward, (transactionDb) => {
        draftWrite(transactionDb)
        transactionDb
          .prepare('UPDATE storyboard_drafts SET updated_at = ? WHERE id = ?')
          .run(timestamp, draft.id)
      })
      return this.drafts.loadDraft(db, this.drafts.requireDraftRow(db, projectId, draft.id))
    }

    this.drafts.requireSceneInDraft(db, draft.id, command.sceneId)

    if (command.type === 'clip.add') {
      const liveSceneId = this.requireLiveScene(db, command.sceneId)
      const last = db
        .prepare(
          'SELECT order_key FROM storyboard_clips WHERE scene_id = ? ORDER BY order_key DESC, id DESC LIMIT 1'
        )
        .get<{ order_key: string }>(command.sceneId)
      const orderKey = command.orderKey ?? keyBetween(last?.order_key ?? null, null)
      const slotId = randomUUID()
      const { moves, incomingSlotKey } = planSlotOrderMirror(db, {
        draftSceneId: command.sceneId,
        liveSceneId,
        change: { clipId: command.clipId, sceneId: command.sceneId, orderKey },
        incomingSlotId: slotId
      })
      // A fresh clip: no prompt, no image, no duration — the user writes it.
      const newClip: StoryboardClip = {
        id: command.clipId,
        sceneId: command.sceneId,
        orderKey,
        title: NEW_CLIP_TITLE,
        videoPrompt: '',
        imagePrompt: '',
        videoPromptDocument: textDocument(''),
        imagePromptDocument: textDocument(''),
        dialogue: null,
        monologue: null,
        imageRole: 'reference',
        durationSeconds: null,
        entityTags: [],
        edited: true,
        imageStatus: 'none',
        imageAssetRevisionId: null,
        confirmedImageRevisionId: null,
        imageJobId: null,
        imageError: null,
        appliedSlotId: slotId,
        createdAt: timestamp,
        updatedAt: timestamp
      }
      forward.push(
        ...this.slotMaterializationCommands(newClip, {
          slotId,
          sceneId: liveSceneId,
          orderKey: incomingSlotKey ?? keyBetween(null, null),
          bindingId: randomUUID()
        }),
        ...moves.map((move): ProjectCommand => ({
          type: 'slot.move',
          slotId: move.slotId,
          sceneId: liveSceneId,
          orderKey: move.orderKey
        }))
      )
      draftWrite = (transactionDb) => {
        transactionDb
          .prepare(
            `INSERT INTO storyboard_clips
               (id, scene_id, order_key, title, video_prompt, image_prompt, image_role,
                duration_seconds, entity_tags, edited, image_status, applied_slot_id,
                created_at, updated_at)
             VALUES (?, ?, ?, ?, '', '', 'reference', NULL, '[]', 1, 'none', ?, ?, ?)`
          )
          .run(
            command.clipId,
            command.sceneId,
            orderKey,
            NEW_CLIP_TITLE,
            slotId,
            timestamp,
            timestamp
          )
      }
    } else {
      this.drafts.requireClipInDraft(db, draft.id, command.clipId)
      const current = db
        .prepare('SELECT scene_id, applied_slot_id FROM storyboard_clips WHERE id = ?')
        .get<{ scene_id: string; applied_slot_id: string | null }>(command.clipId)
      if (!current)
        throw new AppError('NOT_FOUND', `Storyboard clip ${command.clipId} was not found`)
      const targetLiveSceneId = this.requireLiveScene(db, command.sceneId)
      const crossScene = current.scene_id !== command.sceneId
      const change = {
        clipId: command.clipId,
        sceneId: command.sceneId,
        orderKey: command.orderKey
      }
      const slotId = current.applied_slot_id
      const slotIsLive =
        slotId !== null && Boolean(db.prepare('SELECT 1 FROM clip_slots WHERE id = ?').get(slotId))

      const target = planSlotOrderMirror(db, {
        draftSceneId: command.sceneId,
        liveSceneId: targetLiveSceneId,
        change,
        // Cross-scene: the slot has no comparable key in the target scene, so it
        // must be given one AND explicitly moved, or it would keep its old key
        // and silently stay in the scene it came from.
        ...(crossScene && slotIsLive ? { incomingSlotId: slotId } : {})
      })
      forward.push(
        ...target.moves.map((move): ProjectCommand => ({
          type: 'slot.move',
          slotId: move.slotId,
          sceneId: targetLiveSceneId,
          orderKey: move.orderKey
        }))
      )
      if (crossScene && slotIsLive && target.incomingSlotKey) {
        forward.push({
          type: 'slot.move',
          slotId,
          sceneId: targetLiveSceneId,
          orderKey: target.incomingSlotKey
        })
      }
      if (crossScene) {
        // The scene it left has to close its gap too.
        const sourceLiveSceneId = this.requireLiveScene(db, current.scene_id)
        const source = planSlotOrderMirror(db, {
          draftSceneId: current.scene_id,
          liveSceneId: sourceLiveSceneId,
          change
        })
        forward.push(
          ...source.moves
            .filter((move) => move.slotId !== slotId)
            .map((move): ProjectCommand => ({
              type: 'slot.move',
              slotId: move.slotId,
              sceneId: sourceLiveSceneId,
              orderKey: move.orderKey
            }))
        )
      }
      draftWrite = (transactionDb) => {
        transactionDb
          .prepare(
            'UPDATE storyboard_clips SET scene_id = ?, order_key = ?, edited = 1, updated_at = ? WHERE id = ?'
          )
          .run(command.sceneId, command.orderKey, timestamp, command.clipId)
      }
    }

    this.options.session.executeBatch(projectId, forward, (transactionDb) => {
      draftWrite(transactionDb)
      transactionDb
        .prepare('UPDATE storyboard_drafts SET updated_at = ? WHERE id = ?')
        .run(timestamp, draft.id)
    })
    return this.drafts.loadDraft(db, this.drafts.requireDraftRow(db, projectId, draft.id))
  }

  /**
   * The live project scene a draft scene materialized into.
   *
   * Throws when the apply was undone. Rejecting is right: a structural edit that
   * only touched the draft would leave a board card with no slot behind it —
   * a card that looks real and can never generate.
   */
  requireLiveScene(db: Database, draftSceneId: string): string {
    const row = db
      .prepare('SELECT applied_scene_id FROM storyboard_scenes WHERE id = ?')
      .get<{ applied_scene_id: string | null }>(draftSceneId)
    const liveSceneId = row?.applied_scene_id ?? null
    if (!liveSceneId || !db.prepare('SELECT 1 FROM scenes WHERE id = ?').get(liveSceneId)) {
      throw new AppError(
        'CONFLICT',
        'This scene is no longer in the project (the apply was undone). Re-open the storyboard and apply it again before adding or moving clips.'
      )
    }
    return liveSceneId
  }

  readClipSyncState(db: Database, clipId: string): ClipSyncState {
    const row = db
      .prepare(
        `SELECT applied_slot_id, title, video_prompt, video_prompt_document, entity_tags,
                duration_seconds, image_role, image_asset_revision_id
         FROM storyboard_clips WHERE id = ?`
      )
      .get<{
        applied_slot_id: string | null
        title: string
        video_prompt: string
        video_prompt_document: string | null
        entity_tags: string
        duration_seconds: number | null
        image_role: StoryboardClip['imageRole']
        image_asset_revision_id: string | null
      }>(clipId)
    if (!row) throw new AppError('NOT_FOUND', `Storyboard clip ${clipId} was not found`)
    return {
      slotId: row.applied_slot_id,
      title: row.title,
      videoPromptDocument: this.drafts.parseDocColumn(
        row.video_prompt_document,
        row.video_prompt,
        clipId
      ),
      entityTags: storyboardEntityTagSchema.array().parse(JSON.parse(row.entity_tags)),
      durationSeconds: row.duration_seconds,
      imageRole: row.image_role,
      imageAssetRevisionId: row.image_asset_revision_id
    }
  }

  /**
   * Post-apply clip edit: mirror the change onto the applied slot so the board
   * stays the source of truth — prompt document (with tag mentions), name,
   * duration default, and the storyboard-image binding, all in one batch.
   */
  syncAppliedSlot(projectId: string, before: ClipSyncState, after: ClipSyncState): void {
    if (!before.slotId) return
    const slotId = before.slotId
    const { db } = this.options.session.getOpenProjectContext(projectId)
    // Apply was undone: the slot is gone, there is nothing to sync.
    if (!db.prepare('SELECT 1 FROM clip_slots WHERE id = ?').get(slotId)) return
    const commands = slotSyncCommands(db, slotId, before, after)
    if (commands.length) this.options.session.executeBatch(projectId, commands)
  }

  /** Emit-hook variant: image regeneration completing on an applied clip. */
  syncAppliedSlotImage(
    projectId: string,
    input: {
      slotId: string
      imageRole: StoryboardClip['imageRole']
      oldRevisionId: string | null
      newRevisionId: string | null
    }
  ): void {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    if (!db.prepare('SELECT 1 FROM clip_slots WHERE id = ?').get(input.slotId)) return
    const commands = imageBindingCommands(db, {
      slotId: input.slotId,
      oldRole: input.imageRole,
      newRole: input.imageRole,
      oldRevisionId: input.oldRevisionId,
      newRevisionId: input.newRevisionId
    })
    if (commands.length) this.options.session.executeBatch(projectId, commands)
  }

  apply(
    projectId: string,
    draftId: string,
    /** Video family for the created acts' defaults: undefined = the draft's
     *  stored pick, null = project default (no act defaults), uuid = override
     *  (also persisted back onto the draft). */
    videoFamilyId?: string | null
  ): {
    snapshot: ProjectSnapshot
    forward: ProjectCommand[]
    inverse: ProjectCommand[]
    createdActIds: string[]
  } {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const row = this.drafts.requireDraftRow(db, projectId, draftId)
    if (row.status !== 'ready') {
      throw new AppError(
        'CONFLICT',
        `Storyboard draft must be ready to apply (currently ${row.status})`
      )
    }
    const effectiveVideoFamilyId = videoFamilyId !== undefined ? videoFamilyId : row.video_family_id
    const draft = this.drafts.loadDraft(db, row)
    const current = this.options.session.getSnapshot(projectId)

    // Reconcile context: accepting a REVISION of a still-materialized board.
    // Matched clips keep their live slots (takes, bindings, generated videos);
    // the predecessor's acts are deleted at the end, taking removed clips'
    // slots with them. A revision whose predecessor was never applied (or was
    // undone) reconciles against nothing and behaves like a fresh apply.
    const predecessorRow = row.revised_from_draft_id
      ? (db
          .prepare('SELECT * FROM storyboard_drafts WHERE id = ? AND project_id = ?')
          .get<DraftRow>(row.revised_from_draft_id, projectId) ?? null)
      : null
    const predecessor = predecessorRow ? this.drafts.loadDraft(db, predecessorRow) : null
    const liveActIds = new Set(current.acts.map((a) => a.id))
    const liveSlotIds = new Set(current.clipSlots.map((s) => s.id))
    const predecessorActIds = predecessor
      ? predecessor.acts.flatMap((a) =>
          a.appliedActId && liveActIds.has(a.appliedActId) ? [a.appliedActId] : []
        )
      : []
    const reconcile = predecessorActIds.length > 0
    const revisionMatches =
      predecessor && reconcile
        ? matchRevisionClips(draft, predecessor)
        : new Map<string, StoryboardClip>()
    /** revision clip id → the live slot it keeps + the predecessor clip whose
     *  state that slot currently reflects (the before-state for field sync). */
    const reuse = new Map<string, { slotId: string; predecessorClipId: string }>()
    if (predecessor && reconcile) {
      for (const [clipId, pClip] of revisionMatches) {
        if (pClip.appliedSlotId && liveSlotIds.has(pClip.appliedSlotId)) {
          reuse.set(clipId, { slotId: pClip.appliedSlotId, predecessorClipId: pClip.id })
        }
      }
    }

    const lastActKey = current.acts.at(-1)?.orderKey ?? null
    const preservedActIds = new Set(
      draft.acts.flatMap((act) =>
        act.appliedActId && predecessorActIds.includes(act.appliedActId) ? [act.appliedActId] : []
      )
    )
    const actKeys = keysBetween(lastActKey, null, draft.acts.length)
    if (preservedActIds.size > 0 && predecessor) {
      for (const [index, previous] of predecessor.acts.entries()) {
        const live = current.acts.find((act) => act.id === previous.appliedActId)
        if (live) actKeys[index] = live.orderKey
      }
    }
    const createdActIds = draft.acts.map((act) =>
      act.appliedActId && preservedActIds.has(act.appliedActId) ? act.appliedActId : randomUUID()
    )
    const createdSceneIds = draft.acts.map((act) =>
      act.scenes.map((scene) =>
        act.appliedActId && preservedActIds.has(act.appliedActId)
          ? scene.appliedSceneId!
          : randomUUID()
      )
    )
    const createdSlotIds = draft.acts.map((act) =>
      act.scenes.map((scene) =>
        scene.clips.map((clip) =>
          act.appliedActId && preservedActIds.has(act.appliedActId)
            ? clip.appliedSlotId!
            : randomUUID()
        )
      )
    )
    const bindingIds = draft.acts.map((act) =>
      act.scenes.map((scene) => scene.clips.map(() => randomUUID()))
    )
    const forward: ProjectCommand[] = []
    const createdBindingIds: string[] = []
    for (const [actIndex, act] of draft.acts.entries()) {
      const actId = createdActIds[actIndex] as string
      if (preservedActIds.has(actId)) continue
      forward.push({ type: 'act.create', actId, name: act.title, orderKey: actKeys[actIndex] })
      // The video family confirmed at breakdown time becomes an act-level
      // default: BoardView always applies before generating videos, so
      // resolveEffectiveDefaults picks it up — and it stays visible and
      // overridable in the Project tab like any other inherited default.
      if (effectiveVideoFamilyId) {
        forward.push({
          type: 'layer.setDefaults',
          ownerType: 'act',
          ownerId: actId,
          defaults: { videoModelFamilyId: effectiveVideoFamilyId }
        })
      }
      if (act.summary) {
        forward.push({
          type: 'layer.setPromptDocument',
          ownerType: 'act',
          ownerId: actId,
          document: { version: 1, nodes: [{ type: 'text', text: act.summary }] }
        })
      }
      const sceneKeys = initialKeys(act.scenes.length)
      for (const [sceneIndex, scene] of act.scenes.entries()) {
        const sceneId = createdSceneIds[actIndex]?.[sceneIndex] as string
        forward.push({
          type: 'scene.create',
          sceneId,
          actId,
          name: scene.title,
          orderKey: sceneKeys[sceneIndex]
        })
        if (scene.description) {
          forward.push({
            type: 'layer.setPromptDocument',
            ownerType: 'scene',
            ownerId: sceneId,
            document: { version: 1, nodes: [{ type: 'text', text: scene.description }] }
          })
        }
        const slotKeys = initialKeys(scene.clips.length)
        for (const [clipIndex, clip] of scene.clips.entries()) {
          const reused = reuse.get(clip.id)
          if (reused) {
            // The clip keeps its slot: move it into the fresh structure and
            // bring its fields in line — takes and reference bindings survive.
            forward.push({
              type: 'slot.move',
              slotId: reused.slotId,
              sceneId,
              orderKey: slotKeys[clipIndex] as string
            })
            const before = this.readClipSyncState(db, reused.predecessorClipId)
            const after = this.readClipSyncState(db, clip.id)
            forward.push(...slotSyncCommands(db, reused.slotId, before, after))
            // Point the stamping pass at the kept slot, not a fresh id.
            ;(createdSlotIds[actIndex]![sceneIndex]! as string[])[clipIndex] = reused.slotId
            continue
          }
          const slotId = createdSlotIds[actIndex]?.[sceneIndex]?.[clipIndex] as string
          const bindingId = bindingIds[actIndex]?.[sceneIndex]?.[clipIndex] as string
          const commands = this.slotMaterializationCommands(clip, {
            slotId,
            sceneId,
            orderKey: slotKeys[clipIndex] as string,
            bindingId
          })
          forward.push(...commands)
          if (commands.some((c) => c.type === 'ref.add')) createdBindingIds.push(bindingId)
        }
      }
    }
    // The replaced acts go LAST: kept slots have already been moved out, so
    // the cascade only takes removed clips' slots (and the old scenes) with it.
    forward.push(
      ...predecessorActIds
        .filter((actId) => !preservedActIds.has(actId))
        .map((actId): ProjectCommand => ({ type: 'act.delete', actId }))
    )
    // A reconciling accept is not ⌘Z-undoable (deleted slots and their takes
    // have no restore commands) — the Review sheet's Decline is the way back.
    const inverse: ProjectCommand[] = reconcile
      ? []
      : [
          ...createdBindingIds.map((bindingId): ProjectCommand => ({
            type: 'ref.remove',
            bindingId
          })),
          ...[...createdActIds]
            .reverse()
            .map((actId): ProjectCommand => ({ type: 'act.delete', actId }))
        ]
    const snapshot = this.options.session.executeBatch(projectId, forward, (transactionDb) => {
      const timestamp = new Date().toISOString()
      transactionDb
        .prepare(
          `UPDATE storyboard_drafts SET status = 'applied', applied_at = ?, updated_at = ? WHERE id = ?`
        )
        .run(timestamp, timestamp, draftId)
      if (videoFamilyId !== undefined) {
        transactionDb
          .prepare('UPDATE storyboard_drafts SET video_family_id = ? WHERE id = ?')
          .run(videoFamilyId, draftId)
      }
      for (const [actIndex, act] of draft.acts.entries()) {
        transactionDb
          .prepare('UPDATE storyboard_acts SET applied_act_id = ? WHERE id = ?')
          .run(createdActIds[actIndex], act.id)
        for (const [sceneIndex, scene] of act.scenes.entries()) {
          transactionDb
            .prepare('UPDATE storyboard_scenes SET applied_scene_id = ? WHERE id = ?')
            .run(createdSceneIds[actIndex]?.[sceneIndex], scene.id)
          for (const [clipIndex, clip] of scene.clips.entries()) {
            transactionDb
              .prepare('UPDATE storyboard_clips SET applied_slot_id = ? WHERE id = ?')
              .run(createdSlotIds[actIndex]?.[sceneIndex]?.[clipIndex], clip.id)
          }
        }
      }
      if (predecessor && reconcile) {
        this.remapSceneCardsAfterReconcile(transactionDb, draft, predecessor, revisionMatches)
      }
    })
    // Reconciling accepts return empty command lists so the renderer records
    // no undo entry for them (see `inverse` above).
    return { snapshot, forward: reconcile ? [] : forward, inverse, createdActIds }
  }

  private remapSceneCardsAfterReconcile(
    db: Database,
    revision: StoryboardDraft,
    predecessor: StoryboardDraft,
    matches: Map<string, StoryboardClip>
  ): void {
    const revisionClipScene = new Map<string, string>()
    const revisionSceneTitles = new Map<string, string>()
    for (const act of revision.acts) {
      for (const scene of act.scenes) {
        revisionSceneTitles.set(scene.id, scene.title)
        for (const clip of scene.clips) revisionClipScene.set(clip.id, scene.id)
      }
    }
    const predecessorSceneTitles = new Map(
      predecessor.acts.flatMap((act) => act.scenes.map((scene) => [scene.id, scene.title] as const))
    )
    const predecessorToRevision = new Map<string, string>()
    for (const [revisionClipId, predecessorClip] of matches) {
      predecessorToRevision.set(predecessorClip.id, revisionClipId)
    }
    for (const predecessorSceneId of predecessorSceneTitles.keys()) {
      const card = db
        .prepare('SELECT id FROM scene_cards WHERE scene_id = ?')
        .get<{ id: string }>(predecessorSceneId)
      if (!card) continue
      const ledger = db
        .prepare('SELECT id, clip_id FROM scene_ledger_rows WHERE card_id = ?')
        .all<{ id: string; clip_id: string }>(card.id)
      const counts = new Map<string, number>()
      for (const row of ledger) {
        const revisionClipId = predecessorToRevision.get(row.clip_id)
        const revisionSceneId = revisionClipId ? revisionClipScene.get(revisionClipId) : undefined
        if (revisionSceneId) counts.set(revisionSceneId, (counts.get(revisionSceneId) ?? 0) + 1)
      }
      const maximum = Math.max(0, ...counts.values())
      let candidates = [...counts.entries()]
        .filter(([, count]) => count === maximum && maximum > 0)
        .map(([sceneId]) => sceneId)
      if (candidates.length > 1) {
        const oldTitle = predecessorSceneTitles.get(predecessorSceneId)
        candidates = candidates.filter((sceneId) => revisionSceneTitles.get(sceneId) === oldTitle)
      }
      if (candidates.length !== 1) continue
      const winner = candidates[0]!
      const occupied = db
        .prepare('SELECT id FROM scene_cards WHERE scene_id = ? AND id != ?')
        .get<{ id: string }>(winner, card.id)
      if (occupied) {
        this.options.logger.warn(
          'Skipped scene-card reconcile remap because target already has a card',
          {
            cardId: card.id,
            targetSceneId: winner,
            existingCardId: occupied.id
          }
        )
        continue
      }
      db.prepare('UPDATE scene_cards SET scene_id = ?, updated_at = ? WHERE id = ?').run(
        winner,
        new Date().toISOString(),
        card.id
      )
      for (const row of ledger) {
        const revisionClipId = predecessorToRevision.get(row.clip_id)
        if (revisionClipId && revisionClipScene.get(revisionClipId) === winner) {
          db.prepare('UPDATE scene_ledger_rows SET clip_id = ?, updated_at = ? WHERE id = ?').run(
            revisionClipId,
            new Date().toISOString(),
            row.id
          )
        } else {
          db.prepare('DELETE FROM scene_ledger_rows WHERE id = ?').run(row.id)
        }
      }
    }
  }
}
