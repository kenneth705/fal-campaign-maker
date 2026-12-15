import { dialoguePerformanceChannels } from './schema/dialogue-performance'
import { clipQcChannels, clipQcEvents } from './schema/clip-qc'
import { z } from 'zod'
import { visualIdentityChannels } from './schema/visual-identity'
import { productionBudgetChannels } from './schema/production-budget'
import { sceneQualityChannels } from './schema/scene-quality'
import { productionOperationChannels } from './schema/production-operations'
import type { IpcEnvelope } from './envelope'
import { appChannels, appEvents } from './schema/app'
import { credentialsChannels } from './schema/credentials'
import { workspaceChannels } from './schema/workspace'
import { projectsChannels } from './schema/projects'
import { renderChannels } from './schema/render'
import { exportFileChannels } from './schema/export-file'
import { renderPipeChannels } from './schema/render-pipe'
import { mediaChannels } from './schema/media'
import { editorFileChannels } from './schema/editor-files'
import { entityChannels } from './schema/entities'
import { voiceChannels } from './schema/voices'
import { dialogueChannels } from './schema/dialogue'
import { catalogChannels } from './schema/catalog'
import { generationChannels } from './schema/generation'
import { generationQueueChannels, generationQueueEvents } from './schema/generation-queue'
import { storyboardChannels, storyboardEvents } from './schema/storyboard'
import { shellChannels } from './schema/shell'
import { audioDisassemblyChannels, audioDisassemblyEvents } from './schema/audio-disassembly'
import { audioRedubChannels, audioRedubEvents } from './schema/audio-redub'
import { audioDenoiseChannels, audioDenoiseEvents } from './schema/audio-denoise'
import { identityQcChannels, identityQcEvents } from './schema/identity-qc'
import { imageJudgementChannels, imageJudgementEvents } from './schema/image-judgement'
import { characterSheetChannels, characterSheetEvents } from './schema/character-sheet'
import { contentPackageChannels } from './schema/content-package'
import { onboardingChannels, onboardingEvents } from './schema/onboarding'
import { campaignChannels, campaignEvents } from './schema/campaign'

// The single source of truth for the preload/IPC boundary (spec §2, §11).
// Adding a channel here is all that's needed: the preload bridge and the
// main-process registration are both derived from this record.
//
// Pattern adapted from LTX-Desktop's shared/electron-api-schema.ts
// (Apache-2.0, Lightricks), extended with boundary validation and a
// normalized error envelope.

export const ipcChannels = {
  ...dialoguePerformanceChannels,
  ...appChannels,
  ...visualIdentityChannels,
  ...productionBudgetChannels,
  ...sceneQualityChannels,
  ...clipQcChannels,
  ...productionOperationChannels,
  ...credentialsChannels,
  ...workspaceChannels,
  ...projectsChannels,
  ...renderChannels,
  ...exportFileChannels,
  ...renderPipeChannels,
  ...mediaChannels,
  ...editorFileChannels,
  ...entityChannels,
  ...voiceChannels,
  ...dialogueChannels,
  ...catalogChannels,
  ...generationChannels,
  ...generationQueueChannels,
  ...storyboardChannels,
  ...audioDisassemblyChannels,
  ...audioRedubChannels,
  ...audioDenoiseChannels,
  ...identityQcChannels,
  ...imageJudgementChannels,
  ...characterSheetChannels,
  ...onboardingChannels,
  ...contentPackageChannels,
  ...campaignChannels,
  ...shellChannels
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>

export type IpcChannels = typeof ipcChannels
export type IpcChannelName = keyof IpcChannels

// One-way main → renderer event channels, validated on emit.
export const ipcEvents = {
  ...appEvents,
  ...generationQueueEvents,
  ...storyboardEvents,
  ...audioDisassemblyEvents,
  ...audioRedubEvents,
  ...audioDenoiseEvents,
  ...identityQcEvents,
  ...clipQcEvents,
  ...imageJudgementEvents,
  ...characterSheetEvents,
  ...onboardingEvents,
  ...campaignEvents
} as const satisfies Record<string, { payload: z.ZodType }>

export type IpcEvents = typeof ipcEvents
export type IpcEventName = keyof IpcEvents

/**
 * The raw surface exposed on window.falmm by the preload bridge. Invokes
 * resolve to an IpcEnvelope: contextBridge strips custom properties from
 * thrown errors, so failures must cross the bridge as data. The renderer-side
 * client (src/renderer/lib/ipc.ts) unwraps envelopes into values/IpcErrors.
 */
export type FalmmBridge = {
  [K in IpcChannelName]: (
    input?: z.input<IpcChannels[K]['input']>
  ) => Promise<IpcEnvelope<z.infer<IpcChannels[K]['output']>>>
} & IpcEventApi & {
    platform: string
    /** Absolute path of a File dropped from the OS (Electron webUtils; sandboxed
     *  renderers can't read File.path). Empty string when unavailable. */
    pathForFile: (file: File) => string
  }

/** The typed client the renderer actually uses (values out, IpcError thrown). */
export type IpcClient = {
  [K in IpcChannelName]: z.input<IpcChannels[K]['input']> extends Record<string, never>
    ? () => Promise<ClientOutput<IpcChannels[K]['output']>>
    : (input: z.input<IpcChannels[K]['input']>) => Promise<ClientOutput<IpcChannels[K]['output']>>
}

type ClientOutput<Output extends z.ZodType> =
  z.infer<Output> extends Record<string, never> ? void : z.infer<Output>

export type IpcEventApi = {
  [K in IpcEventName as `on${Capitalize<K & string>}`]: (
    listener: (payload: z.infer<IpcEvents[K]['payload']>) => void
  ) => () => void
}
