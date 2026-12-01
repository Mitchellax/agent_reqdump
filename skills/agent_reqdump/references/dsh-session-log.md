# DSH session log on disk (0.2.2-rc.3)

Verified against the installed `@deepseek-ai/dsh-session*` packages and real logs.

## Location

```
$DSH_HOME (default ~/.dsh)/
  sessions/--<project-key>--/<encoded-session-id>/session[.vN].jsonl[.zstd]
  profiles/<profile>/cordis.patch.yml        # provider routes (pi-ai providers, DeepSeek adapter, default model)
```

- Project key: cwd with `/ \ :` → `-`, trimmed, wrapped in `--…--` (`D:\dsh` → `--D-dsh--`).
- One directory per session; the **numerically highest** `vN` is the live generation
  (v4 current; v3/v0 files remain until DSH resumes and migrates them).
- `.zstd` is the default: a concatenation of independent zstd frames — one header frame,
  then one frame per durable append batch. `zlib.zstdDecompressSync` stops after the first
  frame; walk frames (RFC 8878) and decode each.
- `compression: 'none'` writes plain JSONL. A `/export` in the GUI downloads a ZIP with the
  decoded `session.vN.jsonl` plus sub-sessions and attachments.

## Physical lines

Line 1 is the header: `{ type:'session', version, id, createdAt, cwd?, parentSession?, isSeeded, delegationDepth, origin?, agentPreset? }`.
Each following line is one event: `{ type, seq, time, data, surfaceOp?, sourceEventSeqs?, ignorable? }`.

## Event vocabulary that matters for requests

| Type | Role in reconstruction |
|---|---|
| `request/header` | `{ header: { config: {provider, model, reasoningEffort?, maxTokens?, temperature?, stop?}, adapterDefaults?, tools?: ToolSchema[] }, reason: 'initial'|'resume'|'change'|'series', startsSeries? }`. The latest snapshot before dispatch is the request header. |
| `request/context` | `{ provider, model, contextWindow?, systemPromptUpdate? }` — route metadata, logged only when it changes. |
| `system/message` | The rendered system prompt as surface node 0 (later nodes on `in-history` routes). |
| `user/message` | Human input or injected context (`source.kind`: `user`, `runtime-context`, `skill-catalog`, `time-context`, `compact-checkpoint`, `plugin`…). **`data` is the message itself** (`{ role, content, source, id }`); every other surface event wraps it in `data.message`. |
| `developer/message` | Tool additions/removals (`headerSeq` points at the header defining them). |
| `assistant/message` | The settled reply: `message.content` (text / reasoning / tool-call blocks), `message.source.replayState`, compact `stream[]`, `usage`, `interrupted?`. |
| `assistant/attempt` | A failed/cancelled attempt; `stream` ends with `finish.reason.kind = 'error'|'aborted'` + `failure`. |
| `tool/call`, `tool/result` | v4: `message.role:'tool'`, `toolCallId`, `content`, `isError`. v0–v3: `message.role:'user'` with `content:[{type:'tool-result', toolCallId, content, isError}]`. |
| `turn/start|end`, `step/start|end` | One step = one model call; `data.turn`, `data.step`. |
| `session/title-llm-request` | Auxiliary call, logged in full (`system`, `messages`, `route`, `maxTokens`). |
| `compaction/summary` | Summarizer call: route, `maxTokens`, `usage`, `shadowedRange`; prompt not logged. |
| `web/deepseek-search-llm-request` | `endpoint`, `apiVersion`, `body` verbatim. |
| `compaction/prune`, `compaction/start|end`, `llm/retry*`, `session/end-seed` | Log-only markers. |

## Surface projection

- `surfaceOp: 'append'` adds a node. `{ op:'replace', startSeq, endSeq }` (v0: `start`/`end`)
  replaces the **positional range** from the current node with `startSeq` to the current node
  with `endSeq`, inclusive; earlier replacements may have put nodes with larger seqs inside
  that range (pruner output), so compare positions, not seq values. `sourceEventSeqs` cites
  every replaced node and doubles as a self-check.
- A step's request input is the surface state at its first `assistant/message|attempt` event;
  every retry re-sends that same input.

## Not in the log

HTTP body bytes, headers, image/file wire bytes (Files ids, base64), `dsh_session_log` /
`dsh_plugin_packages` metadata fields, attribution headers. The wire body is produced by the
adapter at dispatch: `dsh-llm-deepseek/src/serialize.ts` (Anthropic Messages,
`https://api.deepseek.com/anthropic/v1/messages`) or `dsh-llm-pi-ai` → pi-ai
(`dist/api/openai-completions.js`) for OpenAI-compatible routes.
