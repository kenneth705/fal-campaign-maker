import type { Migration } from '../migrations'

export const storyboardPromptDocumentsMigration: Migration = {
  version: 10,
  name: 'storyboard-prompt-documents',
  destructive: false,
  up(db) {
    // Mention-document versions of the plain-text prompts. NULL means the
    // clip predates mentions (or came straight from the LLM) — readers fall
    // back to wrapping the plain text in a single text node.
    db.exec(`
      ALTER TABLE storyboard_clips ADD COLUMN video_prompt_document TEXT NULL;
      ALTER TABLE storyboard_clips ADD COLUMN image_prompt_document TEXT NULL;
    `)
  }
}
