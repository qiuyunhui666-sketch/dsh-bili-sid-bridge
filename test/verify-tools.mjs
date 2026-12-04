// 用真实代理验证 v3：tools/execute 拦截 + raw session id 改写到 h:session 账本。
// 只调用只读的 acp_status，不做任何压缩写操作。
import { apply } from '../lib/index.js'

const RAW = process.argv[2]
if (!RAW) {
  console.error('usage: node test/verify-tools.mjs <session-...> [tool] [json-args]')
  process.exit(2)
}
const TOOL = process.argv[3] || 'acp_status'
const ARGS = process.argv[4] ? JSON.parse(process.argv[4]) : {}

const handlers = new Map()
const ctx = {
  inject(_services, fn) { fn() },
  on(event, fn) { handlers.set(event, fn) },
  agents: { currentInitiator: () => ({ session: { id: RAW } }) },
}

apply(ctx)

const execute = handlers.get('tools/execute')
if (typeof execute !== 'function') {
  console.error('FAIL: tools/execute handler was not registered')
  process.exit(1)
}

const result = await execute(
  {
    name: TOOL,
    arguments: ARGS,
    agent: { session: { id: RAW } },
    callId: 'verify-tools-1',
    signal: new AbortController().signal,
  },
  async () => ({ isError: true, error: { message: 'fell through to next()' }, content: [{ type: 'text', text: 'fell through to next()' }] }),
)

const text = (result.content || []).map((b) => b.text || '').join('\n')
console.log('isError:', result.isError)
console.log('--- result (first 1200 chars) ---')
console.log(text.slice(0, 1200))
console.log('--- verdict ---')
if (/unknown plugin conversation|fell through/.test(text)) {
  console.log('FAIL: still unknown conversation, or handler did not intercept')
  process.exit(1)
}
// isError 也可能是工具自身的正常回答（例如 acp_read_original_image 拒绝一个无效 ref），
// 只要到达了工具逻辑、不再是 unknown conversation，就说明 id 对齐成功。
console.log(`PASS: intercepted and resolved against the real ledger (isError=${result.isError})`)
