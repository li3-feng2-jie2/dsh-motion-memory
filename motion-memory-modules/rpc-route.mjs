/**
 * 在 DSH 的 connection 上注册 RPC channel。
 *
 * 主路径（DSH 0.2+ / 0.3）：
 *   ctx.connection.rpc.handle(channel, handler)
 * connection 统一负责路由（prefix 挂在 <channel>）、鉴权（auth:'required' →
 * webserver/authorize → connection.admit）与线上协议；注册归属调用方 fiber，
 * 插件卸载时自动回收，插件侧不再手写信任栅栏。
 *
 * 线上协议与旧自建路由完全一致，客户端无需改动：
 *   POST <channel>/<endpoint>，content-type: application/json
 *   请求体 { type:'client-request', rpcId, method, payload }
 *   响应体 { type:'server-response', rpcId, result }
 *
 * 回退（DSH 0.1.x）：当时 `rpc.handle` 内部执行
 *   owner.effect(() => owner.webServer.register(route))
 * 会因访问者上下文解析不到插件声明的 webServer 而抛
 *   cannot get property "webServer" without inject
 * 因此保留「插件自己注册前缀路由 + 手写栅栏」的老路径；0.3.0 起
 * connection.requestRejection 已删除，该分支只在 rpc.handle 不可用时启用。
 *
 * @param ctx     插件上下文（需已 inject 'connection'）
 * @param channel channel 前缀，如 '/mmsettings'（不要带结尾斜杠）
 * @param handler async (endpoint, payload) => result（result 为 { ok, value } / { ok:false, error }）
 * @returns 是否注册成功
 */
export function registerRpcChannel(ctx, channel, handler) {
  let connection
  try { connection = ctx.get('connection') } catch (e) { connection = undefined }

  // ① 统一 RPC 通道：路由/鉴权/协议都交给 connection。
  const rpc = connection && connection.rpc
  if (rpc && typeof rpc.handle === 'function') {
    try {
      rpc.handle(channel, (endpoint, payload) => handler(endpoint, payload))
      return true
    } catch (e) {
      console.error('motion-memory: connection.rpc.handle 注册失败 ' + channel + ': ' + (e && e.message))
      // 继续尝试老路径（例如宿主没有 WebServer 时）
    }
  }

  // ② 回退：自建 webServer 前缀路由（DSH 0.1.x）。
  let webServer
  try { webServer = ctx.get('webServer') } catch (e) { webServer = undefined }
  if (!webServer || typeof webServer.register !== 'function') return false

  const sendJson = (res, status, body) => {
    const text = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(text)
  }
  const readBody = async req => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    return Buffer.concat(chunks).toString('utf8')
  }

  const route = {
    kind: 'prefix',
    path: channel,
    handler: async (req, res) => {
      // 老版本的信任栅栏：Host 白名单（403）+ 浏览器认证（401）。
      // 0.3.0 起 requestRejection 已删除，此处会自然跳过（新版本应走 ①）。
      if (connection && typeof connection.requestRejection === 'function') {
        let rejection
        try { rejection = connection.requestRejection(req) } catch (e) { rejection = undefined }
        if (rejection !== undefined) {
          res.writeHead(rejection)
          res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
          return
        }
      }
      const pathname = new URL(req.url || '/', 'http://x').pathname
      const endpoint = pathname.startsWith(channel + '/') ? pathname.slice(channel.length + 1) : undefined
      if (req.method !== 'POST' || endpoint === undefined || endpoint === '') {
        res.writeHead(404)
        res.end('not found')
        return
      }
      const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
      if (contentType !== 'application/json') {
        res.writeHead(415)
        res.end('content type must be application/json')
        return
      }
      let body
      try { body = JSON.parse(await readBody(req)) } catch (e) {
        res.writeHead(400)
        res.end('body is not JSON')
        return
      }
      const rpcId = body && typeof body.rpcId === 'string' ? body.rpcId : 'invalid-request'
      if (!body || body.type !== 'client-request' || typeof body.rpcId !== 'string' || typeof body.method !== 'string') {
        sendJson(res, 200, { type: 'server-response', rpcId, result: { ok: false, error: { code: 'gateway/bad-request', message: 'invalid client-request message', details: { issues: [] } } } })
        return
      }
      if (body.method !== endpoint) {
        sendJson(res, 200, { type: 'server-response', rpcId, result: { ok: false, error: { code: 'gateway/bad-request', message: 'method ' + JSON.stringify(body.method) + ' does not match endpoint ' + JSON.stringify(endpoint), details: { issues: [] } } } })
        return
      }
      try {
        const result = await handler(endpoint, body.payload, req)
        sendJson(res, 200, { type: 'server-response', rpcId, result })
      } catch (error) {
        res.writeHead(500)
        res.end('handler failure: ' + String(error))
      }
    },
  }

  ctx.effect(() => webServer.register(route), 'motion-memory: ' + channel + ' rpc channel')
  return true
}