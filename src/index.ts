/** Main plugin entry: starts the two listeners and the small status page. */
import type { Context } from '@deepseek-ai/cordis'
import { Config, type TodoConfig } from './config.ts'
import { Runtime } from './runtime.ts'
import { registerStatusPage } from './web.ts'

export const name = 'dsh-dingtalk-todo'
export const inject = ['sessionController', 'webServer']
export { Config }
export type { TodoConfig } from './config.ts'

export async function apply(ctx: Context, config: TodoConfig): Promise<void> {
  const runtime = new Runtime(ctx, config)
  ctx.effect(() => async () => { await runtime.stop() }, 'dsh-dingtalk-todo: stop the listeners')
  ctx.effect(() => registerStatusPage(ctx.webServer, () => runtime.snapshot(), error => { ctx.logger.warn('dsh-dingtalk-todo 状态页出错: %s', String(error)) }),
    'dsh-dingtalk-todo: status page')
  await runtime.start()
  ctx.logger.info('dsh-dingtalk-todo: %s', runtime.summary())
}
