# dsh-bili-sid-bridge

> 备注：修 billion-context × DS Bot 的 ACP 工具 404：DS Bot 在 llm/stream 把 sessionId 改成 h:session:<sha256>，bili 工具仍按原始 session- 查账本。本插件用 cordis tools/execute 拦截 ACP 工具，先按哈希调本机代理、404 回退原始 id；不碰 fetch，不改三方文件。

## 它解决什么

- `billion-context` 按 `llm/stream` 的 `options.sessionId` 登记会话账本。
- `DS Bot`（0.4.6，`src/host/chatgpt.js` 的 `cacheAffinitySession`）把这个 `sessionId` 改写成 `h:session:<sha256>`（缓存亲和键），于是代理按 `h:` 记账。
- bili 自己的工具实现（`dist/agent/dsh-native.js` 的 `toolDefinition`）取的是 `exec.agent?.session?.id` —— 原始 `session-<uuid>` —— 再 POST 到 `/__bili/plugin/tool`。账本是 `h:`、查找用 raw → 恒 `404 unknown plugin conversation`，四个上下文工具一起失效。

## 它做什么（v3）

- `ctx.on('tools/execute', …)`：只拦截 `acp_status` / `acp_cache` / `compress` / `decompress` / `search_context` / `acp_retire` / `acp_restore` / `acp_rewrite` / `acp_retrieve` / `acp_rule` / `acp_read_original_image`，其余工具直接 `next()`（`absorb`、`run_code` 是 wire 侧工具，不拦，避免误伤同名工具）。
- 对拦截到的调用，自己向 `http://127.0.0.1:18788/__bili/plugin/tool` 发同样的请求（`nativeCaller:true`、带 `toolCallId`、60s 超时、跟随 `exec.signal` 取消），并按 bili 的 `forwardTool` 规则解读 `outcome`（`failure`/`refused` → 工具失败；`partial` → 追加 PARTIAL 提示），返回标准 `ToolExecutionResult`。
- 会话 id 候选顺序：**先用 `h:session:<sha256(JSON.stringify(["session", raw]))[:54]>`**（与 DS Bot `cache-key.js` 完全同式），只在代理回答 `unknown plugin conversation` 时才回退原始 id。其他错误绝不换账本重试，避免 `compress` 这类写操作执行两次。
- 另挂一个只读的 `llm/stream` 观察者：一旦看到 DS Bot 实际派发的 `h:` id，就记住 raw→hash 实测映射，优先于本地公式（DS Bot 改算法也能跟上）。

## 它不做什么

- **不碰 `globalThis.fetch`**（v2 的教训见下），因此不影响 bili 的模型请求接管与自动折叠。
- 不改 `billion-context`、`DS Bot`、DSH 的任何文件；不注册 provider、不写配置，只追加自己的日志文件。
- 没有定时器；唯一的网络请求就是本机代理的工具调用。

## 安装（profile: desktop）

1. 把本仓库克隆到任意目录，例如 `<path-to-this-plugin>`。
2. `profiles/desktop/package.json`：`dependencies` 加 `"dsh-bili-sid-bridge": "link:<path-to-this-plugin>"`，`dsh.profile.bundles` 加 `"dsh-bili-sid-bridge"`。
3. 在 profile 目录跑 `pnpm install`。
4. 重启 DSH。

## 卸载

删掉上述两行 → `pnpm install` → 删本目录 → 重启。DS-Bot#2958 修好后可直接删。

## 为什么不再"占据最外层 fetch"（v2 的事故）

`billion-context` 的 `dist/agent/dsh-native.js` 用 getter/setter 访问器独占 `globalThis.fetch`（`installFetchChain`）。v2 用 `Object.defineProperty` 抢最外层 + 2s rearm，结果 bili 的 chain 被挂到桥接下面、其自愈逻辑（#1158）失效，自 2026-12-04 21:42 起**所有会话的模型请求都不再经过 bili**（日志再无 forward POST）。已回滚并改为工具分发拦截：`tools/execute` 是 DSH 官方 waterfall（`@deepseek-ai/dsh-tools` 的 contracts.ts / docs/subsystems/tools.md），与 fetch 链完全无关。

## 已知限制：acp_read_original_image 的图像字节

bili 代理内部 `executeReadOriginalImage` 会返回 `{ text, image:{base64,mediaType} }`，但 `/__bili/plugin/tool` 的 HTTP 响应体只序列化 `{ok,tool,conversationId,outcome,blocksCreated,result,retrievalExport}` —— **不带 image**。所以经 DSH 原生工具调用时，拿到的是文字收据 + `Local copy: <path>`，图片不会自动附在工具结果里（这是 bili 原生通道的行为，不是桥接丢图）。要看原图，把该路径交给 `read_image` 即可；代理内 wire 侧的图像注入不受影响。

## 验证

```bash
# 语法
node --check lib/index.js

# 用真实代理验证"工具被拦截 + raw 改写到 hash 账本"（只读 acp_status，无写操作）
node test/verify-tools.mjs <session-...>
```

期望：输出 `isError: false`，且文本里是该会话的 CONTEXT BREAKDOWN，而不是 `404 unknown plugin conversation`。日志默认写到系统临时目录的 `dsh-bili-sid-bridge.log`（可用 `BILI_BRIDGE_LOG` 覆盖），里面有 `bridge v3 installed` / `tool acp_status session-… -> hash ok`。

重启 DSH 后，在任意会话直接调用 `acp_status` 即可确认生效。
