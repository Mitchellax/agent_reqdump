# 调研：从 agent harness session 中提取原始模型请求

> 调研日期 2026-12-01。`web_search` 在本次会话中因 API 认证失败不可用，以下结论基于
> GitHub Search API（`api.github.com/search/repositories`）多轮查询、以及对本机安装的
> DSH 0.2.2-rc.3 源码/文档的直接阅读。博客、Issue、非 GitHub 渠道未覆盖。

## 1. 结论

1. **没有现成的开源方案**能从 DSH session 中重建发给模型的请求体。GitHub 上 DSH 生态
   很活跃（topic `deepseek-harness` / `dsh-plugin`），但头部项目都是 provider 切换器、
   桌面壳、免费模型插件、设计工具等，没有一个做 session → request payload。
2. 其他 harness 有大量"session 导出"项目（Claude Code / Codex），但目标都是
   **transcript → Markdown/交接报告**，不重建 system prompt + tools + 采样参数，更不产
   出可回放的 wire body。
3. 真正记录"每一次 LLM 调用的完整请求"的项目（FlightBox、ThreadlineLM、wiretruth、
   downshift、llm-space 等）都是 **代理/网关或运行时侧录制**，不是从 harness 自身的
   session 存储重建；它们与本项目互补而非替代。
4. LiteLLM 侧：proxy 的 SpendLogs、callback（`on_pre_api_call`、`proxy_server_request`）、
   OTel/Langfuse 回调都能拿到请求，但没有独立的"从日志导出可回放 body"的成熟工具
   （唯一的 LiteLLM log viewer `LiteLog` 是 macOS 原生 app，0 star）。
5. DSH 自身的设计让"从 session 重建"比其他 harness 更可靠：**"Model-visible ⟺ logged"**
   是核心不变量，`request/header` 记录 call config + tool schemas，surface 事件按
   append/replace 折叠成模型看到的消息序列。缺的只是 wire 级序列化，而序列化逻辑就在
   adapter 源码里，可以移植。

→ 决定：自建仓库 `agent_reqdump`，以 DSH 为第一个 extractor，核心抽象做成 harness 无关。

## 2. GitHub 检索结果

### 2.1 DSH 生态（topic: deepseek-harness / dsh-plugin）

| 项目 | ★ | 定位 | 与本需求的关系 |
|---|---:|---|---|
| [farion1231/cc-switch](https://github.com/farion1231/cc-switch) | 158k | Claude Code / Codex / OpenCode / DSH 的 provider 切换桌面工具 | 配置管理，不涉及 session |
| [nexu-io/open-design](https://github.com/nexu-io/open-design) | 110k | 协作设计 agent 工作区，DSH 插件形态 | 无关 |
| [Ebony-Vinyl/dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model) | 92k | 免费模型 provider 插件 | 无关 |
| [dataelement/dsh-desktop](https://github.com/dataelement/dsh-desktop) | 20k | DSH 桌面版壳 | 无关 |
| [bradleyFrancis/dsh-llm-third-party-native](https://github.com/bradleyFrancis/dsh-llm-third-party-native) | 0 | 把 OpenRouter/LiteLLM/自建 Anthropic 兼容端点接到 DeepSeek 原生 adapter | 证明"自定义 baseURL + adapter"是常见用法；其 "clean reasoning replay" 说明 replay state 是社区关心的点 |
| [tt-a1i/archify](https://github.com/tt-a1i/archify) | 102k | 架构图 skill（标注 DSH 兼容） | 无关 |

检索 `dsh session`、`deepseek harness session export`、`dsh payload` 等组合均无命中。

### 2.2 其他 harness 的 session 导出工具

| 项目 | 做什么 | 为什么不够 |
|---|---|---|
| [romular21/agent-session-extractor](https://github.com/romular21/agent-session-extractor) | Claude Code / Codex / OpenClaw session log → Markdown | 只做 transcript；丢 system prompt、tools、采样参数 |
| [alexgs/claude-code-transcript-export](https://github.com/alexgs/claude-code-transcript-export)、[philipli1995/claude-session-extract](https://github.com/philipli1995/claude-session-extract)、[ARCJ137442/claude-code-session-extract-skill](https://github.com/ARCJ137442/claude-code-session-extract-skill) | 同上，部分以 skill 形式发布 | 同上 |
| [silveroxides/preserve-session-context](https://github.com/silveroxides/preserve-session-context)、[ARCJ137442/codex-rollout-extract-skill](https://github.com/ARCJ137442/codex-rollout-extract-skill)、[JasonCai2024/skill-codex-session-locator](https://github.com/JasonCai2024/skill-codex-session-locator) | Codex rollout JSONL → 上下文交接 | 目标是 handoff，不是请求回放 |
| [Yathousen/codex-trajectory](https://github.com/Yathousen/codex-trajectory)、[revertable/codex-chat-viewer](https://github.com/revertable/codex-chat-viewer) | rollout 查看器 | 可视化，不导出请求 |
| [SKILL-OF/extracting-chat-images](https://github.com/SKILL-OF/extracting-chat-images) | 从 Claude Code JSONL 恢复内嵌图片 | 单点工具 |

注：Claude Code 的 JSONL 不记录 system prompt 与 tool schema 的完整快照，因此即便有
导出工具也无法精确重建请求——这是 DSH 与它们的核心差异。

### 2.3 LLM 调用录制 / 回放 / 可观测

| 项目 | ★ | 方式 | 与本需求的关系 |
|---|---:|---|---|
| [deer-flow/llm-space](https://github.com/deer-flow/llm-space) | 2.2k | 桌面 app：prototype agent、inspect harness step、replay failures | 最接近"定位 harness 哪一步出问题"，但是独立运行时，不读 DSH session |
| [Alexli18/binex](https://github.com/Alexli18/binex) | 64 | 可回放的 agent DAG 运行时 | 需要用它的运行时 |
| [amosjyng/vcr-langchain](https://github.com/amosjyng/vcr-langchain) | 81 | LangChain 的 record/replay | 框架绑定 |
| [he-yufeng/FlightBox](https://github.com/he-yufeng/FlightBox) | 9 | **Record, replay, and diff every LLM call your AI agent makes**（proxy 录制） | 思路最相近；可作为"captured"层的参考实现 |
| [aralde/ThreadlineLM](https://github.com/aralde/ThreadlineLM) | 1 | 离线把 OpenAI-compatible audit log / OTel GenAI span / **LiteLLM 日志**变成时间线与回放聊天 | 证明 LiteLLM 日志→可读轨迹可行；不产出 wire body |
| [kartsan03/wiretruth](https://github.com/kartsan03/wiretruth) | - | 用真实 provider 响应回放检验 SDK 行为 | 测试工具 |
| [ArathiS1/downshift](https://github.com/ArathiS1/downshift) | 0 | 回放 LLM 日志到更便宜模型并对比 | 模型替换场景 |
| [huangyafei/LiteLog](https://github.com/huangyafei/LiteLog) | 0 | LiteLLM 日志查看器（macOS） | 仅查看 |

通用可观测平台（Langfuse、Helicone、OpenObserve 等）也能存请求，但需要把流量接过去，
不解决"事后从 DSH 本地 session 取证据"的问题。

## 3. DSH 自身能力（0.2.2-rc.3）

- `dsh-session`：事件溯源日志，不变量 **Model-visible ⟺ logged**；`request/header`
  保存 call config、adapterDefaults、完整 tool schemas；`foldRequestHeader()` 离线重建。
- `dsh-session-persistence-jsonl`：`~/.dsh/sessions/--<cwd>--/<id>/session.v4.jsonl.zstd`，
  多帧 zstd，默认压缩；`compression: 'none'` 可输出明文 JSONL。
- `dsh-session-log-export`：GUI `/export` 下载 ZIP（解压后的 JSONL + 子 session + 附件）；
  Markdown 复制会**刻意省略** request header 与 system/developer 消息——所以不能用它拿 payload。
- `dsh-tool-session-query`（opt-in）：给模型用的 `session_event_read` 等工具，可读单个事件。
- `dsh-experimental-session-inspector`（Developer tools bundle）：Raw log 表格视图。
- `dsh-llm-deepseek/src/serialize.ts`：Anthropic Messages wire body 的生成逻辑（170 行）。
- `dsh-llm-pi-ai/src/context.ts` + `@earendil-works/pi-ai@1.3.0 dist/api/openai-completions.js`：
  OpenAI Chat Completions wire body 的生成逻辑。
- 不记录：HTTP body 字节、headers、图片/文件 wire 字节、`dsh_session_log` 元数据字段。

## 4. 对本项目的启示

- 分层：**logical（精确，永远可得）→ wire-ported（移植 adapter，带 fidelity notes）→
  captured（代理录制，未来）**。每一层都有自己的适用场景，不要用一个"原始 payload"概
  念含糊过去。
- 对其他 harness/framework：只要其日志满足"模型可见内容可从日志重建"，就能复用同一
  个 CIR 与 wire 层；否则只能走 captured 层。见 `architecture.md`。
