import type { Migration } from '../migrations'
import { initGlobalDatabase } from './0001-init'
import { addCatalogFamilyKey } from './0002-catalog-key'
import { addFamilyPromptGuide } from './0003-family-prompt-guide'
import { addProjectArchive } from './0004-project-archive'
import { addCustomLoraConfig } from './0005-custom-lora'
import { addProductionBudget } from './0006-production-budget'
import { addBrandLibrary } from './0007-brand-library'

export const globalMigrations: Migration[] = [
  initGlobalDatabase,
  addCatalogFamilyKey,
  addFamilyPromptGuide,
  addProjectArchive,
  addCustomLoraConfig,
  addProductionBudget,
  addBrandLibrary
]
