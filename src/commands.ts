import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { z } from 'zod'

const TIMEOUT_MS = 90_000

/** A `dws` invocation failure, capturing its diagnostics and API error code without echoing arguments (which may contain message text). */
export class CliError extends Error {
  readonly code?: number
  readonly exitCode?: number

  constructor(message: string, code?: number, exitCode?: number) {
    super(message)
    this.code = code
    this.exitCode = exitCode
  }
}

/** Extracts a sanitized error from a failed subprocess. */
export function commandError(error: unknown, program: string): Error {
  if (error instanceof Error && error.name === 'AbortError') return error
  const rawCode = (error as { code?: unknown } | null)?.code
  const exitCode = typeof rawCode === 'number' ? rawCode : undefined
  const stderr = (error as { stderr?: unknown } | null)?.stderr
  if (typeof stderr === 'string') {
    const text = stderr.trim()
    let parsed: { error?: { code?: number; message?: string } } | undefined
    try { parsed = JSON.parse(text.slice(text.indexOf('{'))) as typeof parsed }
    catch { /* Non-JSON diagnostics are kept below. */ }
    const apiCode = parsed?.error?.code
    if (parsed?.error?.message) return new CliError(`${parsed.error.message}${apiCode ? ` (${apiCode})` : ''}`, apiCode, exitCode)
    if (text) return new CliError(text.slice(0, 2000), Number(/\bHTTP (\d{3})\b/.exec(text)?.[1]) || undefined, exitCode)
  }
  const killed = (error as { killed?: boolean } | null)?.killed
  const signal = (error as { signal?: string | null } | null)?.signal
  if (killed && signal === 'SIGTERM') return new CliError(`dws timed out after ${TIMEOUT_MS / 1000} s`, undefined, exitCode)
  if (signal) return new CliError(`dws was stopped by ${signal}`, undefined, exitCode)
  return new CliError(`${basename(program)} failed`, undefined, exitCode)
}

/** Resolved DingTalk personal identity (the operator's own account, authenticated by `dws`). */
export interface DingtalkUser {
  cli: string
  userId: string
  openDingtalkId: string
  name: string
}

const SelfSchema = z.object({
  result: z.array(z.object({
    orgEmployeeModel: z.object({
      userId: z.string().min(1),
      openDingTalkId: z.string().min(1),
      orgUserName: z.string().optional(),
      orgMasterDisplayName: z.string().optional(),
    }),
  })).min(1),
})

/** The configured CLI, or `dws` from PATH when none is configured. */
export function program(cli: string): string {
  return cli.trim() || 'dws'
}

function exec(cli: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cli, args, { timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, signal, env: { ...process.env } },
      (error, stdout) => { if (error) reject(commandError(error, cli)); else resolve(stdout) })
  })
}

/**
 * Verifies the `dws` CLI is signed in as the operator's own account and reads its identity.
 * This is the plugin's startup check: it fails until the operator has signed in with `dws`.
 */
export async function resolveIdentity(cli: string, signal?: AbortSignal): Promise<DingtalkUser> {
  const text = await exec(cli, ['contact', 'get-self', '--format', 'json'], signal)
  let value: unknown
  try { value = JSON.parse(text.slice(text.indexOf('{'))) }
  catch { throw new CliError('dws contact get-self 返回的不是 JSON；请先确认 dws 已登录') }
  const parsed = SelfSchema.safeParse(value)
  if (!parsed.success) throw new CliError('dws 没有返回你的钉钉身份；请先用 dws 登录个人身份')
  const profile = parsed.data.result[0]!.orgEmployeeModel
  return {
    cli,
    userId: profile.userId,
    openDingtalkId: profile.openDingTalkId,
    name: profile.orgUserName || profile.orgMasterDisplayName || profile.userId,
  }
}

/** A DingTalk bot account that can talk to the operator. */
export interface Bot { name: string; openDingtalkId: string }

/**
 * Looks up bots by name. Finding the sender among the platform's bot accounts is how the plugin tells an app account
 * (a monitoring or alert bot) apart from a person, without keeping a hand-maintained list.
 */
export async function resolveBots(cli: string, query: string, signal?: AbortSignal): Promise<Bot[]> {
  const value = await dws<{ result?: { bots?: { name?: string; botOpenDingTalkId?: string; openDingTalkId?: string }[] } }>(
    cli, ['chat', 'bot', 'find', '--query', query], signal)
  return (value.result?.bots ?? []).flatMap(bot => {
    const name = typeof bot.name === 'string' ? bot.name.trim() : ''
    const openDingtalkId = bot.botOpenDingTalkId ?? bot.openDingTalkId ?? ''
    return name ? [{ name, openDingtalkId }] : []
  })
}

/**
 * Lists the bots installed in one group. Group membership is the accurate source for senders the global bot search does
 * not index: a system notification account such as 系统发布通知 shows up here but not in `chat bot find`.
 */
export async function resolveGroupBots(cli: string, conversationId: string, signal?: AbortSignal): Promise<string[]> {
  if (!conversationId.trim()) return []
  const value = await dws<{ bots?: { name?: string }[] }>(cli, ['chat', '+chat-bots', '--group', conversationId], signal)
  return (value.bots ?? []).flatMap(bot => typeof bot.name === 'string' && bot.name.trim() ? [bot.name.trim()] : [])
}

/** Runs a `dws` subcommand as the operator's own account and parses its JSON output. */
export async function dws<T>(cli: string, args: string[], signal?: AbortSignal): Promise<T> {
  const output = await exec(cli, [...args, '--format', 'json'], signal)
  try { return JSON.parse(output) as T }
  catch { throw new CliError(`dws ${args[0] ?? ''} 返回的不是 JSON`) }
}
