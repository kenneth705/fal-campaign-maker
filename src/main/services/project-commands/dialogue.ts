import type { DialogueLine, DialogueScriptWithLines } from '@shared/domain/dialogue'
import type { ProjectCommand } from '@shared/domain/hierarchy'
import { AppError } from '@shared/ipc/envelope'
import { appendKey, assertDialogueIdsAvailable, requireRow, updateRequired } from './helpers'
import type { CommandHandlerMap, HandlerContext } from './types'

interface DialogueLineRow {
  id: string
  script_id: string
  order_key: string
  character_id: string | null
  voice_revision_id: string | null
  text: string
  direction: string | null
}

function validateDialogueReferences(
  ctx: HandlerContext,
  characterId: string | null,
  voiceRevisionId: string | null
): void {
  if (characterId) {
    const character = ctx.db
      .prepare("SELECT 1 FROM entities WHERE id = ? AND project_id = ? AND type = 'character'")
      .get(characterId, ctx.projectId)
    if (!character) throw new AppError('NOT_FOUND', `Character ${characterId} was not found`)
  }
  if (voiceRevisionId) {
    const revision = ctx.db
      .prepare(
        `SELECT 1 FROM voice_revisions vr JOIN voice_profiles vp ON vp.id = vr.voice_id
         WHERE vr.id = ? AND vp.project_id = ?`
      )
      .get(voiceRevisionId, ctx.projectId)
    if (!revision)
      throw new AppError('NOT_FOUND', `Voice revision ${voiceRevisionId} was not found`)
  }
}

function insertDialogueLine(ctx: HandlerContext, line: DialogueLine, timestamp: string): void {
  validateDialogueReferences(ctx, line.characterId, line.voiceRevisionId)
  ctx.db
    .prepare(
      `INSERT INTO dialogue_lines
         (id, script_id, order_key, character_id, voice_revision_id, text, direction,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      line.id,
      line.scriptId,
      line.orderKey,
      line.characterId,
      line.voiceRevisionId,
      line.text,
      line.direction,
      timestamp,
      timestamp
    )
}

function restoreDialogueScript(ctx: HandlerContext, snapshot: DialogueScriptWithLines): void {
  if (snapshot.script.projectId !== ctx.projectId) {
    throw new AppError('CONFLICT', 'Restored dialogue script belongs to a different project')
  }
  assertDialogueIdsAvailable(ctx.db, [snapshot.script.id, ...snapshot.lines.map(({ id }) => id)])
  ctx.db
    .prepare(
      `INSERT INTO dialogue_scripts
         (id, project_id, name, created_at, updated_at, last_generated_asset_ids)
       VALUES (?, ?, ?, ?, ?, '[]')`
    )
    .run(
      snapshot.script.id,
      snapshot.script.projectId,
      snapshot.script.name,
      snapshot.script.createdAt,
      snapshot.script.updatedAt
    )
  for (const line of snapshot.lines) {
    if (line.scriptId !== snapshot.script.id) {
      throw new AppError('INVALID_INPUT', 'Restored dialogue line belongs to another script')
    }
    insertDialogueLine(ctx, line, snapshot.script.createdAt)
  }
}

function updateDialogueLine(
  ctx: HandlerContext,
  command: Extract<ProjectCommand, { type: 'dialogue.updateLine' }>
): void {
  const current = ctx.db
    .prepare('SELECT * FROM dialogue_lines WHERE id = ?')
    .get<DialogueLineRow>(command.lineId)
  if (!current) throw new AppError('NOT_FOUND', `Dialogue line ${command.lineId} was not found`)
  const characterId = Object.hasOwn(command.patch, 'characterId')
    ? (command.patch.characterId ?? null)
    : current.character_id
  const voiceRevisionId = Object.hasOwn(command.patch, 'voiceRevisionId')
    ? (command.patch.voiceRevisionId ?? null)
    : current.voice_revision_id
  validateDialogueReferences(ctx, characterId, voiceRevisionId)
  ctx.db
    .prepare(
      `UPDATE dialogue_lines SET character_id = ?, voice_revision_id = ?, text = ?,
       direction = ?, updated_at = ? WHERE id = ?`
    )
    .run(
      characterId,
      voiceRevisionId,
      command.patch.text ?? current.text,
      Object.hasOwn(command.patch, 'direction')
        ? command.patch.direction?.trim() || null
        : current.direction,
      ctx.timestamp,
      command.lineId
    )
}

export const dialogueHandlers = {
  'dialogue.createScript': (ctx, command) => {
    assertDialogueIdsAvailable(ctx.db, [command.scriptId])
    ctx.db
      .prepare(
        `INSERT INTO dialogue_scripts
           (id, project_id, name, created_at, updated_at, last_generated_asset_ids)
         VALUES (?, ?, ?, ?, ?, '[]')`
      )
      .run(
        command.scriptId,
        ctx.projectId,
        ctx.validName(command.name, 'Dialogue script'),
        ctx.timestamp,
        ctx.timestamp
      )
  },
  'dialogue.renameScript': (ctx, command) => {
    updateRequired(
      ctx.db
        .prepare('UPDATE dialogue_scripts SET name = ?, updated_at = ? WHERE id = ?')
        .run(ctx.validName(command.name, 'Dialogue script'), ctx.timestamp, command.scriptId)
        .changes,
      'Dialogue script',
      command.scriptId
    )
  },
  'dialogue.deleteScript': (ctx, command) => {
    updateRequired(
      ctx.db.prepare('DELETE FROM dialogue_scripts WHERE id = ?').run(command.scriptId).changes,
      'Dialogue script',
      command.scriptId
    )
  },
  'dialogue.restoreScript': (ctx, command) => restoreDialogueScript(ctx, command.snapshot),
  'dialogue.addLine': (ctx, command) => {
    requireRow(ctx.db, 'dialogue_scripts', command.scriptId, 'Dialogue script')
    assertDialogueIdsAvailable(ctx.db, [command.lineId])
    validateDialogueReferences(ctx, command.characterId ?? null, command.voiceRevisionId ?? null)
    ctx.db
      .prepare(
        `INSERT INTO dialogue_lines
           (id, script_id, order_key, character_id, voice_revision_id, text, direction,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        command.lineId,
        command.scriptId,
        command.orderKey ?? appendKey(ctx.db, 'dialogue_lines', 'script_id', command.scriptId),
        command.characterId ?? null,
        command.voiceRevisionId ?? null,
        command.text,
        command.direction?.trim() || null,
        ctx.timestamp,
        ctx.timestamp
      )
    ctx.db
      .prepare('UPDATE dialogue_scripts SET updated_at = ? WHERE id = ?')
      .run(ctx.timestamp, command.scriptId)
  },
  'dialogue.updateLine': (ctx, command) => updateDialogueLine(ctx, command),
  'dialogue.moveLine': (ctx, command) => {
    updateRequired(
      ctx.db
        .prepare('UPDATE dialogue_lines SET order_key = ?, updated_at = ? WHERE id = ?')
        .run(command.orderKey, ctx.timestamp, command.lineId).changes,
      'Dialogue line',
      command.lineId
    )
  },
  'dialogue.removeLine': (ctx, command) => {
    updateRequired(
      ctx.db.prepare('DELETE FROM dialogue_lines WHERE id = ?').run(command.lineId).changes,
      'Dialogue line',
      command.lineId
    )
  },
  'dialogue.restoreLine': (ctx, command) => {
    requireRow(ctx.db, 'dialogue_scripts', command.snapshot.scriptId, 'Dialogue script')
    assertDialogueIdsAvailable(ctx.db, [command.snapshot.id])
    insertDialogueLine(ctx, command.snapshot, new Date().toISOString())
  }
} satisfies Partial<CommandHandlerMap>
