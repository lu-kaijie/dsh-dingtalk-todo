import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Category } from './text.ts'

/** One archived message, shown on the status page (the newest 20 are kept). */
export interface RecentItem {
  at: string
  source: 'at' | 'self'
  category: Category
  title: string
  ok: boolean
  taskId?: string
  error?: string
  /** Set when the analysis judged the message unrelated and no todo was created. */
  status?: 'created' | 'skipped'
  reason?: string
}

export interface TodoState {
  /** @-mention event ids already handled. */
  atSeen: Record<string, true>
  /** Message ids already handled, so the @我 and @所有人 streams never archive one message twice. */
  msgSeen: Record<string, true>
  /** Last self-chat createTime already polled (DingTalk's `yyyy-MM-dd HH:mm:ss`). */
  selfCursor: string
  /** Self-chat message ids already handled. */
  selfSeen: Record<string, true>
  /** Senders already classified as bots (true) or people (false), so each name is looked up once. */
  bots: Record<string, boolean>
  /** Bot names per group (open conversation id), so a group's bot list is fetched once. */
  groupBots: Record<string, string[]>
  recent: RecentItem[]
}

export const emptyState = (): TodoState => ({ atSeen: {}, msgSeen: {}, selfCursor: '', selfSeen: {}, bots: {}, groupBots: {}, recent: [] })

function prune(record: Record<string, true>, limit: number): Record<string, true> {
  const entries = Object.entries(record)
  return entries.length <= limit ? record : Object.fromEntries(entries.slice(entries.length - limit))
}

/** Keeps only the newest `limit` ids so deduplication stays bounded. */
export const pruneSeen = (record: Record<string, true>, limit = 2000): Record<string, true> => prune(record, limit)

/** Keeps only the newest 20 items. */
export const pushRecent = (list: RecentItem[], item: RecentItem): RecentItem[] => [...list, item].slice(-20)

/** Persists the cursor, deduplication and recent-item state as one JSON document. */
export class Store {
  private readonly file: string
  constructor(dir: string) { this.file = join(dir, 'state.json') }
  read(): TodoState {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<TodoState>
      return { ...emptyState(), ...parsed }
    } catch { return emptyState() }
  }
  write(state: TodoState): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.${process.pid}.tmp`
      writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`)
      renameSync(tmp, this.file)
    } catch { /* The in-memory state still drives the status page; the next write retries. */ }
  }
}
