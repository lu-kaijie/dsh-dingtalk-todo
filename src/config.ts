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
  provider: s.string().default('deepseek-account')
    .description('LLM provider used to understand and categorize each message.'),
  model: s.string().default('deepseek-flash')
    .description('LLM model used to understand and categorize each message.'),
}).description('Listens to your DingTalk @-mentions and the messages you send yourself, asks an LLM what each message asks of you, and archives it into a private DingTalk todo.')

export type TodoConfig = ReturnType<typeof Config>
