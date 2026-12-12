/**
 * The analysis half of the plugin: one persistent DSH agent Session that reads each DingTalk message with the full agent
 * (its system prompt, its model and its tools) and answers with the category/title/description JSON. Anything that goes
 * wrong here is reported to the caller, which falls back to the plain LLM path, so a message is never dropped because the
 * Session machinery is unavailable.
 */
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId, type ContextFormed } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
// Loads the `ctx.sessionController` Context augmentation without importing runtime code.
import type {} from '@deepseek-ai/dsh-api-session-controller'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-dingtalk-todo': { kind: 'dsh-dingtalk-todo' } & ContextFormed
  }
}

/** The Session the plugin keeps for analysis; it shows up in the sidebar as「钉钉待办分析」. */
export const ANALYSIS_SESSION = 'dsh-dingtalk-todo:analysis'
/** One analysis turn should take seconds; a model that hangs must not wedge the listener. */
const TURN_TIMEOUT_MS = 60_000

/** Serializes analysis turns on one persistent Session so two DingTalk messages never interleave. */
export class Analyst {
  private agent?: Agent
  private chain: Promise<unknown> = Promise.resolve()
  private turns = 0
  private readonly ctx: Context
  private readonly cwd: string

  constructor(ctx: Context, cwd: string) {
    this.ctx = ctx
    this.cwd = cwd
  }

  /** Runs one analysis turn and resolves with the assistant's text; rejects so the caller can fall back. */
  analyze(prompt: string): Promise<string> {
    const turn = this.chain.then(() => this.turn(prompt))
    this.chain = turn.catch(() => {})
    return turn
  }

  private async turn(prompt: string): Promise<string> {
    const agent = await this.ensure()
    this.turns += 1
    agent.followup(freezeMessage({
      id: MessageId(`dsh-dingtalk-todo:${process.pid}:${this.turns}`),
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'dsh-dingtalk-todo', form: 'relay' },
    }))
    await Promise.race([
      agent.whenIdle(),
      delay(TURN_TIMEOUT_MS).then(() => { throw new Error(`agent 分析超过 ${TURN_TIMEOUT_MS / 1000} 秒`) }),
    ])
    return lastAssistantText(agent)
  }

  private async ensure(): Promise<Agent> {
    if (this.agent) return this.agent
    const controller = this.ctx.sessionController
    if (!controller) throw new Error('sessionController 不可用，退回 LLM 分析')
    const sessionId = ANALYSIS_SESSION as SessionId
    let resolved = await controller.resolveAgent(sessionId)
    if ('error' in resolved) {
      if (resolved.error.code !== 'session/not-found') throw new Error(`分析会话不可用：${resolved.error.code}`)
      try {
        await controller.create({ sessionId, cwd: this.cwd })
      } catch {
        // The Session may already exist on disk (a restart) or a concurrent create won; resolve again below.
      }
      resolved = await controller.resolveAgent(sessionId)
    }
    const agent = 'agent' in resolved ? resolved.agent : undefined
    if (!agent) throw new Error(`分析会话不可用：${'error' in resolved ? resolved.error.code : 'unknown'}`)
    this.agent = agent
    try { await controller.rename({ sessionId, title: '钉钉待办分析' }) } catch { /* cosmetic only */ }
    return agent
  }
}

/** The newest assistant message's text, which is the JSON answer the analysis prompt asks for. */
function lastAssistantText(agent: Agent): string {
  const events = agent.session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.type !== 'assistant/message') continue
    const text = event.data.message.content
      .flatMap(part => part.type === 'text' ? [part.text] : [])
      .join('\n')
      .trim()
    if (text) return text
  }
  throw new Error('agent 分析没有返回文本')
}
