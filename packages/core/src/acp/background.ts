import { type Connection, failure, type Response } from './connection'

export { backgroundCommandTitle } from './background-title'

export type BackgroundTask = {
  id: string
  title: string
  toolCallId?: string
  canStop: boolean
}

// Background work outlives a prompt. Keep its snapshot independent of session/push
// and state_update, which mark foreground turn boundaries in the two ACP versions.
export class BackgroundTasks {
  private tasks: BackgroundTask[] = []

  constructor(
    private client: Connection,
    private sessionId: string,
    private stopTask: (task: BackgroundTask) => Promise<boolean>
  ) {}

  get current(): readonly BackgroundTask[] {
    return this.tasks
  }

  replace(tasks: BackgroundTask[]) {
    if (JSON.stringify(tasks) === JSON.stringify(this.tasks)) return
    this.tasks = tasks
    void this.client.notify('_session/background', { sessionId: this.sessionId, tasks })
  }

  async stop(id: unknown): Promise<Response> {
    if (typeof id !== 'string' || !id) return failure(-32602, 'Missing task ID')
    const task = this.tasks.find(task => task.id === id)
    if (!task?.canStop) return failure(-32000, 'Task unavailable or cannot be stopped')
    try {
      if (await this.stopTask(task)) return { result: {} }
    } catch {
      console.error('ACP background task stop failed')
    }
    return failure(-32000, 'Could not stop background task')
  }
}
