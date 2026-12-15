import { z } from 'zod'
import { projectCommandSchema, projectSnapshotSchema } from '../../domain/hierarchy'
import { projectSummarySchema, trashEntrySchema } from '../../domain/project'

const editorDocumentSummarySchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  scopeType: z.enum(['film', 'act', 'custom']),
  scopeId: z.string().nullable(),
  revision: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime()
})

const timelineNameSchema = z.string().trim().min(1).max(120)
const projectCommandBatchSchema = z.array(projectCommandSchema).min(1).max(1000)
const saveEditorDocumentInputSchema = z.object({
  projectId: z.string().uuid(),
  documentId: z.string().uuid(),
  body: z.string().max(50_000_000),
  expectedRevision: z.number().int().positive()
})

export const projectsChannels = {
  // Projects
  listProjects: {
    input: z.object({}),
    output: z.object({ projects: z.array(projectSummarySchema) })
  },
  createProject: {
    input: z.object({ name: z.string().min(1).max(200) }),
    output: z.object({ project: projectSummarySchema })
  },
  openProject: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ project: projectSummarySchema, snapshot: projectSnapshotSchema })
  },
  getProjectSnapshot: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ snapshot: projectSnapshotSchema })
  },
  projectCommand: {
    input: z.object({ projectId: z.string().uuid(), command: projectCommandSchema }),
    output: z.object({ snapshot: projectSnapshotSchema })
  },
  // All commands validate up front and run in ONE transaction (all-or-nothing).
  // Powers batched undo/redo of storyboard apply and any future bulk edits.
  projectCommandBatch: {
    input: z.object({
      projectId: z.string().uuid(),
      commands: projectCommandBatchSchema
    }),
    output: z.object({ snapshot: projectSnapshotSchema })
  },
  renameProject: {
    input: z.object({ projectId: z.string().uuid(), name: z.string().min(1).max(200) }),
    output: z.object({ project: projectSummarySchema })
  },
  duplicateProject: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ project: projectSummarySchema })
  },
  /** Stills and video poster frames in a project, for picking a card cover.
   *  Works on a project that is NOT open — the grid has no session. */
  listProjectCoverCandidates: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({
      candidates: z.array(
        z.object({
          revisionId: z.string(),
          kind: z.enum(['image', 'video']),
          label: z.string(),
          createdAt: z.string()
        })
      )
    })
  },
  setProjectThumbnailFromRevision: {
    input: z.object({ projectId: z.string().uuid(), revisionId: z.string() }),
    output: z.object({ project: projectSummarySchema })
  },
  /** Opens a file dialog in main; null when the user cancels. */
  setProjectThumbnailFromFile: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ project: projectSummarySchema.nullable() })
  },
  clearProjectThumbnail: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ project: projectSummarySchema })
  },
  /** Hide from the grid without deleting; the directory is untouched. */
  archiveProject: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ project: projectSummarySchema })
  },
  unarchiveProject: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ project: projectSummarySchema })
  },
  exportProjectPackage: {
    input: z.object({ projectId: z.string().uuid(), includeRenders: z.boolean() }),
    output: z.object({ path: z.string().nullable() })
  },
  importProjectPackageDialog: {
    input: z.object({}),
    output: z.object({ project: projectSummarySchema.nullable() })
  },
  importProjectPackagePath: {
    input: z.object({ path: z.string().min(1) }),
    output: z.object({ project: projectSummarySchema })
  },
  moveProjectToTrash: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({})
  },
  listTrash: {
    input: z.object({}),
    output: z.object({ entries: z.array(trashEntrySchema) })
  },
  restoreProject: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ project: projectSummarySchema })
  },
  permanentlyDeleteProject: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({})
  },
  revealProject: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({})
  },
  listEditorDocuments: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ documents: z.array(editorDocumentSummarySchema) })
  },
  createEditorDocument: {
    input: z.object({
      projectId: z.string().uuid(),
      name: timelineNameSchema,
      body: z.string().max(50_000_000),
      scopeType: z.enum(['film', 'custom'])
    }),
    output: z.object({ documentId: z.string().uuid(), revision: z.number().int().positive() })
  },
  renameEditorDocument: {
    input: z.object({
      projectId: z.string().uuid(),
      documentId: z.string().uuid(),
      name: timelineNameSchema
    }),
    output: editorDocumentSummarySchema
  },
  deleteEditorDocument: {
    input: z.object({ projectId: z.string().uuid(), documentId: z.string().uuid() }),
    output: z.object({})
  },
  getEditorDocumentById: {
    input: z.object({ projectId: z.string().uuid(), documentId: z.string().uuid() }),
    output: z.object({ body: z.string(), revision: z.number().int().positive() })
  },
  saveEditorDocumentById: {
    input: saveEditorDocumentInputSchema,
    output: z.object({ revision: z.number().int().positive() })
  },
  saveEditorDocumentWithProjectCommandBatch: {
    input: saveEditorDocumentInputSchema.extend({ commands: projectCommandBatchSchema }),
    output: z.object({
      revision: z.number().int().positive(),
      snapshot: projectSnapshotSchema
    })
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
