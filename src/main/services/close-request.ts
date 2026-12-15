import { randomUUID } from 'node:crypto'

/** Request tokens bind a renderer acknowledgement to one outstanding window close. */
export class CloseRequestService {
  private readonly requests = new Map<string, (saved: boolean) => void>()

  request(complete: (saved: boolean) => void): string {
    const id = randomUUID()
    this.requests.set(id, complete)
    return id
  }

  resolve(id: string, saved: boolean): void {
    const complete = this.requests.get(id)
    if (!complete) return
    this.requests.delete(id)
    complete(saved)
  }
}
