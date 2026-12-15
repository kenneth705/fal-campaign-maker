import {
  allowedRolesFor,
  isSingletonClipRole,
  mediaKindForRole,
  type ReferenceBinding,
  type ReferenceOwnerType
} from '@shared/domain/references'
import { AppError } from '@shared/ipc/envelope'
import { keyBetween } from '@shared/util/order-key'
import { requireRow, updateRequired } from './helpers'
import type { CommandHandlerMap, HandlerContext } from './types'

function validateReferenceTarget(
  ctx: HandlerContext,
  ownerType: ReferenceOwnerType,
  ownerId: string,
  role: ReferenceBinding['role'],
  assetRevisionId: string
): void {
  if (!allowedRolesFor(ownerType).includes(role)) {
    throw new AppError('INVALID_INPUT', `Role ${role} is not allowed for ${ownerType} references`)
  }
  if (ownerType === 'project') {
    if (ownerId !== ctx.projectId) throw new AppError('NOT_FOUND', `Project ${ownerId} is not open`)
    requireRow(ctx.db, 'project_meta', ownerId, 'Project')
  } else {
    const [table, label] =
      ownerType === 'act'
        ? ['acts', 'Act']
        : ownerType === 'scene'
          ? ['scenes', 'Scene']
          : ['clip_slots', 'Clip slot']
    requireRow(ctx.db, table, ownerId, label)
  }
  const revision = ctx.db
    .prepare(
      `SELECT a.kind AS kind FROM asset_revisions r
       JOIN assets a ON a.id = r.asset_id
       WHERE r.id = ? AND a.project_id = ?`
    )
    .get<{ kind: string }>(assetRevisionId, ctx.projectId)
  if (!revision) throw new AppError('NOT_FOUND', `Asset revision ${assetRevisionId} was not found`)
  const requiredKind = mediaKindForRole(role)
  if (revision.kind !== requiredKind) {
    throw new AppError(
      'INVALID_INPUT',
      `Role ${role} needs a ${requiredKind} asset, but the selected asset is ${revision.kind}`
    )
  }
}

function assertFrameRoleAvailable(
  ctx: HandlerContext,
  ownerType: ReferenceOwnerType,
  ownerId: string,
  role: ReferenceBinding['role']
): void {
  if (ownerType !== 'clip' || !isSingletonClipRole(role)) return
  const existing = ctx.db
    .prepare(
      `SELECT id FROM reference_bindings
       WHERE owner_type = 'clip' AND owner_id = ? AND role = ? LIMIT 1`
    )
    .get<{ id: string }>(ownerId, role)
  if (existing) {
    throw new AppError('CONFLICT', `Clip ${ownerId} already has a ${role} reference`, {
      bindingId: existing.id
    })
  }
}

function appendReferenceKey(
  ctx: HandlerContext,
  ownerType: ReferenceOwnerType,
  ownerId: string
): string {
  const last = ctx.db
    .prepare(
      `SELECT order_key FROM reference_bindings
       WHERE owner_type = ? AND owner_id = ?
       ORDER BY order_key DESC, id DESC LIMIT 1`
    )
    .get<{ order_key: string }>(ownerType, ownerId)
  return keyBetween(last?.order_key ?? null, null)
}

function insertReference(ctx: HandlerContext, binding: ReferenceBinding): void {
  ctx.db
    .prepare(
      `INSERT INTO reference_bindings
         (id, owner_type, owner_id, role, asset_revision_id, source_entity_type,
          source_entity_id, source_view_id, order_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      binding.id,
      binding.ownerType,
      binding.ownerId,
      binding.role,
      binding.assetRevisionId,
      binding.sourceEntityType ?? null,
      binding.sourceEntityId ?? null,
      binding.sourceViewId ?? null,
      binding.orderKey
    )
}

export const referenceHandlers = {
  'ref.add': (ctx, command) => {
    if (
      ctx.db
        .prepare('SELECT 1 AS present FROM reference_bindings WHERE id = ?')
        .get(command.bindingId)
    ) {
      throw new AppError('CONFLICT', `Reference binding ${command.bindingId} already exists`)
    }
    validateReferenceTarget(
      ctx,
      command.ownerType,
      command.ownerId,
      command.role,
      command.assetRevisionId
    )
    assertFrameRoleAvailable(ctx, command.ownerType, command.ownerId, command.role)
    const orderKey = command.orderKey ?? appendReferenceKey(ctx, command.ownerType, command.ownerId)
    insertReference(ctx, {
      id: command.bindingId,
      ownerType: command.ownerType,
      ownerId: command.ownerId,
      role: command.role,
      assetRevisionId: command.assetRevisionId,
      ...(command.sourceEntityType ? { sourceEntityType: command.sourceEntityType } : {}),
      ...(command.sourceEntityId ? { sourceEntityId: command.sourceEntityId } : {}),
      ...(command.sourceViewId ? { sourceViewId: command.sourceViewId } : {}),
      orderKey
    })
  },
  'ref.remove': (ctx, command) => {
    updateRequired(
      ctx.db.prepare('DELETE FROM reference_bindings WHERE id = ?').run(command.bindingId).changes,
      'Reference binding',
      command.bindingId
    )
  },
  'ref.move': (ctx, command) => {
    updateRequired(
      ctx.db
        .prepare('UPDATE reference_bindings SET order_key = ? WHERE id = ?')
        .run(command.orderKey, command.bindingId).changes,
      'Reference binding',
      command.bindingId
    )
  },
  'ref.restore': (ctx, command) => {
    const binding = command.snapshot
    if (
      ctx.db.prepare('SELECT 1 AS present FROM reference_bindings WHERE id = ?').get(binding.id)
    ) {
      throw new AppError('CONFLICT', `Reference binding ${binding.id} already exists`)
    }
    validateReferenceTarget(
      ctx,
      binding.ownerType,
      binding.ownerId,
      binding.role,
      binding.assetRevisionId
    )
    assertFrameRoleAvailable(ctx, binding.ownerType, binding.ownerId, binding.role)
    insertReference(ctx, binding)
  }
} satisfies Partial<CommandHandlerMap>
