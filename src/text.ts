/** The three categories a message can archive into; the title prefix keeps them distinguishable in the todo list. */
export type Category = 'todo' | 'notice' | 'memo'

export const PREFIX: Record<Category, string> = {
  todo: '【待办】',
  notice: '【通知】',
  memo: '【备忘】',
}

export const PRIORITY: Record<Category, string> = {
  todo: '30',
  notice: '20',
  memo: '10',
}

/** First-line fallback summary for a todo title. */
export function summarize(text: string, max = 40): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return '(无文字内容)'
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}
