import { homedir } from 'node:os'
import { join } from 'node:path'
import s from '@deepseek-ai/schemastery'

/** Where the plugin keeps its state when the profile names no directory. */
export const DEFAULT_STATE_DIR = join(homedir(), '.dsh', 'dingtalk-todo')

/** Plugin configuration; DSH generates the settings form from this schema. */
export const Config = s.object({
  stateDir: s.string().default(DEFAULT_STATE_DIR)
    .description('Directory holding the self-chat cursor, deduplicated message ids, and the recent items the status page shows.'),
  cli: s.string().default('')
    .description('The personal-identity `dws` CLI: a command name on PATH or an absolute path. Sign in first, so `dws contact get-self` reports your identity.'),
  listenAtMentions: s.boolean().default(true)
    .description('Watch the live stream of messages that @-mention you.'),
  watchSelfChat: s.boolean().default(true)
    .description('Poll the messages you send to yourself and pass them through the same understanding.'),
  pollSeconds: s.number().min(5).max(3600).step(1).default(30)
    .description('Self-chat polling interval, in seconds.'),
  ignoreSenders: s.array(s.string()).default([])
    .description('Senders to ignore completely, matched against the sender name on each message. Leave empty to accept everyone.'),
  ignoreBots: s.boolean().default(true)
    .description('Ignore bot and system senders: names the platform lists as bots, and senders whose name matches ignoreNamePatterns.'),
  ignoreNamePatterns: s.array(s.string()).default(['系统', '机器人', '助手', '播报', '告警'])
    .description('Name fragments that mark a sender as a bot or system account, for senders the platform bot list does not cover (for example 系统发布通知).'),
  allowSenders: s.array(s.string()).default([])
    .description('Senders that are always treated as people, overriding the bot detection.'),
}).description('Listens to your DingTalk @-mentions and the messages you send yourself, asks its own agent Session what each message asks of you, and archives it into a private DingTalk todo.')

export type TodoConfig = ReturnType<typeof Config>
