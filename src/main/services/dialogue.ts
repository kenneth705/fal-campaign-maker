import type { SubmitGenerationRequest } from '@shared/domain/jobs'
import { AppError } from '@shared/ipc/envelope'
import { createProviderInput } from '@shared/generation/provider-input'
import type { Database } from '../db/driver'
import type { CompletionEvent } from '../generation/queue'
import type { CatalogService } from './catalog'
import type { Logger } from './logger'
import type { ProjectSessionService } from './project-session'
import type { VoiceService } from './voices'

interface ScriptRow {
  id: string
  name: string
}

interface LineRow {
  id: string
  order_key: string
  character_id: string | null
  voice_revision_id: string | null
  text: string
  direction: string | null
}

interface RevisionRow {
  id: string
  provider_voice_id: string | null
  source_audio_revision_ids: string
  preview_audio_revision_id: string | null
}

interface ResolvedLine extends LineRow {
  voiceRevisionId: string
  providerVoiceId: string | null
  audioRevisionId: string | null
}

interface GenerationJobCompletionRow {
  state: string
  owner_type: string
  owner_id: string | null
  result_asset_id: string | null
}

export interface DialogueGenerationResult {
  projectId: string
  scriptId: string
  assetIds: string[]
}

export interface DialogueServiceOptions {
  session: ProjectSessionService
  voices: VoiceService
  catalog: CatalogService
  logger: Logger
}

function parseStringArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

export class DialogueService {
  constructor(private readonly options: DialogueServiceOptions) {}

  prepareDialogueJobs(
    projectId: string,
    scriptId: string,
    familyId: string
  ): { mode: 'multi-speaker' | 'per-line'; requests: SubmitGenerationRequest[] } {
    const { db } = this.options.session.getOpenProjectContext(projectId)
    const script = db
      .prepare('SELECT id, name FROM dialogue_scripts WHERE id = ? AND project_id = ?')
      .get<ScriptRow>(scriptId, projectId)
    if (!script) throw new AppError('NOT_FOUND', `Dialogue script ${scriptId} was not found`)
    const lines = db
      .prepare('SELECT * FROM dialogue_lines WHERE script_id = ? ORDER BY order_key, id')
      .all<LineRow>(scriptId)
    if (lines.length === 0) throw new AppError('INVALID_INPUT', 'Dialogue script has no lines')

    const missingText = lines.filter(({ text }) => !text.trim())
    if (missingText.length > 0) {
      throw new AppError(
        'INVALID_INPUT',
        `Dialogue lines need text: ${this.lineList(lines, missingText)}`
      )
    }
    const unresolved: LineRow[] = []
    const resolved = lines.flatMap((line) => {
      let revisionId = line.voice_revision_id
      if (!revisionId && line.character_id) {
        revisionId =
          this.options.voices.getVoiceSampleRevision(projectId, line.character_id)?.revisionId ??
          null
      }
      if (!revisionId) {
        unresolved.push(line)
        return []
      }
      return [this.resolveRevision(db, projectId, line, revisionId)]
    })
    if (unresolved.length > 0) {
      throw new AppError(
        'INVALID_INPUT',
        `Dialogue lines have no assigned voice: ${this.lineList(lines, unresolved)}`
      )
    }

    const family = this.options.catalog.listFamilies().find(({ id }) => id === familyId)
    if (!family?.enabled)
      throw new AppError('INVALID_INPUT', 'Dialogue model family is not enabled')
    const multi = family.endpoints.find(
      ({ capability, status }) => capability === 'multi-speaker-dialogue' && status === 'active'
    )
    if (multi) {
      const uncloned = resolved.filter(({ providerVoiceId }) => !providerVoiceId)
      if (uncloned.length > 0) {
        throw new AppError(
          'INVALID_INPUT',
          `Multi-speaker dialogue needs provider voice IDs for ${this.lineList(lines, uncloned)}; clone the voice first`
        )
      }
      const inputs = resolved.map((line) => ({
        text: this.directedText(line.text, line.direction),
        voice: line.providerVoiceId as string
      }))
      return {
        mode: 'multi-speaker',
        requests: [
          this.request({
            projectId,
            script,
            familyId,
            endpointId: multi.endpointId,
            capability: 'multi-speaker-dialogue',
            providerInput: { inputs },
            uploads: [],
            effectivePrompt: inputs.map(({ text }) => text).join('\n'),
            referenceRevisionIds: [],
            displayName: `${script.name} (dialogue)`
          })
        ]
      }
    }

    const tts = family.endpoints.find(
      ({ capability, status }) => capability === 'text-to-speech' && status === 'active'
    )
    if (!tts) {
      throw new AppError(
        'INVALID_INPUT',
        'Dialogue family has no active multi-speaker dialogue or text-to-speech endpoint'
      )
    }
    const mapping = this.options.catalog.getEndpointMapping(tts.endpointId)
    const textControl =
      mapping.controls.find(({ control }) => control === 'text') ??
      mapping.controls.find(({ control }) => control === 'prompt')
    const voiceControl = mapping.controls.find(({ control }) => control === 'voiceSample')
    if (!textControl) {
      throw new AppError('CONFLICT', `${tts.endpointId} has no text input to speak`)
    }
    // No voice-sample input means the endpoint can only use its own stock
    // voices (`voice` is an enum of names), so the assigned voice would be
    // silently ignored — refuse rather than speak in the wrong voice.
    if (!voiceControl) {
      throw new AppError(
        'INVALID_INPUT',
        `${tts.endpointId} only speaks in its own preset voices — it cannot use an assigned voice. Pick a model that accepts a voice sample.`
      )
    }
    const noSample = resolved.filter(({ audioRevisionId }) => !audioRevisionId)
    if (noSample.length > 0) {
      throw new AppError(
        'INVALID_INPUT',
        `Dialogue voices have no sample audio for ${this.lineList(lines, noSample)}`
      )
    }
    return {
      mode: 'per-line',
      requests: resolved.map((line, index) => {
        const text = this.directedText(line.text, line.direction)
        const builder = createProviderInput(mapping.controls, tts.endpointId)
        builder.setControl(textControl.control, text)
        builder.pushUpload('voiceSample', line.audioRevisionId as string)
        return this.request({
          projectId,
          script,
          familyId,
          endpointId: tts.endpointId,
          capability: 'text-to-speech',
          providerInput: builder.input,
          uploads: builder.uploads,
          effectivePrompt: text,
          referenceRevisionIds: [line.audioRevisionId as string],
          displayName: `${script.name} — line ${index + 1}`
        })
      })
    }
  }

  onDialogueResult(result: DialogueGenerationResult): void {
    const { db } = this.options.session.getOpenProjectContext(result.projectId)
    // This ordered asset-id group is the durable non-destructive representation.
    // Assembly timeline materialization is intentionally deferred to Assembly wiring.
    const changed = db
      .prepare(
        `UPDATE dialogue_scripts SET last_generated_asset_ids = ?, updated_at = ?
         WHERE id = ? AND project_id = ?`
      )
      .run(
        JSON.stringify(result.assetIds),
        new Date().toISOString(),
        result.scriptId,
        result.projectId
      ).changes
    if (changed === 0) {
      this.options.logger.info('Dialogue result assets retained after script deletion', {
        scriptId: result.scriptId,
        assetIds: result.assetIds
      })
    }
  }

  onGenerationCompletion(event: CompletionEvent): void {
    if (event.state !== 'succeeded' || !event.ownerId || !event.resultAssetId) return
    const { db } = this.options.session.getOpenProjectContext(event.projectId)
    const rows = event.batchId
      ? db
          .prepare(
            `SELECT * FROM generation_jobs WHERE batch_id = ?
             ORDER BY created_at, rowid`
          )
          .all<GenerationJobCompletionRow>(event.batchId)
      : [
          {
            state: event.state,
            owner_type: event.ownerType,
            owner_id: event.ownerId,
            result_asset_id: event.resultAssetId
          }
        ]
    if (
      rows.length === 0 ||
      rows.some(
        (candidate) =>
          candidate.state !== 'succeeded' ||
          candidate.owner_type !== 'dialogue' ||
          candidate.owner_id !== event.ownerId ||
          !candidate.result_asset_id
      )
    ) {
      return
    }
    this.onDialogueResult({
      projectId: event.projectId,
      scriptId: event.ownerId,
      assetIds: rows.map(({ result_asset_id }) => result_asset_id as string)
    })
  }

  private resolveRevision(
    db: Database,
    projectId: string,
    line: LineRow,
    revisionId: string
  ): ResolvedLine {
    const revision = db
      .prepare(
        `SELECT vr.id, vr.provider_voice_id, vr.source_audio_revision_ids,
          ar.id AS preview_audio_revision_id
         FROM voice_revisions vr
         JOIN voice_profiles vp ON vp.id = vr.voice_id
         LEFT JOIN assets a ON a.id = vr.preview_asset_id
         LEFT JOIN asset_revisions ar ON ar.id = a.active_revision_id
         WHERE vr.id = ? AND vp.project_id = ?`
      )
      .get<RevisionRow>(revisionId, projectId)
    if (!revision) throw new AppError('NOT_FOUND', `Voice revision ${revisionId} was not found`)
    return {
      ...line,
      voiceRevisionId: revision.id,
      providerVoiceId: revision.provider_voice_id,
      audioRevisionId:
        parseStringArray(revision.source_audio_revision_ids)[0] ??
        revision.preview_audio_revision_id
    }
  }

  private request(input: {
    projectId: string
    script: ScriptRow
    familyId: string
    endpointId: string
    capability: string
    providerInput: Record<string, unknown>
    uploads: SubmitGenerationRequest['uploads']
    effectivePrompt: string
    referenceRevisionIds: string[]
    displayName: string
  }): SubmitGenerationRequest {
    return {
      projectId: input.projectId,
      ownerType: 'dialogue',
      ownerId: input.script.id,
      mediaKind: 'audio',
      familyId: input.familyId,
      endpointId: input.endpointId,
      capability: input.capability,
      providerInput: input.providerInput,
      uploads: input.uploads,
      provenance: {
        promptLayers: [],
        effectivePrompt: input.effectivePrompt,
        referenceRevisionIds: input.referenceRevisionIds,
        normalizedSettings: {}
      },
      displayName: input.displayName,
      attachToSlot: false
    }
  }

  private directedText(text: string, direction: string | null): string {
    return direction?.trim() ? `[${direction.trim()}] ${text.trim()}` : text.trim()
  }

  private lineList(all: LineRow[], selected: Array<Pick<LineRow, 'id'>>): string {
    const ids = new Set(selected.map(({ id }) => id))
    return all
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => ids.has(line.id))
      .map(({ line, index }) => `line ${index + 1} (${line.id})`)
      .join(', ')
  }
}
