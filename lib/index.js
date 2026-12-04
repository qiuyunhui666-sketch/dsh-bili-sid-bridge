/**
 * 备注：修 billion-context × DS Bot 的 ACP 工具 404：DS Bot 在 llm/stream 把 sessionId 改成
 * h:session:<sha256>，bili 工具仍按原始 session- 查账本。本插件用 cordis tools/execute 拦截
 * ACP 工具，先按哈希调本机代理、404 回退原始 id；不碰 fetch，不改三方文件。
 *
 * 为什么不再包 globalThis.fetch：bili 的 dist/agent/dsh-native.js 用访问器独占 fetch，桥接抢访问器会让
 * bili 的模型请求接管整段失效（2026-12-04 21:42 后 forward 全断，已回滚）。tools/execute 是官方
 * waterfall（@0deepseek/ai-dsh-tools），与 fetch 无关，不影响 bili 折叠，也不影响 DS Bot。
 *
 * 详细背景见 README.md / 上游 issue ranxianglei/billion-context#8246、#8191。
 */
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

export const name = 'dsh-bili-sid-bridge'

const H_SESSION = 'h:session:'
const HASH_HEX = 54 // DS Bot cache-key.js: CACHE_KEY_MAX(64) - 'h:session'(9) - ':'(1)
const RAW_ID = /^session-[0-9a-zA-Z-]{16,}$/
const PROXY = process.env.BILI_PROXY_BASE || 'http://127.0.0.1:18788'
const TOOL_URL = PROXY + '/__bili/plugin/tool'
const LOG = process.env.BILI_BRIDGE_LOG || join(tmpdir(), 'dsh-bili-sid-bridge.log')
const TOOL_TIMEOUT_MS = 60 * 1000 // 与 bili dist/agent/dsh-native.js 的 TOOL_TIMEOUT_MS 一致
const MAX_ENTRIES = 256

/**
 * bili 通过 manifest 暴露给 DSH 的上下文工具；其余工具一律放行。
 * 与 dist 里的 *TOOL_NAME 常量对齐：compress / decompress / search_context / acp_status /
 * acp_cache / acp_retire / acp_restore / acp_rewrite / acp_retrieve / acp_rule /
 * acp_read_original_image。（absorb 与 run_code 是 wire 侧工具，不拦，避免误伤同名工具。）
 */
const ACP_TOOLS = new Set([
  'acp_status',
  'acp_cache',
  'compress',
  'decompress',
  'search_context',
  'acp_retire',
  'acp_restore',
  'acp_rewrite',
  'acp_retrieve',
  'acp_rule',
  'acp_read_original_image',
])

const learned = new Map() // raw session id -> 实测到的 h:session id（llm/stream 学习 + 工具成功路径）

const log = (...parts) => {
  try { appendFileSync(LOG, new Date().toISOString() + ' ' + parts.join(' ') + '\n') } catch {}
}

const hashOf = (raw) => H_SESSION + createHash('sha256').update(JSON.stringify(['session', raw])).digest('hex').slice(0, HASH_HEX)

const learn = (raw, hash) => {
  if (typeof raw !== 'string' || typeof hash !== 'string' || !hash.startsWith(H_SESSION)) return
  if (!learned.has(raw) && learned.size >= MAX_ENTRIES) {
    const oldest = learned.keys().next().value
    if (oldest !== undefined) learned.delete(oldest)
  }
  learned.set(raw, hash)
}

/** 与 bili 的 fetchJson 等价：超时 + 外部 signal 取消，返回解析后的 json */
const callTool = async (conversationId, tool, args, signal, toolCallId) => {
  const body = { conversationId, tool, args: args ?? {}, nativeCaller: true }
  if (toolCallId !== undefined) body.toolCallId = toolCallId
  const ac = new AbortController()
  if (signal?.aborted) ac.abort()
  const timer = setTimeout(() => ac.abort(), TOOL_TIMEOUT_MS)
  const onAbort = () => ac.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const res = await fetch(TOOL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ac.signal,
    })
    const text = await res.text()
    let json
    try { json = JSON.parse(text) } catch { json = undefined }
    if (ac.signal.aborted && !signal?.aborted) throw new Error(`timeout after ${TOOL_TIMEOUT_MS}ms: ${tool}`)
    return { ok: res.ok, status: res.status, json }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

const partialOutcomeNote = (blocksCreated) => {
  const created = blocksCreated !== undefined ? `${blocksCreated} block(s) created; ` : ''
  return `[acp-result: PARTIAL — ${created}some requested range(s) were NOT folded. Retry ONLY the failed range(s) listed above; do not re-fold the ranges that were applied.]`
}

/** 与 bili 的 forwardTool 等价的结果解读：outcome failure/refused 视为工具失败，partial 追加提示 */
const readOutcome = (data) => {
  const outcome = data?.outcome
  const blocksCreated = typeof data?.blocksCreated === 'number' ? data.blocksCreated : undefined
  let text = typeof data?.result === 'string' ? data.result : ''
  if (outcome === 'partial') text += `\n${partialOutcomeNote(blocksCreated)}`
  return { text, failed: outcome === 'failure' || outcome === 'refused' }
}

const success = (text) => ({ isError: false, value: text, content: [{ type: 'text', text }] })
const failure = (text) => ({ isError: true, error: { message: text }, content: [{ type: 'text', text }] })

const isUnknownConversation = (message) => typeof message === 'string'
  && /unknown plugin conversation|no model request has arrived/i.test(message)

/**
 * 用账本真在用的 id 调用 ACP 工具。
 * 顺序：先 h:session 哈希（DS Bot 改写后代理账本登记的 id），404 unknown 时回退原始 id。
 * 只有"会话不存在"才回退——其他错误（参数错误、refused、超时）绝不用另一个账本重试，
 * 避免 compress 这类写操作被执行两次。
 */
const forwardAligned = async (raw, tool, args, signal, toolCallId) => {
  const hash = learned.get(raw) ?? hashOf(raw)
  const candidates = hash !== raw ? [hash, raw] : [raw]
  let lastMessage = 'unknown plugin conversation'
  for (const id of candidates) {
    const { ok, status, json } = await callTool(id, tool, args, signal, toolCallId)
    if (ok && json?.ok) {
      const out = readOutcome(json)
      if (id !== raw) learn(raw, id)
      log('tool', tool, raw, '->', id === raw ? 'raw' : 'hash', out.failed ? 'failed' : 'ok')
      return out.failed ? failure(out.text) : success(out.text)
    }
    const message = json?.error ?? `bili proxy tool ${tool} failed (${status})`
    lastMessage = message
    if (!isUnknownConversation(message)) {
      log('tool-error', tool, id, String(message).slice(0, 300))
      return failure(`bili proxy tool ${tool} failed (${status}): ${message}`)
    }
    log('tool-miss', tool, id === raw ? 'raw' : 'hash', String(message).slice(0, 200))
  }
  return failure(`bili proxy tool ${tool} failed (404): ${lastMessage}`)
}

export const apply = (ctx) => {
  try {
    if (!ctx || typeof ctx.inject !== 'function' || typeof ctx.on !== 'function') {
      log('apply without cordis ctx; nothing installed')
      return
    }
    const onEvent = ctx.on.bind(ctx)

    // 学习 DS Bot 实际使用的 hash（若它以后改算法，实测映射优先于本地公式）
    ctx.inject(['llm'], () => {
      onEvent('llm/stream', (options, next) => {
        try {
          const sid = options && options.sessionId
          if (typeof sid === 'string' && sid.startsWith(H_SESSION) && ctx.agents && typeof ctx.agents.currentInitiator === 'function') {
            const raw = ctx.agents.currentInitiator()?.session?.id
            if (typeof raw === 'string' && RAW_ID.test(raw)) learn(raw, sid)
          }
        } catch {}
        return next()
      })
    })

    // 工具级 id 对齐：不碰 globalThis.fetch，不影响 bili 的模型接管
    ctx.inject(['tools'], () => {
      onEvent('tools/execute', async (exec, next) => {
        const tool = exec?.name
        if (!ACP_TOOLS.has(tool)) return next()
        const raw = exec?.agent?.session?.id
        if (typeof raw !== 'string' || !RAW_ID.test(raw)) return next()
        try {
          return await forwardAligned(raw, tool, exec.arguments, exec.signal, exec.callId)
        } catch (err) {
          // 桥接自身出错时退回原路径，绝不比现状更糟
          log('tool-exception', tool, err && err.message ? err.message : String(err))
          return next()
        }
      })
    })
    log('bridge v3 installed: tools/execute alignment (fetch untouched)')
  } catch (err) {
    log('apply failed', err && err.message ? err.message : String(err))
  }
}
