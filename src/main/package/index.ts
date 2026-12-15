import type { Database } from '../db/driver'
import type { PathAuthorizer } from '../ipc/path-authorization'
import type { Logger } from '../services/logger'
import type { ProjectService } from '../services/projects'
import type { WorkspacePaths } from '../services/workspace'
import { exportPackage, type ExportPackageOptions } from './export'
import { importPackage, type StatfsFunction } from './import'

export interface PackageServiceOptions {
  workspace: WorkspacePaths
  db: Database
  projects: ProjectService
  pathAuthorizer: PathAuthorizer
  logger: Logger
  licensesPath: string
  appVersion: string
  uuid?: () => string
  statfs?: StatfsFunction
}

export class PackageService {
  constructor(private readonly options: PackageServiceOptions) {}

  exportPackage(projectId: string, opts: ExportPackageOptions): Promise<string> {
    return exportPackage(
      {
        projects: this.options.projects,
        licensesPath: this.options.licensesPath,
        appVersion: this.options.appVersion,
        logger: this.options.logger
      },
      projectId,
      opts
    )
  }

  importPackage(zipPath: string) {
    return importPackage(
      {
        workspace: this.options.workspace,
        db: this.options.db,
        pathAuthorizer: this.options.pathAuthorizer,
        logger: this.options.logger,
        ...(this.options.uuid ? { uuid: this.options.uuid } : {}),
        ...(this.options.statfs ? { statfs: this.options.statfs } : {})
      },
      zipPath
    )
  }
}
