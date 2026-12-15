import type { ContentImportSummary } from '@shared/content-package/manifest'
import { AppError } from '@shared/ipc/envelope'
import type { Logger } from '../services/logger'
import type { ProjectSessionService } from '../services/project-session'
import type { ProjectService } from '../services/projects'
import { exportActPackage, exportLibraryPackage } from './content-export'
import { importContentPackage } from './content-import'

// Act/library content packages (.falmmact/.falmmlib) — always operate on the
// OPEN project session; the storyboard board and Library the user is looking
// at are exactly what travels.

export interface ContentPackageServiceOptions {
  session: ProjectSessionService
  projects: ProjectService
  workspaceRoot: string
  appVersion: string
  logger: Logger
}

export class ContentPackageService {
  constructor(private readonly options: ContentPackageServiceOptions) {}

  exportAct(
    projectId: string,
    storyboardActId: string,
    outputPath: string
  ): Promise<{ path: string; title: string }> {
    const { db, projectPath } = this.options.session.getOpenProjectContext(projectId)
    return exportActPackage(
      {
        db,
        projectPath,
        projectId,
        projectName: this.projectName(projectId),
        appVersion: this.options.appVersion,
        logger: this.options.logger
      },
      storyboardActId,
      outputPath
    )
  }

  exportLibrary(projectId: string, outputPath: string): Promise<{ path: string }> {
    const { db, projectPath } = this.options.session.getOpenProjectContext(projectId)
    return exportLibraryPackage(
      {
        db,
        projectPath,
        projectId,
        projectName: this.projectName(projectId),
        appVersion: this.options.appVersion,
        logger: this.options.logger
      },
      outputPath
    )
  }

  async import(projectId: string, zipPath: string): Promise<ContentImportSummary> {
    const { db, projectPath } = this.options.session.getOpenProjectContext(projectId)
    const summary = await importContentPackage(
      {
        db,
        projectPath,
        projectId,
        workspaceRoot: this.options.workspaceRoot,
        logger: this.options.logger
      },
      zipPath
    )
    // The grid card's counts include what just landed.
    this.options.projects.refreshCounts(projectId, db)
    return summary
  }

  private projectName(projectId: string): string {
    const project = this.options.projects.list().find(({ id }) => id === projectId)
    if (!project) throw new AppError('NOT_FOUND', `Project ${projectId} is not in the project index`)
    return project.name
  }
}
