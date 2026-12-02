# agent_reqdump

Rebuild the model requests behind an agent-harness session — starting with
[DeepSeek Harness (DSH)](https://github.com/DeepSeek-Harness) — and emit replayable
wire bodies for model-service debugging.

当 DSH 里模型表现异常（精度异常、工具参数错、拒答、效果变差）时，`agent_reqdump` 把那一轮
**真实发给模型的请求**从本地 session 日志里重建出来：provider 无关的逻辑请求（system
prompt、消息、tool schema、采样参数）+ 可直接回放的 wire body（Anthropic Messages /
OpenAI Chat Completions）+ curl / PowerShell / python 片段，用来对比可疑服务与参考服务，
判断问题在模型服务侧还是 harness 侧。

## 为什么能重建

DSH 的 session 日志有一条不变量：**Model-visible ⟺ logged**。`request/header` 保存
call config、adapter 默认值和完整 tool schema；消息以 append/replace 的 surface 事件
记录；一个 agent step 就是一次模型调用，其输入就是 dispatch 时刻的 surface 状态。
缺的只是 adapter 的 wire 序列化——`agent_reqdump` 直接移植了它。

## 安装

要求 Node ≥ 22.15（原生 zstd），零依赖。

```sh
git clone https://github.com/Mitchellax/agent_reqdump.git
cd agent_reqdump && node --test            # 单元测试；AGENT_REQDUMP_TEST_REAL=1 时额外跑本机 ~/.dsh/sessions 回归
```

作为 DSH / Claude Code / Codex skill 安装（目录联接，skill 目录只是 shim）：

```powershell
New-Item -ItemType Junction -Path "$env:USERPROFILE\.agents\skills\agent_reqdump" -Target "D:\path\to\agent_reqdump\skills\agent_reqdump"
# 或项目级：D:\dsh\.dsh\skills\agent_reqdump
```

## 使用

```sh
node src/cli.mjs sessions                                   # 列出 session：磁盘上的 + 已导入的（最新在前）
node src/cli.mjs import "C:\Users\me\Downloads\dsh-session-xxxx.zip"   # 导入下载好的 session（也可以传目录）
node src/cli.mjs extract --session 84cd9a4b --turn 81 --last-step --no-stream   # 导入后按 id 取，根 session 和子 agent 都行
node src/cli.mjs extract --last 3                           # 当前/最新 session 的最后 3 轮 → ~/.agent_reqdump/out/<id>/
node src/cli.mjs extract --steps 2 --no-stream --out D:\tmp # 最后 2 次模型调用，stream:false
node src/cli.mjs extract --turn 7 --step 3                  # 精确定位一个 step
node src/cli.mjs extract --session 89fd1135 --kind all --format summary
node src/cli.mjs extract "C:\Users\me\Downloads" --turn 81 --last-step   # 目录/ZIP 直接用，不导入
node src/cli.mjs show ~/.agent_reqdump/out/<id>/turn-7.step-3.json --as body   # 打印 body 文件路径；--stdout 才打印内容
```

导入的 session 原样保存在 `~/.agent_reqdump/imports/<id>/`（`dsh-session.zip` + `import.json` 索引），
重复导入同一文件是 no-op。导入包里的附件会用到 wire body：图片以 base64 嵌入，而不只是句柄文本。

> ⚠️ **跨 session 隔离**：提取产物是*另一个 session 的完整对话*。输出默认落在工作区之外的
> `~/.agent_reqdump/out/<id>/`；`--format json|jsonl` 和 `show --as body` 只写文件、只打印路径，
> 内容进 stdout 必须显式加 `--stdout`。在 DSH 里通过 agent 使用时，这些内容一旦进入当前 session 的
> 上下文，模型就可能被带偏（已实测：问 A 答 B）。SKILL.md 里有对应的 agent 规则。

性能：扫描一个 1653 步、30 MB 的日志约 5 ms，只有选中的 step 会被物化（~1 ms/步），
耗时主要是解码本身（~0.3 s）。详见 docs/architecture.md §5。

输出（每个 step）：

| 文件 | 内容 |
|---|---|
| `turn-K.step-S.json` | 完整记录：route、config、tools、messages、response/usage、fidelity notes、`wire` |
| `turn-K.step-S.body.json` | wire body（要 POST 的内容） |
| `turn-K.step-S.curl.sh` / `.replay.ps1` / `.replay.py` | 回放片段，凭据为 `$ENV_NAME` 占位；`.replay.py` 是一键测试器——SSE 流自动拼回等价非流式响应（文本/reasoning/tool_calls/usage/finish），另存 `*.response.json` 与原始 `*.sse.txt`，并标注截断流、未映射 delta 字段、首 token 延迟等流式专属问题 |
| `index.json` | 本次导出索引、来源路径、警告 |

> ⚠️ 输出包含完整的 system prompt、用户数据与工具输出。不要提交、不要粘贴到聊天里。

## 保真度

| `fidelity.level` | 含义 |
|---|---|
| `logical` | DSH 保证可重建的 provider 无关请求，**精确** |
| `wire-ported` | 移植 DSH adapter 得到的 HTTP body；`notes` 列出偏差（图片/文件占位、无 replay 签名的 reasoning 省略、harness 私有字段省略、baseURL 未知） |
| `captured` | 插件逐字记录的 body（目前仅 web-search） |
| `metadata` | 仅 route/usage（compaction） |

## 扩展到 LiteLLM / 其他 harness

核心是 harness 无关的 CIR + wire 层 + CLI；每个 harness 只需实现一个产出 CIR 的
extractor。详见 [docs/architecture.md](docs/architecture.md)（含 LiteLLM、Codex、
Claude Code、OTel 的可行性评估与路线图）。

## 文档

- [docs/research.md](docs/research.md) — GitHub 社区调研与 DSH 能力分析
- [docs/architecture.md](docs/architecture.md) — 三层保真度模型、CIR schema、接入契约
- [skills/agent_reqdump/SKILL.md](skills/agent_reqdump/SKILL.md) — skill 使用说明
- [skills/agent_reqdump/references/dsh-session-log.md](skills/agent_reqdump/references/dsh-session-log.md) — DSH 日志格式笔记

## License

MIT
