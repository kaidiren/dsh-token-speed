// dsh-token-speed — host 半边
//
// 目标：GUI 底部状态栏里那个「tok/s」是**每个 turn 结束后**算出来的平均值，
// 看不到"此刻正在以多快生成"。本插件挂在 `llm/stream` waterfall 上包装下游流，
// 逐个 chunk 记录时间与累计 token，维护一个滑动窗口算出**实时**速度，
// 再由 `webServer` 暴露成一个小 JSON 给浏览器半边轮询。
//
// 数据流：
//   llm/stream waterfall ──包装──▶ 下游 chunk 流（原样透传，不改变模型可见内容）
//                              └─▶ 采样 (t, 累计token) ─▶ 3 秒滑动窗口 ─▶ GET /dsh-tokspeed/api/speed
//
// token 数是**估算**：文本用 CJK=1 字/token、ASCII≈4 字符/token 的启发式。
// provider 精确用量要等一次 step 结束才有，那样就不叫"实时"了。

export const name = 'dsh-token-speed'

// llm 服务必须先存在，我们监听的 waterfall 才是它注册的那个；webServer
// 声明为硬依赖后 apply 时必然就绪，路由注册不再依赖服务事件的到达顺序。
export const inject = ['llm', 'webServer']

/** 滑动窗口长度：用最近这么久的采样算速度。 */
const WINDOW_MS = 3000
/** 超过这么久没有新 chunk 就认为生成停了，速度归零。 */
const IDLE_MS = 1200

/** 每会话一份采样状态，键为 llm 请求的 options.sessionId（循环生成请求时盖章）。 */
const sessions = new Map()

function newState() {
  return {
    /** 滑动窗口采样：[{t, tokens}]，按时间递增。 */
    samples: [],
    /** 最近一次收到 chunk 的时间戳。 */
    lastChunkAt: 0,
    /** 本次生成累计的估算 token。 */
    runTokens: 0,
    /** 本次生成开始时间。 */
    runStartedAt: 0,
    /** 观测到的峰值速度，便于回看"刚才最快多少"。 */
    peakTps: 0,
  }
}

function stateOf(key) {
  let st = sessions.get(key)
  if (st !== undefined) return st
  if (sessions.size >= 128) {
    // 上限兜底：先淘汰已重置的空闲会话状态
    for (const [k, v] of sessions) {
      if (v.samples.length === 0) sessions.delete(k)
    }
  }
  st = newState()
  sessions.set(key, st)
  return st
}

/** 估算一段文本的 token 数（CJK 近似 1 字 1 token，ASCII 近似 4 字符 1 token）。 */
function approxTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  let cjk = 0
  for (const ch of text) {
    if (ch.codePointAt(0) > 0x2e80) cjk += 1
  }
  const ascii = text.length - cjk
  return cjk + ascii / 4
}

/** 取一个 chunk 贡献的 token 数；只统计真正携带模型输出的增量类型。 */
function tokensOfChunk(chunk) {
  if (chunk === null || typeof chunk !== 'object') return 0
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return approxTokens(chunk.text)
    case 'tool-call-delta':
      // 当前版 StreamChunk 的字段是 argumentsDelta；旧字段名仅作兜底。
      return approxTokens(chunk.argumentsDelta ?? chunk.arguments ?? '')
    default:
      return 0
  }
}

/** 记录一次采样并把窗口外的旧样本丢掉。 */
function pushSample(st, now, runTokens) {
  st.samples.push({ t: now, tokens: runTokens })
  const cut = now - WINDOW_MS
  while (st.samples.length > 2 && st.samples[0].t < cut) st.samples.shift()
  if (st.samples.length > 400) st.samples.splice(0, st.samples.length - 400)
}

function emptySnapshot() {
  return { active: false, tps: 0, peakTps: 0, runTokens: 0, runMs: 0, msSinceChunk: null }
}

/** 计算单个会话的速度快照（空闲够久时就地重置该会话统计）。 */
function snapshotOf(st) {
  const now = Date.now()
  const sinceChunk = st.lastChunkAt === 0 ? Infinity : now - st.lastChunkAt
  const active = sinceChunk <= IDLE_MS

  let tps = 0
  if (active) {
    const cut = now - WINDOW_MS
    const recent = st.samples.filter((s) => s.t >= cut)
    if (recent.length >= 2) {
      const first = recent[0]
      const last = recent[recent.length - 1]
      const dt = (last.t - first.t) / 1000
      if (dt > 0) tps = (last.tokens - first.tokens) / dt
    }
    if (tps > st.peakTps) st.peakTps = tps
  } else if (sinceChunk > WINDOW_MS * 2) {
    // 空闲够久，重置本轮统计
    st.samples.length = 0
    st.runTokens = 0
    st.runStartedAt = 0
    st.peakTps = 0
  }

  return {
    active,
    tps: Math.max(0, tps),
    peakTps: Math.max(0, st.peakTps),
    runTokens: Math.round(st.runTokens),
    runMs: st.runStartedAt === 0 ? 0 : now - st.runStartedAt,
    msSinceChunk: Number.isFinite(sinceChunk) ? Math.round(sinceChunk) : null,
  }
}

/**
 * 速度快照入口：带会话 id 时只返回该会话的快照；不带 id 时汇总各会话
 * （兼容旧的无 id 调用）。已重置的空闲会话状态随读随删，防止状态表无限增长。
 */
function snapshot(key) {
  if (typeof key === 'string' && key !== '') {
    const st = sessions.get(key)
    if (st === undefined) return emptySnapshot()
    const snap = snapshotOf(st)
    if (st.samples.length === 0 && st.runStartedAt === 0) sessions.delete(key)
    return snap
  }
  let active = false
  let tps = 0
  let peakTps = 0
  let runTokens = 0
  let runMs = 0
  let msSinceChunk = null
  for (const [k, st] of sessions) {
    const s = snapshotOf(st)
    if (s.active) {
      active = true
      tps += s.tps
    }
    peakTps = Math.max(peakTps, s.peakTps)
    runTokens += s.runTokens
    runMs = Math.max(runMs, s.runMs)
    if (s.msSinceChunk !== null && (msSinceChunk === null || s.msSinceChunk < msSinceChunk)) msSinceChunk = s.msSinceChunk
    if (st.samples.length === 0 && st.runStartedAt === 0) sessions.delete(k)
  }
  return { active, tps, peakTps, runTokens, runMs, msSinceChunk }
}

/** 解析 URL 的查询串（只认第一个 `?` 之后的部分）。 */
function queryOf(url) {
  const out = {}
  const text = typeof url === 'string' ? url : ''
  const at = text.indexOf('?')
  if (at < 0) return out
  for (const pair of text.slice(at + 1).split('&')) {
    if (pair === '') continue
    const eq = pair.indexOf('=')
    const key = decodeURIComponent(eq < 0 ? pair : pair.slice(0, eq))
    if (key === '') continue
    const raw = eq < 0 ? '' : pair.slice(eq + 1)
    try {
      out[key] = decodeURIComponent(raw)
    } catch (error) {
      out[key] = raw
    }
  }
  return out
}

/**
 * `snapshot()` 会 fold 整个会话日志，所以兜底路径必须限频 —— 否则 400ms 一次的
 * 浏览器轮询会把它变成常态操作。
 */
const FOLD_MIN_INTERVAL_MS = 3000
/** 按会话分条存放最近一次兜底读取结果，避免会话切换时互相顶掉。 */
const foldCache = new Map()

/**
 * 读一个会话的全量轮/步统计（`sessionStats` 投影）。
 *
 * 这条投影服务端是有的（web profile 挂了 dsh-session-stats），但它**不在**
 * 客户端可读投影的 schema 里（那份只有 tokenUsage/contextPressure/contextBreakdown 等），
 * 所以浏览器侧 `useProjection('sessionStats')` 永远拿不到值 —— 官方那条
 * `N 轮 M 步` 因此恒不渲染。只能由 host 侧读出来、经本路由交给浏览器半边渲染。
 *
 * 全程用 ctx.get：Cordis 里访问未在 inject 声明的服务属性会让整棵插件树加载失败，
 * 而 get 拿不到只返回 undefined。
 *
 * @returns `{ value, diag }` —— diag 只记步骤名与键名，不含会话内容，便于重启后定位。
 */
function sessionStatsOf(ctx, sessionId) {
  const diag = { step: 'init' }
  try {
    if (typeof sessionId !== 'string' || sessionId === '') {
      diag.step = 'no-id'
      return { value: null, diag }
    }
    const sessions = ctx.get('sessions')
    if (sessions === null || sessions === undefined || typeof sessions.get !== 'function') {
      diag.step = 'no-sessions-service'
      return { value: null, diag }
    }
    const session = sessions.get(sessionId)
    if (session === null || session === undefined) {
      diag.step = 'no-such-session'
      return { value: null, diag }
    }
    const projections = ctx.get('sessionProjections')
    if (projections === null || projections === undefined) {
      diag.step = 'no-projections-service'
      return { value: null, diag }
    }

    // 1) 缓存快照（零 I/O）：当前版以 getProjectionsFromCache(header, keys) 提供。
    if (typeof projections.getProjectionsFromCache === 'function' && session.header !== null && session.header !== undefined) {
      try {
        const snap = projections.getProjectionsFromCache(session.header, ['sessionStats'], { acceptLowerFormatVersion: true })
        const value = snap === undefined || snap === null ? undefined : snap.values?.sessionStats
        if (value !== undefined) {
          diag.step = 'cached'
          return { value, diag }
        }
        diag.cached = 'empty'
      } catch (error) {
        diag.cached = 'threw: ' + String(error)
      }
    }

    // 2) 兜底：只选 sessionStats 一个单元读取（按会话限频），不再折叠全部单元。
    const now = Date.now()
    const prior = foldCache.get(sessionId)
    if (prior !== undefined && now - prior.at < FOLD_MIN_INTERVAL_MS) {
      diag.step = 'fold-throttled'
      return { value: prior.value, diag }
    }
    const read = typeof projections.getProjections === 'function'
      ? () => projections.getProjections(session, ['sessionStats'])
      : typeof projections.snapshot === 'function'
        ? () => projections.snapshot(session, ['sessionStats'])
        : null
    if (read !== null) {
      try {
        const snap = read()
        const value = snap === undefined || snap === null ? undefined : snap.values?.sessionStats
        const stored = value === undefined ? null : value
        foldCache.set(sessionId, { at: now, value: stored })
        diag.step = 'fold'
        return { value: stored, diag }
      } catch (error) {
        diag.step = 'fold-threw'
        diag.message = String(error)
        return { value: null, diag }
      }
    }
    diag.step = 'no-snapshot-api'
    return { value: null, diag }
  } catch (error) {
    diag.step = 'error'
    diag.message = String(error)
    return { value: null, diag }
  }
}

/**
 * 包装下游流：原样透传每个 chunk，顺便采样。
 *
 * 同一会话内的并发流共用该会话的累计采样：新流启动不再清空窗口，
 * 否则后启动的流会把先行流的速度打回零点；不同会话各自一份状态，
 * 互不混合。累计值在空闲超时后由 snapshotOf() 重置。
 */
async function* traced(iterable, st) {
  const startedAt = Date.now()
  if (st.runStartedAt === 0) st.runStartedAt = startedAt
  if (st.lastChunkAt === 0) st.lastChunkAt = startedAt
  if (st.samples.length === 0) pushSample(st, startedAt, st.runTokens)

  for await (const chunk of iterable) {
    const n = tokensOfChunk(chunk)
    if (n > 0) {
      st.runTokens += n
      st.lastChunkAt = Date.now()
      pushSample(st, st.lastChunkAt, st.runTokens)
    }
    yield chunk
  }
}

/** 挂载：包装 llm/stream，并暴露一个只读的 JSON 快照路由。 */
/**
 * 防重复注册：同一进程内路由只装一次。
 *
 * zh_pro 的热装卸监督器会对新出现的插件反复执行「热卸载 / 热挂载」，
 * 于是 apply() 会被调用多次。重复 webServer.register 同一路径会抛错，
 * 而错误一旦冒泡出去，整棵插件树加载失败、服务起不来——实测就是这么崩的。
 * 所以这里既做幂等，也把所有注册动作的异常就地吞掉。
 */
let routeInstalled = false

export function apply(ctx) {
  try {
    ctx.on('llm/stream', (options, next) => {
      let downstream
      try {
        downstream = next()
      } catch (error) {
        // 适配器派发失败照常抛给调用方
        throw error
      }
      if (downstream === null || downstream === undefined) return downstream
      if (typeof downstream[Symbol.asyncIterator] !== 'function') return downstream
      // 按会话分流；无.sessionId 的辅助调用不计入任何会话的速度。
      const key = options !== null && options !== undefined && typeof options.sessionId === 'string' && options.sessionId !== '' ? options.sessionId : null
      if (key === null) return downstream
      return traced(downstream, stateOf(key))
    })
  } catch (error) {
    console.warn('[dsh-token-speed] 注册 llm/stream 监听失败（已忽略）：', error)
  }

  const install = () => {
    if (routeInstalled) return true
    try {
      const webServer = ctx.webServer ?? ctx.get('webServer')
      if (webServer === null || webServer === undefined) return false
      if (typeof webServer.register !== 'function') return false

      const disposer = webServer.register({
        kind: 'prefix',
        path: '/dsh-tokspeed/api',
        handler: (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
            return
          }
          // `/stats` 额外带上该会话的全量轮/步统计；速度快照按 ?id= 只取该会话。
          const url = typeof req.url === 'string' ? req.url : ''
          const sessionId = queryOf(url).id
          let payload
          if (url.indexOf('/stats') >= 0) {
            const parsed = sessionStatsOf(ctx, sessionId)
            payload = { ok: true, ...snapshot(sessionId), stats: parsed.value, diag: parsed.diag }
          } else {
            payload = { ok: true, ...snapshot(sessionId) }
          }
          const body = JSON.stringify(payload)
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          res.end(req.method === 'HEAD' ? undefined : body)
        },
      })
      routeInstalled = true
      ctx.effect(() => {
        return () => {
          routeInstalled = false
          try {
            if (typeof disposer === 'function') disposer()
          } catch (error) {
            // 下行可能已先行拆除，忽略
          }
        }
      }, 'dsh-token-speed: /dsh-tokspeed/api route')
      // 用 console 而不是 ctx.logger：后者同样受 inject 约束，未声明一样会拖垮整棵树
      console.info('[dsh-token-speed] 实时速度路由已就绪：/dsh-tokspeed/api/speed')
      return true
    } catch (error) {
      // 注册失败只意味着没有这个读取接口，绝不能拖垮整棵树
      console.warn('[dsh-token-speed] 路由注册失败（已忽略）：', error)
      return true
    }
  }

  if (!install()) {
    // webServer 可能晚于本插件出现，等服务注册事件再装一次。
    //
    // 这里刻意不碰 ctx.off：Cordis 里访问 ctx 上的服务属性必须先在 inject 里声明，
    // 否则启动期就会以 "cannot get property off without inject" 让整棵插件树加载失败。
    // ctx.on 的监听本身是 fiber 作用域的，插件卸载时自动解绑。
    let done = false
    try {
      ctx.on('internal/service', (serviceName) => {
        if (done || serviceName !== 'webServer') return
        done = install()
      })
    } catch (error) {
      console.warn('[dsh-token-speed] 等待 webServer 失败（已忽略）：', error)
    }
  }
}

export { approxTokens, tokensOfChunk, snapshot }

export default { name, inject, apply }
