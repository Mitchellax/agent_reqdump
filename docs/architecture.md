# 架构与可扩展性评估

## 1. 三层保真度模型

"原始 payload"在不同场景含义不同，agent_reqdump 用显式的 `fidelity.level` 区分：

| 层级 | 含义 | 来源 | 精确性 | 可用范围 |
|---|---|---|---|---|
| `logical` | provider 无关的请求：`{ provider, model, config, adapterDefaults, tools, messages, systemPrefix }` + 响应与 usage | harness 自身的 session 日志（DSH：`request/header` + surface 投影） | **精确**（DSH 不变量 Model-visible ⟺ logged） | 任何"模型可见内容可从日志重建"的 harness |
| `wire-ported` | 具体 API 风格的 HTTP body + headers + URL（Anthropic Messages / OpenAI Chat Completions） | 移植 harness 的 adapter 序列化代码 | 高；`fidelity.notes` 列出每一处偏差（图片/文件占位、无 replay 签名的 reasoning 省略、harness 私有元数据字段省略） | 每个 adapter / API 风格一个移植 |
| `captured` | 真实 HTTP body 字节 | 代理录制、插件逐字记录（DSH web-search 插件）、网关日志 | 字节级 | harness 无关，但需要事前接入 |

`wire-ported` 的图片保真度取决于来源：磁盘日志只有附件引用（→ DSH 句柄文本）；
导入的 `/export` ZIP 带附件字节（→ base64 嵌入，与 adapter 的 inline 回退一致）。

诊断"模型服务精度异常"的典型路径：`logical` 确认 harness 发了什么 → `wire-ported`
生成可回放 body → 对比可疑服务与参考服务的输出。需要字节级证据（如怀疑网关改写）时
走 `captured`。

## 2. 规范中间表示（CIR v1）

每个模型调用一条记录（`src/dsh/extract.mjs` 产出，JSON）：

```jsonc
{
  "cirVersion": 1,
  "harness": "dsh",                      // 未来: "litellm" | "claude-code" | "codex" | "otel"
  "kind": "conversation" | "auxiliary",  // 主循环请求 / 辅助调用（title、compaction、web-search）
  "session": { "id", "cwd", "formatVersion", "agentPreset", "parentSession", "isSeeded" },
  "turn": 7, "step": 3,                  // harness 内的定位坐标
  "seq": { "stepStart", "dispatch", "inputFrom", "inputTo", "stepEnd" },   // 日志坐标
  "time": { "stepStart", "request", "firstChunk", "settled" },
  "route": { "provider", "model", "contextWindow", "systemPromptUpdate", "headerSeq", "contextSeq" },
  "request": {
    "config": { "provider", "model", "reasoningEffort?", "maxTokens?", "temperature?", "stop?" },
    "adapterDefaults": { "reasoningEffort"?: true, "maxTokens"?: true } | null,
    "tools": [ { "name", "description", "parameters", "deferLoading?" } ],
    "header": { "seq", "reason", "startsSeries" } | null,
    "context": { ... } | null,
    "headerSystem": string | null,       // v0–v2 布局
    "systemPrefix": string,
    "messages": [ { "seq", "time", "role", "id", "source", "content": [blocks], "toolCallId?", "isError?", "replayState?" } ],
    "stats": { "messageCount", "roleCounts", "toolCount", "approxChars" }
  },
  "response": { "seq", "finish", "failure", "usage", "content", "interrupted", "replayState", "attempts": [...] },
  "fidelity": { "level": "logical", "exact": true, "notes": [...] },
  "wire": {                               // 可选，由 wire 层附加
    "api": "anthropic-messages" | "openai-chat",
    "protocol": "anthropic-messages" | "openai-completions",
    "adapter": "deepseek" | "pi-ai",
    "url", "headers": { ... "$PLACEHOLDER" ... }, "body": { ... },
    "fidelity": { "level": "wire-ported", "exact", "notes": [...] }
  }
}
```

设计要点：
- `request.messages` 已归一化为 v4 语义（tool result 是 `role:'tool'`），与日志版本无关。
- `seq` 坐标让每条记录可以回指到原日志事件，便于审计。
- `route` 同时记录 header 与 context 两处来源；响应侧 `replayState.response.api` 记录实际使用的 wire 协议。
- 凭据永远以 `$ENV_NAME` 占位，库不读 credential 存储。

## 3. 模块划分

```
src/
  zstd-frames.mjs        多帧 zstd 解码（Node 原生 zstd 逐帧）
  zip.mjs                /export ZIP 读取（store + deflate）
  store.mjs              导入 store：ZIP / JSONL / 目录 → ~/.agent_reqdump/imports/<id>/（原样存档 + import.json 索引）、附件解析
  dsh/
    locate.mjs           ~/.dsh/sessions 布局、按 id/cwd/最新定位
    log.mjs              JSONL / zstd / ZIP → { header, events, warnings }
    surface.mjs          surface 投影（append / 位置 replace）、消息归一化、stream 结果
    extract.mjs          scanSession（step 描述符）→ recordForStep（按需物化 CIR）；selectRecords
    profile.mjs          cordis.patch.yml 子集解析 → route
  wire/
    handles.mjs              DSH 图片/文件句柄文本（移植 dsh-llm content.ts）
    anthropic-messages.mjs   移植 dsh-llm-deepseek serialize.ts
    openai-chat.mjs          移植 dsh-llm-pi-ai context.ts + pi-ai openai-completions.js
    index.mjs                协议选择、endpoint 拼接
    replay.mjs               curl / PowerShell / python 片段
  cli.mjs                sessions | import | extract | show
  index.mjs              公共 API
skills/agent_reqdump/   SKILL.md + shim + references（DSH / Claude Code / Codex 均可发现的 skill 目录）
```

导入 store 布局（`$AGENT_REQDUMP_STORE`，默认 `~/.agent_reqdump/imports`）：

```
<store>/<session-id>/
  dsh-session.zip        /export 原包，字节不变（或 session.vN.jsonl[.zstd]）
  import.json            来源路径/大小/mtime、每个日志（根 + subagents/*）的 turns/steps、附件计数
```

`--session <id>` 先查磁盘 session，再查 store（含子 agent）；导入包里的 `media/<id>.<ext>`
按 attachmentId 的 sha256 匹配，供 wire 层嵌入。

依赖：**零运行时依赖**，Node ≥ 22.15（原生 zstd）。

## 4. 新增一个 harness / framework 的接入契约

实现一个 extractor 只需产出 CIR 记录；wire 层与 CLI 自动复用。

```js
// src/<harness>/extract.mjs
export function extractRequests(source) {
  // source: 已加载的日志/数据库行/OTLP 记录
  return { records: [cirRecord, ...], steps: [], warnings: [] };
}
```

| 候选 | 日志能满足 `logical`？ | 说明 |
|---|---|---|
| **DSH** | ✅ 精确 | 已实现 |
| **LiteLLM proxy** | ⚠️ 取决于配置 | SpendLogs（Postgres `LiteLLM_SpendLogs`）有 `messages`、`response`、`model`、`api_base`、`request_tags`、`metadata`，但需 `store_prompts_in_spend_logs=true`；`tools`/`system`/采样参数不一定完整，需用 `proxy_server_request` / `on_pre_api_call` hook 把完整 body 落成 JSONL 才能到 `logical`。wire 层：LiteLLM 发给上游的 body 由其 provider adapter 生成，与 DSH 的 pi-ai 情况同构——要么移植、要么 hook 处 `captured` |
| **OTel GenAI spans / OTLP logs** | ⚠️ | `gen_ai.input.messages`、`gen_ai.request.model` 等属性（语义约定仍在实验期）；DSH 的 `dsh-session-telemetry-otel` 只在 feedback 时导出 session 事件，不是请求体。适合做 `captured`/`logical` 的传输层 |
| **Codex CLI** | ✅ 基本可以 | rollout JSONL 有 `response_item`（消息级）、`turn_context`（model/effort）、developer instructions；tool schema 在 `session_meta`/`response_item` 中 |
| **Claude Code** | ❌ | JSONL 只有消息，无 system prompt / tool schema 快照；只能 `<system-reminder>` 级别的近似，或走代理 `captured` |
| **任何 harness → `captured`** | ✅ 字节级 | 把 `baseURL` 指向本地录制代理（DSH：`DEEPSEEK_BASE_URL` / pi-ai provider `baseURL`），或把 LiteLLM proxy 放在中间读其日志。这是唯一 harness 无关的"真·原始 payload"路径 |

结论：**可扩展性好的部分**是 CIR + wire 层 + CLI（与 harness 无关）；**每个 harness 必须单独做的部分**是 extractor；对不满足"可从日志重建"的 harness，`captured` 代理是兜底。建议路线：

1. （现在）DSH extractor + 两种 wire 移植 + skill。
2. `captured` 录制代理（~200 行，Node `http` + 转发 + 落盘 JSONL），同时解决 LiteLLM 与其他 harness。
3. LiteLLM extractor：读 SpendLogs 或 callback JSONL → CIR（`harness: "litellm"`），并补 `openai-responses` wire。
4. Codex rollout extractor；Claude Code 仅 `captured`。
5. 回放对比工具：同一 body 对两个 endpoint 各跑 N 次，diff 输出（精度异常定位的最后一步）。

## 5. 性能模型

成本分三段，只有第三段随请求大小增长：

| 阶段 | 复杂度 | 82 轮 / 1653 步 / 29.6 MB 日志实测 |
|---|---|---|
| 加载解码（zstd 多帧 / ZIP inflate + `JSON.parse`） | O(日志字节) | 326 ms，heap ~200 MB（事件对象是内存下限） |
| `scanSession`：一次遍历，记录每个 step 的坐标 + surface 引用快照 | O(事件数 + Σ surface 长度) 个引用拷贝 | **5 ms** |
| `recordForStep`：物化一个 step（归一化消息、统计、wire） | O(该 step 的 surface) | **1 ms** |

因此 `extract --turn T --step S` 的耗时 ≈ 解码时间，与 session 有多少步无关；
`--format summary` 对全部 1653 步只做扫描（2 ms）。全量物化（`extractRequests`）
仍保留给小日志和测试：1653 条记录 171 ms。

曾经的反模式（已删除）：每步对所有消息 `JSON.stringify` 估算大小——1653 步 × ~500 KB
产生 GB 级临时字符串，1.5 s 且随步数线性恶化。`approxChars` 现在只累加字符串长度。

## 6. 已知局限

- 图片/文件：磁盘日志只存 durable 引用，wire 中为 DSH 的句柄文本；导入 `/export` ZIP 后
  图片以 base64 嵌入（请求预览尺寸用附件源尺寸近似，harness 可能按路由重缩放/重编码）。
- pi-ai 的 provider 专属字段（`prompt_cache_key`、`chat_template_kwargs`、strict tools、
  `reasoning_details`）仅在 route 的 `compat` 声明时复现。
- `openai-responses` / Gemini / Bedrock 等 pi-ai 协议暂无 wire 移植。
- compaction summarizer 的 prompt 不在日志中，只能给出 route/limits/usage。
- `cordis.patch.yml` 的解析是缩进子集解析器；DSH 若改写格式需要跟进。
