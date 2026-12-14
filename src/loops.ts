/**
 * The two DingTalk listeners: a live `user_im_message_receive_at` stream (messages that @-mention the operator) and a
 * self-chat poll (messages the operator sends to themselves). Each message is understood by an LLM, categorized as a
 * task, a notice or a memo, and archived into one private, categorized todo through the personal-identity `dws` CLI.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { dws, resolveBots, resolveGroupBots, type DingtalkUser } from './commands.ts'
import type { TodoConfig } from './config.ts'
import type { StatusBoard } from './status.ts'
import type { TodoState } from './state.ts'
import { PREFIX, PRIORITY, summarize, type Category } from './text.ts'

/** What the listeners need from the runtime; keeps this module free of a runtime import cycle. */
export interface Loops {
  readonly config: TodoConfig
  readonly signal: AbortSignal
  readonly status: StatusBoard
  readonly state: TodoState
  readonly program: string
  touch(): void
  awaitUser(): Promise<DingtalkUser>
  user(): DingtalkUser
  understand(input: MessageContext, signal: AbortSignal): Promise<Understood>
  archive(understood: Understood, source: 'at' | 'self', note: string, signal: AbortSignal): Promise<void>
  /** Records an unrelated message on the panel without creating a todo. */
  skip(understood: Understood, source: 'at' | 'self', note: string): void
}

export interface MessageContext {
  source: 'at' | 'self'
  /** A group message that @s everyone rather than the operator alone. */
  all?: boolean
  sender: string
  time: string
  text: string
  /** The quoted message plus everything it in turn quotes, oldest first. */
  quoteChain?: string[]
  forward?: string[]
  /** Messages around this one, chronological; the model ignores the ones that are irrelevant. */
  nearby?: string[]
}

export interface Understood {
  /** Whether the message actually concerns the operator; an unrelated broadcast creates no todo. */
  relevant: boolean
  category: Category
  title: string
  detail: string
  reason?: string
}

const UNDERSTAND_SYSTEM = `你是钉钉个人助理的分诊器。先判断这条消息与用户本人有没有关系，再判断要用户干什么。

相关性（relevant）：
- true：明确点名要求用户本人处理、答复、确认、准备、提交；或直接涉及用户本人负责的事、他参与的项目、他发起的请求。
- false：@所有人 的例行通知、公告、播报、报表；别人之间的讨论或安排；群里的闲聊；机器人/系统播报；用户只是被抄送。
- 只有明确符合 false 的描述时才判 false；实在拿不准、看不出是否点名要求你时，按 true 处理，宁可多记一条，也不要漏掉真待办。

有关时（relevant 为 true），按内容归入三类之一：
- todo（待办）：需要用户本人去做、处理、跟进、答复、准备、提交的事。
- notice（通知）：不需要用户动手，主要是知会、同步、公告、别人的安排或信息。
- memo（备忘）：不需要行动但值得留存的信息、资料、链接、记录（尤其用户发给自己的内容）。

只输出一行 JSON，不要代码块、不要解释。有关时：
{"relevant":true,"category":"todo","title":"不超过30字，具体说明要做什么","description":"前因后果：谁、在哪、要求什么、背景/为什么"}
无关时：
{"relevant":false,"category":"notice","reason":"一句话说明为什么与用户无关"}

规则：
- title 不带【】前缀，也不写"待办/通知/备忘"字样。
- 消息没有文字（图片/文件）时，按上下文写标题，如"收到一张图片：<描述>"。
- 引用链是本条回复的原文（一路往上，可能含合并转发的多条），附近几条消息是同一会话里本条前后的内容：两者都只是上下文。
- 上下文与本条对不上号时（闲聊、别人的事、时间对不上、明显不是这件事），**当作不存在**：不要据此改写标题，不要把其中的任务安到本条头上，也不要凭空补充背景。
- 按语义判断，不要依赖关键词。`

export function promptFor(input: MessageContext): string {
  const lines = [
    `来源: ${input.source === 'self' ? '用户发给自己' : input.all ? '群聊里 @所有人（也算 @我）' : '群聊里 @我'}`,
    `发送人: ${input.sender}`,
    input.time ? `时间: ${input.time}` : '',
    input.quoteChain?.length ? `引用链（本条回复的原文，一路往上，可能含合并转发的多条）:\n${input.quoteChain.map((line, index) => `${index + 1}. ${line}`).join('\n')}` : '',
    input.forward?.length ? `转发的消息:\n${input.forward.map((line, index) => `${index + 1}. ${line}`).join('\n')}` : '',
    input.nearby?.length ? `附近几条消息（仅作上下文，无关则忽略）:\n${input.nearby.map((line, index) => `${index + 1}. ${line}`).join('\n')}` : '',
    `正文: ${input.text || '(无文字内容)'}`,
  ]
  return lines.filter(Boolean).join('\n')
}

const UnderstoodSchema = z.object({
  relevant: z.boolean().optional(),
  category: z.enum(['todo', 'notice', 'memo']),
  title: z.string().optional(),
  description: z.string().optional(),
  reason: z.string().optional(),
})

/** Reads the model's one-line JSON answer; an unusable answer falls back to the raw message so nothing is lost. */
/** Parses the last balanced {...} in the text, so tool chatter or a preamble around the JSON is tolerated. */
function lastJsonObject(raw: string): string | undefined {
  for (let end = raw.lastIndexOf('}'); end > 0; end = raw.lastIndexOf('}', end - 1)) {
    let depth = 0
    for (let start = end; start >= 0; start -= 1) {
      const char = raw[start]
      if (char === '}') depth += 1
      else if (char === '{') {
        depth -= 1
        if (depth === 0) return raw.slice(start, end + 1)
      }
    }
  }
  return undefined
}

export function parseUnderstood(raw: string, input: MessageContext): Understood {
  const candidate = lastJsonObject(raw)
  if (candidate) {
    try {
      const parsed = UnderstoodSchema.safeParse(JSON.parse(candidate))
      if (parsed.success) {
        return {
          relevant: parsed.data.relevant !== false,
          category: parsed.data.category,
          title: parsed.data.title?.trim() || summarize(input.text),
          detail: parsed.data.description?.trim() || input.text,
          reason: parsed.data.reason?.trim() || undefined,
        }
      }
    } catch { /* fall through to the safe fallback */ }
  }
  return { relevant: true, category: input.source === 'self' ? 'memo' : 'todo', title: summarize(input.text), detail: input.text }
}

/** The prompt an agent Session gets: the same instructions the plain LLM path uses, plus a no-tool reminder. */
export function analysisPrompt(input: MessageContext): string {
  return `${UNDERSTAND_SYSTEM}\n\n你可以按需使用工具查证或补信息；查完必须用一行 JSON 收尾，不要解释、不要代码块。\n\n${promptFor(input)}`
}

/** One analysis call; the runtime owns the retry policy so a failure never silently downgrades to another model. */
async function attempt(rt: Loops, input: MessageContext, signal: AbortSignal): Promise<Understood> {
  return rt.understand(input, signal)
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Rejects as soon as `signal` aborts, so a listener parked on the identity wait still stops promptly. */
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

function consumerRetry(previous: number | undefined, ranMs: number): number {
  return ranMs >= 60_000 ? 1000 : Math.min((previous ?? 1000) * 2, 60_000)
}

// --- @-mention stream ---

const AtMentionEventSchema = z.object({
  event_id: z.string(),
  event_type: z.string().optional(),
  message_id: z.string().optional(),
  conversation_id: z.string().optional(),
  content: z.string().default(''),
  sender: z.string().optional(),
  sender_open_dingtalk_id: z.string().optional(),
  create_time: z.string().optional(),
  quoted_message: z.unknown().optional(),
  forward_messages: z.array(z.unknown()).optional(),
}).passthrough()
type AtMentionEvent = z.infer<typeof AtMentionEventSchema>

function quotedText(quoted: unknown): string {
  if (typeof quoted === 'string') return quoted
  if (quoted && typeof quoted === 'object') {
    const record = quoted as Record<string, unknown>
    for (const key of ['content', 'text', 'title', 'description']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  }
  return ''
}

const QUOTE_KEYS = ['quotedMessage', 'quoted_message', 'quoted', 'replyMessage', 'reply_message', 'referenceMessage', 'reference', 'content', 'text', 'body', 'data']
const FORWARD_KEYS = ['forwardMessages', 'forward_messages', 'messages', 'items', 'list']

/** Walks the quoted-message chain (and merged-forward payloads) so the model sees what the reply is about. */
export function quoteChainOf(quoted: unknown, depth = 0, seen = new WeakSet<object>(), out: string[] = []): string[] {
  if (!quoted || depth > 5 || out.length >= 20) return out
  if (typeof quoted === 'string') { const text = quoted.trim(); if (text) out.push(text.slice(0, 400)); return out }
  if (typeof quoted !== 'object') return out
  if (seen.has(quoted)) return out
  seen.add(quoted)
  const record = quoted as Record<string, unknown>
  const text = quotedText(record)
  if (text) {
    const sender = [record.sender, record.senderName, record.sender_name].find(value => typeof value === 'string' && value.trim()) as string | undefined
    const time = [record.createTime, record.create_time].find(value => typeof value === 'string' && value.trim()) as string | undefined
    const head = [time, sender].filter(Boolean).join(' ')
    const line = head ? `${head}：${text}` : text
    if (!out.includes(line)) out.push(line.slice(0, 400))
  }
  for (const key of FORWARD_KEYS) {
    const nested = record[key]
    if (Array.isArray(nested)) for (const item of nested) quoteChainOf(item, depth + 1, seen, out)
  }
  for (const key of QUOTE_KEYS) {
    const nested = record[key]
    if (nested && typeof nested === 'object') quoteChainOf(nested, depth + 1, seen, out)
  }
  return out
}

function forwardTexts(forward: unknown[] | undefined): string[] {
  if (!forward?.length) return []
  return forward.map(item => quotedText(item)).filter(text => text.length > 0)
}

/** Group messages that reach the operator through @所有人 instead of a personal @. */
const ALL_MENTION = /@所有人|@全体成员|@all\b/i

/** Whether the configured ignore list covers this sender: exact match, or the sender name contains an entry. */
export function ignoredSender(senders: readonly string[], sender: string): boolean {
  const value = sender.trim().toLowerCase()
  if (!value) return false
  return senders.some(item => {
    const name = item.trim().toLowerCase()
    return name.length > 0 && (value === name || value.includes(name))
  })
}

/** Whether any bot with that name is the sender: exact, or the sender carries the bot name with a suffix. */
export function botMatch(sender: string, bots: readonly { name: string }[]): boolean {
  const value = sender.trim()
  if (!value) return false
  return bots.some(bot => {
    const name = bot.name.trim()
    return name.length > 0 && (value === name || value.includes(name))
  })
}

/** The bot names of one group, fetched once per conversation and cached in the state file. */
async function groupBotNames(rt: Loops, conversationId: string): Promise<string[]> {
  if (!conversationId.trim()) return []
  const cached = rt.state.groupBots[conversationId]
  if (cached) return cached
  let names: string[] = []
  try { names = await resolveGroupBots(rt.program, conversationId, rt.signal) }
  catch { return [] }
  rt.state.groupBots = { ...rt.state.groupBots, [conversationId]: names }
  rt.touch()
  return names
}

/** Classifies a sender as a bot once per name (cached in the state file); lookup failures keep the message. */
async function botSender(rt: Loops, sender: string, conversationId?: string): Promise<boolean> {
  if (!rt.config.ignoreBots || !sender.trim()) return false
  if (ignoredSender(rt.config.allowSenders, sender)) return false
  if (conversationId) {
    const groupBots = await groupBotNames(rt, conversationId)
    if (botMatch(sender, groupBots.map(name => ({ name })))) {
      rt.state.bots = { ...rt.state.bots, [sender]: true }
      rt.touch()
      return true
    }
  }
  const cached = rt.state.bots[sender]
  if (cached !== undefined) return cached
  let isBot = false
  try { isBot = botMatch(sender, await resolveBots(rt.program, sender, rt.signal)) }
  catch { return false }
  rt.state.bots = { ...rt.state.bots, [sender]: isBot }
  rt.touch()
  return isBot
}

/** Whether an event from the two streams is an @ of the operator: a personal @, or @所有人 in the all-members stream. */
export function wantedMention(event: { event_type?: string; content: string }): boolean {
  return event.event_type !== 'user_im_message_receive_group_all' || ALL_MENTION.test(event.content)
}

const NEARBY_LIMIT = 5

/** Reads messages immediately before/after one, so the model can see the thread. Best effort: never fails the archive. */
async function nearbyMessages(rt: Loops, conversationId: string | undefined, time: string | undefined, currentId: string | undefined, limit = NEARBY_LIMIT): Promise<string[]> {
  if (!conversationId || !time) return []
  const read = async (direction: 'older' | 'newer'): Promise<string[]> => {
    try {
      const page = await dws<z.infer<typeof SelfChatPageSchema>>(rt.program,
        ['chat', 'message', 'list', '--group', conversationId, '--time', time, '--direction', direction, '--limit', String(limit)])
      return (page.result?.messages ?? []).flatMap((raw) => {
        const parsed = SelfMessageSchema.safeParse(raw)
        if (!parsed.success || parsed.data.openMessageId === currentId || !parsed.data.content?.trim()) return []
        const at = parsed.data.createTime ?? ''
        const sender = parsed.data.sender ?? ''
        return [`${at}${sender ? ` ${sender}` : ''}：${parsed.data.content.trim().slice(0, 120)}`]
      })
    } catch {
      return []
    }
  }
  const older = (await read('older')).reverse()
  const newer = await read('newer')
  return [...older, ...newer]
}

function atMentionNote(event: AtMentionEvent): string {
  const sender = event.sender || event.sender_open_dingtalk_id || '未知'
  const parts = [`来自 ${sender} ${event.event_type === 'user_im_message_receive_group_all' ? '@所有人' : '@我'}`]
  if (event.create_time) parts.push(`时间: ${event.create_time}`)
  const quote = quotedText(event.quoted_message)
  if (quote) parts.push(`引用: ${quote}`)
  return parts.join('\n')
}

async function handleAtMention(rt: Loops, event: AtMentionEvent, signal: AbortSignal): Promise<void> {
  const self = rt.user()
  if (event.sender_open_dingtalk_id && event.sender_open_dingtalk_id === self.openDingtalkId) return
  if (rt.state.atSeen[event.event_id]) return
  const key = event.message_id ?? event.event_id
  if (rt.state.msgSeen[key]) return
  // The all-members stream carries every group message; only an actual @所有人 counts as an @ of the operator.
  const all = event.event_type === 'user_im_message_receive_group_all'
  if (!wantedMention(event)) return
  if (ignoredSender(rt.config.ignoreSenders, event.sender ?? event.sender_open_dingtalk_id ?? '')) return
  if (await botSender(rt, event.sender ?? '', event.conversation_id)) return
  rt.state.atSeen = { ...rt.state.atSeen, [event.event_id]: true }
  rt.state.msgSeen = { ...rt.state.msgSeen, [key]: true }
  rt.touch()
  const input: MessageContext = {
    source: 'at',
    all,
    sender: event.sender || event.sender_open_dingtalk_id || '未知',
    time: event.create_time || '',
    text: event.content,
    quoteChain: quoteChainOf(event.quoted_message),
    forward: forwardTexts(event.forward_messages),
    nearby: await nearbyMessages(rt, event.conversation_id, event.create_time, event.message_id),
  }
  let understood: Understood
  try {
    understood = await attempt(rt, input, signal)
  } catch (error) {
    rt.status.set('at', 'error', `理解失败，原文归档：${messageOf(error)}`)
    understood = { relevant: true, category: 'todo', title: summarize(input.text), detail: `${input.text}\n\n（AI 理解失败，原文归档）` }
  }
  if (!understood.relevant) {
    rt.skip(understood, 'at', atMentionNote(event))
    return
  }
  await rt.archive(understood, 'at', atMentionNote(event), signal)
    .catch((error: unknown) => { rt.status.set('at', 'error', messageOf(error)) })
}

async function consume(rt: Loops, signal: AbortSignal): Promise<void> {
  const self = rt.user()
  const child = spawn(self.cli, ['event', 'consume', 'user_im_message_receive_at', 'user_im_message_receive_group_all', '--flatten', '-f', 'ndjson'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env } })
  const stdout = createInterface({ input: child.stdout! })
  const stderr = createInterface({ input: child.stderr! })
  let diagnostic = ''
  let ready = false
  let chain: Promise<void> = Promise.resolve()
  const stop = (): void => { child.stdin?.end(); child.kill('SIGTERM') }
  signal.addEventListener('abort', stop, { once: true })
  const timeout = setTimeout(() => { diagnostic = '钉钉事件流 45 秒内没有就绪'; stop() }, 45_000)
  stderr.on('line', (line: string) => {
    diagnostic = line.slice(0, 4000)
    if (line.startsWith('[event] ready')) {
      ready = true
      clearTimeout(timeout)
      rt.status.set('at', 'running', '正在监听 @我 / @所有人 的消息')
    } else if (/warn|error|drop|fail/i.test(line)) {
      rt.status.set('at', 'error', line)
    }
  })
  stdout.on('line', (line: string) => {
    if (!line.trim()) return
    chain = chain.then(async () => {
      let value: unknown
      try { value = JSON.parse(line) } catch { return }
      const parsed = AtMentionEventSchema.safeParse(value)
      if (parsed.success) await handleAtMention(rt, parsed.data, signal)
    }).catch((error: unknown) => { rt.status.set('at', 'error', messageOf(error)) })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) => {
        if (signal.aborted) resolve()
        else reject(new Error(`钉钉事件流退出（code=${code}, ready=${ready}）：${diagnostic}`))
      })
    })
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', stop)
    stdout.close()
    stderr.close()
    await chain
  }
}

export async function watchMentions(rt: Loops): Promise<void> {
  if (!rt.config.listenAtMentions) {
    rt.status.set('at', 'paused', '已关闭')
    return
  }
  try { await abortable(rt.awaitUser(), rt.signal) } catch { return }
  rt.status.set('at', 'starting', '正在连接钉钉事件流')
  let retry: number | undefined
  while (!rt.signal.aborted) {
    const began = Date.now()
    try {
      await consume(rt, rt.signal)
    } catch (error) {
      if (!rt.signal.aborted) rt.status.set('at', 'error', messageOf(error))
    }
    retry = consumerRetry(retry, Date.now() - began)
    if (rt.signal.aborted) break
    await delay(retry, undefined, { signal: rt.signal }).catch(() => {})
  }
  rt.status.set('at', 'paused', '已停止')
}

// --- self-chat poll ---

const SelfMessageSchema = z.object({
  openMessageId: z.string().optional(),
  content: z.string().optional().default(''),
  messageType: z.string().optional(),
  createTime: z.string().optional(),
  sender: z.string().optional(),
}).passthrough()

export const SelfChatPageSchema = z.object({
  success: z.boolean().optional(),
  result: z.object({ messages: z.array(z.unknown()).default([]), hasMore: z.boolean().default(false) }).optional(),
}).passthrough()

/** Current local clock in DingTalk's `yyyy-MM-dd HH:mm:ss` cursor format (Asia/Shanghai). */
function nowLocal(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date())
  const get = (type: string): string => parts.find(part => part.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`
}

async function handleSelfMessage(rt: Loops, message: z.infer<typeof SelfMessageSchema>, signal: AbortSignal, nearby: string[] = [], quoteChain: string[] = []): Promise<void> {
  const input: MessageContext = {
    source: 'self',
    sender: '我',
    time: message.createTime || '',
    text: message.content || '',
    nearby,
    quoteChain,
  }
  let understood: Understood
  try {
    understood = await attempt(rt, input, signal)
  } catch (error) {
    rt.status.set('self', 'error', `理解失败，原文归档：${messageOf(error)}`)
    understood = { relevant: true, category: 'memo', title: summarize(input.text || message.messageType || ''), detail: `${input.text || '(无文字内容)'}\n\n（AI 理解失败，原文归档）` }
  }
  // A message the operator sends to themselves is always theirs, whatever the analysis says about relevance.
  understood = { ...understood, relevant: true }
  const kind = message.messageType ? ` · ${message.messageType}` : ''
  await rt.archive(understood, 'self', message.createTime ? `发给自己${kind} · ${message.createTime}` : `发给自己${kind}`, signal)
    .catch((error: unknown) => { rt.status.set('self', 'error', messageOf(error)) })
}

async function pollOnce(rt: Loops, signal: AbortSignal): Promise<void> {
  const self = rt.user()
  let time = rt.state.selfCursor || nowLocal()
  let hasMore = true
  while (hasMore) {
    const page = await dws<z.infer<typeof SelfChatPageSchema>>(rt.program,
      ['chat', 'message', 'list', '--open-dingtalk-id', self.openDingtalkId, '--time', time, '--direction', 'newer', '--limit', '50'], signal)
    if (page.success === false) throw new Error(`dws chat message list 失败：${JSON.stringify(page).slice(0, 500)}`)
    const messages = page.result?.messages ?? []
    for (const raw of messages) {
      const parsed = SelfMessageSchema.safeParse(raw)
      if (!parsed.success || !parsed.data.openMessageId) continue
      if (rt.state.selfSeen[parsed.data.openMessageId]) continue
      rt.state.selfSeen = { ...rt.state.selfSeen, [parsed.data.openMessageId]: true }
      const nearby = messages.flatMap((otherRaw) => {
        const other = SelfMessageSchema.safeParse(otherRaw)
        return other.success && other.data.openMessageId !== parsed.data.openMessageId && other.data.content?.trim()
          ? [`${other.data.createTime ?? ''}：${other.data.content.trim().slice(0, 120)}`]
          : []
      }).reverse().slice(0, 6)
      try {
        await handleSelfMessage(rt, parsed.data, signal, nearby, quoteChainOf(raw))
      } catch (error) {
        rt.status.set('self', 'error', messageOf(error))
      }
    }
    for (const raw of messages) {
      const parsed = SelfMessageSchema.safeParse(raw)
      if (parsed.success && parsed.data.createTime && parsed.data.createTime > time) time = parsed.data.createTime
    }
    hasMore = page.result?.hasMore ?? false
    if (!messages.length) break
  }
  // Persist the cursor every round so an empty poll does not silently advance the start time and drop a message.
  rt.state.selfCursor = time
  rt.touch()
}

export async function pollSelfChat(rt: Loops): Promise<void> {
  if (!rt.config.watchSelfChat) {
    rt.status.set('self', 'paused', '已关闭')
    return
  }
  try { await abortable(rt.awaitUser(), rt.signal) } catch { return }
  while (!rt.signal.aborted) {
    try {
      await pollOnce(rt, rt.signal)
      rt.status.set('self', 'running', `正在轮询发给我自己的消息（每 ${rt.config.pollSeconds} 秒）`)
    } catch (error) {
      if (!rt.signal.aborted) rt.status.set('self', 'error', messageOf(error))
    }
    await delay(rt.config.pollSeconds * 1000, undefined, { signal: rt.signal }).catch(() => {})
  }
  rt.status.set('self', 'paused', '已停止')
}
