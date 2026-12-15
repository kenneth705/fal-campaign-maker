import type { Migration } from '../migrations'
import { initProjectDatabase } from './0001-init'
import { generationQueueProjectMigration } from './0002-generation-queue'
import { audioPlacementsMigration } from './0003-audio-placements'
import { voicePreviewAssetsMigration } from './0004-voice-preview-assets'
import { editorDocumentRevisionsMigration } from './0005-editor-document-revisions'
import { assemblyBindingsMigration } from './0006-assembly-bindings'
import { dialogueGenerationMigration } from './0007-dialogue-generation'
import { storyboardMigration } from './0008-storyboard'
import { storyboardPlanningMigration } from './0009-storyboard-planning'
import { storyboardPromptDocumentsMigration } from './0010-storyboard-prompt-documents'
import { storyboardImageFamilyMigration } from './0011-storyboard-image-family'
import { storyboardDialogueVideoFamilyMigration } from './0012-storyboard-dialogue-video-family'
import { voiceCloneArtifactsMigration } from './0013-voice-clone-artifacts'
import { namedEditorTimelinesMigration } from './0014-named-editor-timelines'
import { dropEditorDocumentJsonMigration } from './0015-drop-editor-document-json'
import { scopedTimelinesMigration } from './0016-scoped-timelines'
import { narrationSessionsMigration } from './0017-narration-sessions'
import { revisionLineageMigration } from './0018-revision-lineage'
import { audioDisassemblyMigration } from './0019-audio-disassembly'
import { entityColorMigration } from './0020-entity-color'
import { audioRedubMigration } from './0021-audio-redub'
import { audioRedubEngineMigration } from './0022-audio-redub-engine'
import { clipConfirmationsMigration } from './0023-clip-confirmations'
import { generationJobOrderMigration } from './0024-generation-job-order'
import { audioDenoiseMigration } from './0025-audio-denoise'
import { audioDenoiseFkActionsMigration } from './0026-audio-denoise-fk-actions'
import { identityQcMigration } from './0027-identity-qc'
import { onboardingMigration } from './0028-onboarding'
import { imageJudgementsMigration } from './0029-image-judgements'
import { sceneCardsMigration } from './0030-scene-cards'
import { judgeRubricTurnaroundMigration } from './0031-judge-rubric-turnaround'
import { filmTargetMigration } from './0032-film-target'
import { clipMonologueMigration } from './0033-clip-monologue'
import { onboardingPropsStageMigration } from './0034-onboarding-props-stage'

import { productionOperationsMigration } from './0035-production-operations'

import { storyboardRecoveryMigration } from './0036-storyboard-recovery'

import { productionPreferencesMigration } from './0037-production-preferences'

import { floorplanLayoutMigration } from './0038-floorplan-layout'

import { visualIdentityMigration } from './0039-visual-identity'
import { clipQcMigration } from './0040-clip-qc'
import { campaignMigration } from './0041-campaign'
import { campaignAssetsMigration } from './0042-campaign-assets'
import { campaignQcMigration } from './0043-campaign-qc'
import { campaignAssetRemovalsMigration } from './0044-campaign-asset-removals'

export const projectMigrations: Migration[] = [
  initProjectDatabase,
  generationQueueProjectMigration,
  audioPlacementsMigration,
  voicePreviewAssetsMigration,
  editorDocumentRevisionsMigration,
  assemblyBindingsMigration,
  dialogueGenerationMigration,
  storyboardMigration,
  storyboardPlanningMigration,
  storyboardPromptDocumentsMigration,
  storyboardImageFamilyMigration,
  storyboardDialogueVideoFamilyMigration,
  voiceCloneArtifactsMigration,
  namedEditorTimelinesMigration,
  dropEditorDocumentJsonMigration,
  scopedTimelinesMigration,
  narrationSessionsMigration,
  revisionLineageMigration,
  audioDisassemblyMigration,
  entityColorMigration,
  audioRedubMigration,
  audioRedubEngineMigration,
  clipConfirmationsMigration,
  generationJobOrderMigration,
  audioDenoiseMigration,
  audioDenoiseFkActionsMigration,
  identityQcMigration,
  onboardingMigration,
  imageJudgementsMigration,
  sceneCardsMigration,
  judgeRubricTurnaroundMigration,
  filmTargetMigration,
  clipMonologueMigration,
  onboardingPropsStageMigration,
  productionOperationsMigration,
  storyboardRecoveryMigration,
  productionPreferencesMigration,
  floorplanLayoutMigration,
  visualIdentityMigration,
  clipQcMigration,
  campaignMigration,
  campaignAssetsMigration,
  campaignQcMigration,
  campaignAssetRemovalsMigration
]
