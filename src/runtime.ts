import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { dws, program, resolveIdentity, type DingtalkUser } from './commands.ts'
import type { TodoConfig } from './config.ts'
import { Analyst } from './agent.ts'
import { analysisPrompt, parseUnderstood, pollSelfChat, understand as understandMessage, watchMentions, type Loops, type MessageContext, type Understood } from './loops.ts'
import { pushRecent, Store, type RecentItem, type TodoState } from './state.ts'
import { StatusBoard, type Snapshot } from './status.ts'
import { PREFIX, PRIORITY, summarize } from './text.ts'

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Rejects as soon as `signal` aborts, so a stopped listener does not wait for an in-flight analysis. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('stopped'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { signal.removeEventListener('abort', onAbort); reject(new Error('stopped')) }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

/** Owns the dws identity, the persisted state, the status board and the two listeners. */
export class Runtime implements Loops {
  readonly config: TodoConfig
  readonly status = new StatusBoard()
  readonly state: TodoState
  private readonly store: Store
  private readonly analyst: Analyst
  private readonly controller = new AbortController()
  private currentUser?: DingtalkUser
  private readonly userReady: Promise<DingtalkUser>
  private resolveUser!: (user: DingtalkUser) => void
  private loops: Promise<unknown> = Promise.resolve()
  private saveTimer: NodeJS.Timeout | undefined
  private stopped = false

  private readonly ctx: Context

  constructor(ctx: Context, config: TodoConfig) {
    this.ctx = ctx
    this.config = config
    this.store = new Store(config.stateDir)
    this.analyst = new Analyst(ctx, config.stateDir)
    this.state = this.store.read()
    this.userReady = new Promise((resolve) => { this.resolveUser = resolve })
  }

  get signal(): AbortSignal { return this.controller.signal }
  get llm(): LlmRuntime { return this.ctx.llm }
  get program(): string { return program(this.config.cli) }

  async start(): Promise<void> {
    void this.resolveIdentity()
    this.loops = Promise.allSettled([watchMentions(this), pollSelfChat(this)])
    await Promise.race([this.userReady, delay(3000)])
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = undefined }
    this.controller.abort()
    this.store.write(this.state)
    await this.loops.catch(() => {})
    this.status.stop()
  }

  user(): DingtalkUser {
    if (!this.currentUser) throw new Error('dws 身份尚未就绪')
    return this.currentUser
  }

  awaitUser(): Promise<DingtalkUser> { return this.userReady }

  touch(): void {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => { this.saveTimer = undefined; this.store.write(this.state) }, 500)
    this.saveTimer.unref?.()
  }

  snapshot(): Snapshot {
    return this.status.snapshot({ program: this.program, stateDir: this.config.stateDir, recent: this.state.recent })
  }

  summary(): string {
    return this.currentUser
      ? `已登录 ${this.currentUser.name}（${this.currentUser.userId}）；状态页 /dsh-dingtalk-todo`
      : `等待 dws 身份${this.status.problem ? `：${this.status.problem}` : ''}`
  }

  /**
   * Analysis goes through the plugin's own agent Session first, so the message is read by the full agent (its prompt,
   * model and tools). If the Session cannot answer in time—or the agent runtime is unavailable—the plain LLM path keeps
   * the promise that every message still becomes a todo.
   */
  understand(input: MessageContext, signal: AbortSignal): Promise<Understood> {
    const fallback = (): Promise<Understood> => understandMessage(this.llm, { provider: this.config.provider, model: this.config.model }, input, signal)
    const understood = this.analyst.analyze(analysisPrompt(input)).then(raw => parseUnderstood(raw, input))
    return abortable(understood, signal).catch(fallback)
  }

  async archive(understood: Understood, source: 'at' | 'self', note: string, signal: AbortSignal): Promise<void> {
    const self = this.user()
    const title = PREFIX[understood.category] + summarize(understood.title, 30)
    try {
      const created = await dws<{ result?: { taskId?: string } }>(this.program,
        ['todo', 'task', 'create', '--title', title, '--executors', self.userId, '--priority', PRIORITY[understood.category]], signal)
      const taskId = created.result?.taskId
      if (!taskId) throw new Error('dws todo task create 没有返回 taskId')
      const detail = [understood.detail, note].filter(Boolean).join('\n\n')
      await dws(this.program, ['todo', 'comment', 'add', '--task-id', taskId, '--content', detail], signal)
      this.record({ at: new Date().toISOString(), source, category: understood.category, title, taskId, ok: true })
    } catch (error) {
      this.record({ at: new Date().toISOString(), source, category: understood.category, title, ok: false, error: messageOf(error) })
      throw error
    }
  }

  private record(item: RecentItem): void {
    this.state.recent = pushRecent(this.state.recent, item)
    this.touch()
  }

  private async resolveIdentity(): Promise<void> {
    while (!this.signal.aborted) {
      try {
        const user = await resolveIdentity(this.program, this.signal)
        this.currentUser = user
        this.status.identity = user
        this.status.problem = undefined
        this.resolveUser(user)
        return
      } catch (error) {
        this.status.problem = messageOf(error)
        this.status.set('at', 'paused', '等待 dws 身份')
        this.status.set('self', 'paused', '等待 dws 身份')
        await delay(15_000, undefined, { signal: this.signal }).catch(() => {})
      }
    }
  }
}
