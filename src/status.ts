import type { DingtalkUser } from './commands.ts'
import type { RecentItem } from './state.ts'

export type ListenerState = 'starting' | 'running' | 'paused' | 'error'

export interface ListenerStatus {
  state: ListenerState
  detail: string
  at?: string
}

export interface Snapshot {
  running: boolean
  problem?: string
  identity?: { name: string; userId: string }
  program: string
  stateDir: string
  listeners: { at: ListenerStatus; self: ListenerStatus }
  recent: RecentItem[]
}

/** The tiny status board the status page renders: whether the loops run and what each listener is doing. */
export class StatusBoard {
  identity?: DingtalkUser
  problem?: string
  private stopped = false
  private readonly listeners = {
    at: { state: 'starting', detail: '等待启动' } as ListenerStatus,
    self: { state: 'starting', detail: '等待启动' } as ListenerStatus,
  }

  set(which: 'at' | 'self', state: ListenerState, detail: string): void {
    this.listeners[which] = { state, detail, at: new Date().toISOString() }
  }

  stop(): void { this.stopped = true }

  snapshot(input: { program: string; stateDir: string; recent: RecentItem[] }): Snapshot {
    return {
      running: !this.stopped && this.identity !== undefined,
      ...(this.problem ? { problem: this.problem } : {}),
      ...(this.identity ? { identity: { name: this.identity.name, userId: this.identity.userId } } : {}),
      program: input.program,
      stateDir: input.stateDir,
      listeners: { at: { ...this.listeners.at }, self: { ...this.listeners.self } },
      recent: input.recent,
    }
  }
}
