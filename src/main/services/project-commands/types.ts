import type { Database } from '../../db/driver'
import type { ProjectCommand } from '@shared/domain/hierarchy'

export interface HandlerContext {
  db: Database
  projectId: string
  timestamp: string
  validName: (name: string, label: string) => string
}

export type CommandHandler<Type extends ProjectCommand['type']> = (
  ctx: HandlerContext,
  command: Extract<ProjectCommand, { type: Type }>
) => void

export type CommandHandlerMap = {
  [Type in ProjectCommand['type']]: CommandHandler<Type>
}
