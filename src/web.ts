import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { Snapshot } from './status.ts'

const DATA = '/dsh-dingtalk-todo/state.json'

function send(res: ServerResponse, status: number, body: string, type: string): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(body)
}

/** Registers the read-only JSON feed the sidebar panel polls; there is no standalone page. */
export function registerStatusPage(webServer: WebServer, snapshot: () => Snapshot, onError: (error: unknown) => void): () => void {
  return webServer.register({
    kind: 'exact',
    path: DATA,
    handler: (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { send(res, 405, 'Method Not Allowed', 'text/plain; charset=utf-8'); return }
      try { send(res, 200, JSON.stringify(snapshot()), 'application/json; charset=utf-8') }
      catch (error) { onError(error); send(res, 500, '{"error":"internal"}', 'application/json; charset=utf-8') }
    },
  })
}
