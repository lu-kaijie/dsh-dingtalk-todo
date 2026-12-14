// @ts-nocheck -- the browser half compiles through tsdown; the host's client packages are not installed for typechecking.
/** Browser half: a "钉钉待办" sidebar panel that shows the two listeners and the recent archives. */
import * as React from 'react'

const PANEL_ID = 'dsh-dingtalk-todo'
const ENDPOINT = '/dsh-dingtalk-todo/state.json'
const REFRESH_MS = 4000

const CATEGORY_LABEL = { todo: '待办', notice: '通知', memo: '备忘' }
const CATEGORY_COLOR = { todo: '#4f7cff', notice: '#d69328', memo: '#8a94a6' }
const STATE_COLOR = { running: '#3fb950', starting: '#d69328', paused: '#8a94a6', error: '#f85149' }
const STATE_LABEL = { running: '运行中', starting: '启动中', paused: '已暂停', error: '出错' }

function useSnapshot() {
  const [snapshot, setSnapshot] = React.useState(undefined)
  const [error, setError] = React.useState(undefined)
  React.useEffect(() => {
    let alive = true
    let timer
    const tick = async () => {
      try {
        const response = await fetch(ENDPOINT, { headers: { accept: 'application/json' } })
        if (!response.ok) throw new Error('HTTP ' + response.status)
        const data = await response.json()
        if (alive) { setSnapshot(data); setError(undefined) }
      } catch (reason) {
        if (alive) setError(reason && reason.message ? reason.message : String(reason))
      }
      if (alive) timer = setTimeout(tick, REFRESH_MS)
    }
    tick()
    return () => { alive = false; clearTimeout(timer) }
  }, [])
  return { snapshot, error }
}

function Dot({ state }) {
  return React.createElement('span', {
    style: {
      width: 8, height: 8, borderRadius: 4, flex: 'none',
      background: STATE_COLOR[state] ?? STATE_COLOR.error,
    },
  })
}

function Row({ children, style }) {
  return React.createElement('div', {
    style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0', ...style },
  }, children)
}

function Listener({ title, listener }) {
  const state = listener && listener.state ? listener.state : 'starting'
  return React.createElement(Row, null,
    React.createElement(Dot, { state }),
    React.createElement('span', { style: { fontWeight: 500 } }, title),
    React.createElement('span', { style: { color: 'var(--dsh-color-text-secondary, #8a94a6)' } },
      STATE_LABEL[state] ?? state),
    listener && listener.detail
      ? React.createElement('span', {
        style: { color: 'var(--dsh-color-text-tertiary, #6b7280)', marginLeft: 'auto', fontSize: 12, textAlign: 'right' },
      }, listener.detail)
      : null)
}

function Recent({ item }) {
  const color = CATEGORY_COLOR[item.category] ?? CATEGORY_COLOR.memo
  const time = item.at ? item.at.slice(11, 19) : ''
  return React.createElement('div', {
    style: {
      display: 'flex', alignItems: 'baseline', gap: 8, padding: '5px 0',
      borderTop: '1px solid var(--dsh-color-line, rgba(127,127,127,.18))',
    },
  },
    React.createElement('span', { style: { color: 'var(--dsh-color-text-tertiary, #6b7280)', fontSize: 12, flex: 'none', width: 60 } }, time),
    React.createElement('span', {
      style: { fontSize: 11, padding: '0 5px', borderRadius: 4, flex: 'none', color, border: '1px solid ' + color },
    }, CATEGORY_LABEL[item.category] ?? item.category),
    React.createElement('span', {
      style: {
        flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        textDecoration: item.error ? 'line-through' : 'none',
        opacity: item.status === 'skipped' ? 0.55 : 1,
      },
    }, item.title || '（空）'),
    item.error
      ? React.createElement('span', { style: { color: '#f85149', fontSize: 12, flex: 'none' } }, '失败')
      : item.status === 'skipped'
        ? React.createElement('span', { style: { color: 'var(--dsh-color-text-tertiary, #6b7280)', fontSize: 12, flex: 'none' } }, '跳过')
        : null)
}

function Panel() {
  const { snapshot, error } = useSnapshot()
  const identity = snapshot && snapshot.identity
  const problem = snapshot && snapshot.problem
  const recent = snapshot && Array.isArray(snapshot.recent) ? snapshot.recent : []
  return React.createElement('div', {
    style: { padding: '18px 20px', fontSize: 13, color: 'var(--dsh-color-text-primary, inherit)', overflow: 'auto' },
  },
    React.createElement('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10 } },
      React.createElement('h2', { style: { fontSize: 16, margin: '0 0 2px' } }, '钉钉待办'),
      React.createElement('span', { style: { color: 'var(--dsh-color-text-secondary, #8a94a6)', fontSize: 12 } }, '每 4 秒刷新')),
    React.createElement('div', { style: { margin: '10px 0 14px', color: 'var(--dsh-color-text-secondary, #8a94a6)' } },
      identity
        ? '身份：' + identity.name + '（' + identity.userId + '）'
        : problem || (snapshot ? '身份未就绪' : '正在连接…')),
    error && !snapshot
      ? React.createElement('div', { style: { color: '#f85149', marginBottom: 12 } }, '读取状态失败：' + error)
      : null,
    snapshot
      ? React.createElement('div', { style: { marginBottom: 8 } },
        React.createElement(Listener, { title: '@我 / @所有人', listener: snapshot.listeners && snapshot.listeners.at }),
        React.createElement(Listener, { title: '发给自己', listener: snapshot.listeners && snapshot.listeners.self }))
      : null,
    React.createElement('div', { style: { marginTop: 14 } },
      React.createElement('div', { style: { fontSize: 12, color: 'var(--dsh-color-text-secondary, #8a94a6)', marginBottom: 4 } }, '最近记录'),
      recent.length
        ? recent.slice(0, 20).map((item, index) => React.createElement(Recent, { key: index, item }))
        : React.createElement('div', { style: { color: 'var(--dsh-color-text-tertiary, #6b7280)', padding: '6px 0' } }, '还没有记录')),
    React.createElement('div', { style: { marginTop: 16, fontSize: 11, color: 'var(--dsh-color-text-tertiary, #6b7280)' } },
      snapshot ? 'dws：' + snapshot.program + ' · 状态目录：' + snapshot.stateDir : ''),
    null)
}

function TodoIcon({ size }) {
  return React.createElement('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  },
    React.createElement('rect', { x: 3.5, y: 4, width: 17, height: 16, rx: 3 }),
    React.createElement('path', { d: 'M7.4 9.4l1.6 1.6 2.6-2.9' }),
    React.createElement('path', { d: 'M14 8.8h3.4M14 13.4h3.4M7.4 14.4h1.6' }))
}

export const inject = ['slots']

/** Registers the main panel and its sidebar entry; the panel reads the host's read-only state endpoint. */
export function apply(ctx) {
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: () => '钉钉待办',
  }, TodoIcon))
}
