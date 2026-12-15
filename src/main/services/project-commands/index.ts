import type { ProjectCommand } from '@shared/domain/hierarchy'
import { actHandlers } from './acts'
import { assemblyHandlers } from './assembly'
import { audioHandlers } from './audio'
import { audioSegmentHandlers } from './audio-segments'
import { dialogueHandlers } from './dialogue'
import { layerHandlers } from './layers'
import { referenceHandlers } from './references'
import { sceneHandlers } from './scenes'
import { slotHandlers } from './slots'
import type { CommandHandlerMap } from './types'

export type { HandlerContext } from './types'

export const commandRegistry = {
  ...actHandlers,
  ...sceneHandlers,
  ...slotHandlers,
  ...assemblyHandlers,
  ...audioHandlers,
  ...audioSegmentHandlers,
  ...dialogueHandlers,
  ...referenceHandlers,
  ...layerHandlers
} satisfies CommandHandlerMap satisfies Record<
  ProjectCommand['type'],
  CommandHandlerMap[ProjectCommand['type']]
>
