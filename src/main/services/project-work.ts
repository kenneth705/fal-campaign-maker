import { AppError } from '@shared/ipc/envelope'

/** Keeps the project database open until all accepted direct work has settled. */
export class ProjectWorkService {
  private readonly pending = new Map<string, Set<Promise<unknown>>>()
  private readonly suspended = new Set<string>()

  run<T>(projectId: string, task: () => T | Promise<T>): Promise<T> {
    if (this.suspended.has(projectId)) {
      return Promise.reject(
        new AppError('CONFLICT', 'Project is closing; wait for the current work to finish')
      )
    }
    // Register before starting, so a synchronously spawned child is also drained.
    return this.track(projectId, Promise.resolve().then(task))
  }

  track<T>(projectId: string, promise: Promise<T>): Promise<T> {
    let set = this.pending.get(projectId)
    if (!set) this.pending.set(projectId, (set = new Set()))
    set.add(promise)
    const remove = () => {
      set.delete(promise)
      if (set.size === 0) this.pending.delete(projectId)
    }
    void promise.then(remove, remove)
    return promise
  }

  async drainProject(projectId: string): Promise<void> {
    while (this.pending.get(projectId)?.size) {
      await Promise.allSettled([...this.pending.get(projectId)!])
    }
  }

  async suspendAndDrain(projectId: string): Promise<void> {
    this.suspended.add(projectId)
    await this.drainProject(projectId)
  }

  resume(projectId: string): void {
    this.suspended.delete(projectId)
  }
}
