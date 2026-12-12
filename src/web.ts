import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { Snapshot } from './status.ts'

const PATH = '/dsh-dingtalk-todo'
const DATA = `${PATH}/state.json`

function send(res: ServerResponse, status: number, body: string, type: string): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(body)
}

function page(snapshot: Snapshot): string {
  const initial = JSON.stringify(snapshot).replace(/</g, '\\u003c')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>钉钉待办助手</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#0b0c10;color:#e8eaed;font:14px/1.6 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:760px;margin:0 auto;padding:32px 20px 64px}
header{display:flex;align-items:center;gap:12px;margin-bottom:8px}
h1{font-size:20px;margin:0;font-weight:600}
.pill{padding:2px 10px;border-radius:999px;font-size:12px;border:1px solid #2a2e39}
.pill.ok{color:#4ade80;border-color:#1f3b2a;background:#0f1f16}
.pill.warn{color:#fbbf24;border-color:#3d3020;background:#1f1810}
.meta{margin:0 0 20px;color:#8b93a7;font-size:13px;word-break:break-all}
.problem{margin:0 0 20px;padding:10px 12px;border-radius:8px;background:#2a1212;border:1px solid #522;color:#fca5a5;font-size:13px;white-space:pre-wrap}
.card{background:#111318;border:1px solid #1f232c;border-radius:10px;padding:16px 18px;margin-bottom:16px}
h2{font-size:13px;margin:0 0 12px;color:#8b93a7;font-weight:600;letter-spacing:.04em;text-transform:uppercase}
.row{display:flex;align-items:center;gap:10px;padding:6px 0;border-top:1px solid #1a1e26}
.row:first-child{border-top:0}
.dot{width:8px;height:8px;border-radius:50%;background:#565d6d;flex:none}
.dot.ok{background:#4ade80}
.dot.warn{background:#fbbf24}
.dot.err{background:#f87171}
.name{min-width:84px;color:#c4c9d4}
.state{font-size:12px;color:#8b93a7;min-width:44px}
.detail{color:#6b7385;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.empty{color:#6b7385;font-size:13px}
.item{display:flex;align-items:baseline;gap:10px;padding:7px 0;border-top:1px solid #1a1e26;flex-wrap:wrap}
.item:first-child{border-top:0}
.title{flex:1;min-width:200px;color:#e8eaed;word-break:break-word}
.tag{font-size:11px;color:#8b93a7;border:1px solid #262b36;border-radius:6px;padding:1px 6px}
.time{font-size:11px;color:#5d6577;font-variant-numeric:tabular-nums}
.errtext{flex-basis:100%;padding-left:18px;font-size:12px;color:#f87171;word-break:break-word}
.foot{margin-top:24px;color:#4d5566;font-size:12px;word-break:break-all}
</style>
</head>
<body>
<main>
<header><h1>钉钉待办助手</h1><span id="pill" class="pill warn">…</span></header>
<p id="meta" class="meta"></p>
<section id="problem" class="problem" hidden></section>
<section class="card"><h2>监听</h2><div id="listeners"></div></section>
<section class="card"><h2>最近几条</h2><div id="recent"></div></section>
<p class="foot">dsh-dingtalk-todo · <span id="where"></span></p>
</main>
<script>
var initial = ${initial};
function el(tag, cls, text) { var node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node }
function render(s) {
  var pill = document.getElementById('pill');
  pill.textContent = s.running ? '运行中' : '暂停';
  pill.className = 'pill ' + (s.running ? 'ok' : 'warn');
  var bits = [];
  bits.push(s.identity ? '钉钉：' + s.identity.name + '（' + s.identity.userId + '）' : '钉钉：未登录');
  bits.push('dws：' + s.program);
  document.getElementById('meta').textContent = bits.join(' · ');
  var problem = document.getElementById('problem');
  if (s.problem) { problem.hidden = false; problem.textContent = s.problem } else { problem.hidden = true }
  var rows = [['@我 的消息', s.listeners.at], ['发给自己', s.listeners.self]];
  var wrap = document.getElementById('listeners');
  wrap.replaceChildren.apply(wrap, rows.map(function (pair) {
    var l = pair[1];
    var row = el('div', 'row');
    row.appendChild(el('span', 'dot ' + (l.state === 'running' ? 'ok' : l.state === 'error' ? 'err' : 'warn')));
    row.appendChild(el('span', 'name', pair[0]));
    row.appendChild(el('span', 'state', l.state === 'running' ? '运行中' : l.state === 'error' ? '出错' : '暂停'));
    row.appendChild(el('span', 'detail', l.detail));
    return row;
  }));
  var recent = document.getElementById('recent');
  if (!s.recent || s.recent.length === 0) {
    recent.className = 'empty';
    recent.textContent = '还没有归档任何消息。';
  } else {
    recent.className = '';
    recent.replaceChildren.apply(recent, s.recent.slice().reverse().map(function (item) {
      var row = el('div', 'item');
      row.appendChild(el('span', 'dot ' + (item.ok ? 'ok' : 'err')));
      row.appendChild(el('span', 'title', item.title));
      row.appendChild(el('span', 'tag', (item.source === 'self' ? '自己' : '群') + (item.ok ? '' : ' · 失败')));
      row.appendChild(el('span', 'time', String(item.at || '').replace('T', ' ').slice(0, 19)));
      if (!item.ok && item.error) row.appendChild(el('div', 'errtext', item.error));
      return row;
    }));
  }
  document.getElementById('where').textContent = s.stateDir;
}
render(initial);
setInterval(function () {
  fetch('/dsh-dingtalk-todo/state.json', { cache: 'no-store' })
    .then(function (r) { return r.ok ? r.json() : null })
    .then(function (s) { if (s) render(s) })
    .catch(function () {});
}, 4000);
</script>
</body>
</html>`
}

/** Registers the small status page and its JSON feed; both are read-only. */
export function registerStatusPage(webServer: WebServer, snapshot: () => Snapshot, onError: (error: unknown) => void): () => void {
  const json = webServer.register({
    kind: 'exact',
    path: DATA,
    handler: (_req: IncomingMessage, res: ServerResponse) => {
      try { send(res, 200, JSON.stringify(snapshot()), 'application/json; charset=utf-8') }
      catch (error) { onError(error); send(res, 500, '{"error":"internal"}', 'application/json; charset=utf-8') }
    },
  })
  const html = webServer.register({
    kind: 'exact',
    path: PATH,
    handler: (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { send(res, 405, 'Method Not Allowed', 'text/plain; charset=utf-8'); return }
      try { send(res, 200, page(snapshot()), 'text/html; charset=utf-8') }
      catch (error) { onError(error); send(res, 500, 'Internal Server Error', 'text/plain; charset=utf-8') }
    },
  })
  return () => { html(); json() }
}
