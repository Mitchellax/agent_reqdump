# FAQ

**Which step should I replay?**
The one whose `response` is wrong. The summary table shows `finish` and token counts per
step; open `turn-K.step-S.json` and read `response.content` to confirm. For a bad tool call,
that is the step with `finish: tool-calls` whose `tool-call` arguments are wrong.

**Is the logical request really what the model saw?**
Yes for text. DSH's contract is "Model-visible ⟺ logged": the loop builds every request
from the log and cannot rewrite it. The only model-visible transformations not reproduced
are image/file projections (marked in `fidelity.notes`).

**Why does the OpenAI body have no `max_tokens`?**
Because the harness sent none: the pi-ai adapter forwards `maxTokens` only when the request
carries one, and the agent loop leaves it unset unless the model entry declares a cap.

**Why is `reasoning_content` missing on some assistant messages?**
pi-ai replays reasoning only when the response carried a replay signature
(`replayState.blocks[].thinkingSignature === 'reasoning_content'`). Messages without one were
sent without reasoning by DSH too.

**The URL is null / the provider is not in my profile.**
Run where `$DSH_HOME/profiles/$DSH_PROFILE/cordis.patch.yml` is readable, or pass
`--base-url`. For DeepSeek-official routes the default is `https://api.deepseek.com/anthropic`.

**Can I replay against vLLM directly?**
Yes. Point `URL` in `.replay.py` at `/v1/chat/completions` (or `/anthropic/v1/messages` for
the Messages port) and set `HEADERS['authorization']` to any placeholder the server accepts.
Keep `stream: true` if the anomaly is streaming-related; otherwise `--no-stream`.

**How do I extract a session from another machine?**
In DSH run `/export`, copy the ZIP, then either `agent_reqdump extract <zip> --turn T --step S`
for a one-off, or `agent_reqdump import <zip>` (a directory works too) and use
`--session <id>` afterwards. The import keeps subagent logs and attachments; `sessions`
lists both.

**Can I get the actual image bytes into the replay body?**
Only from an imported `/export` ZIP: `import` the archive and the wire body embeds every
retained image as base64 (OpenAI `image_url` data URL / Anthropic inline `image`), preceded
by DSH's handle text. On-disk logs reference attachments by id without the bytes.

**Streaming responses are hard to diff — how do I get a non-streaming result?**
Run the generated tester: `python turn-K.step-S.replay.py` (terminal, not through the agent).
It assembles the SSE stream back into the equivalent non-streaming response — text,
`reasoning_content`, tool-call arguments stitched from deltas, usage, finish reason — and
saves `*.response.json` + the raw `*.sse.txt`. Streaming-only findings are flagged in the
summary line and inside `agent_reqdump`: no terminal marker or transport cut →
`TRUNCATED-STREAM`; the endpoint ignoring `stream:true`; delta fields it does not map
(`UNMAPPED-DELTA-FIELDS` — check the raw SSE file). To compare against the non-streaming
path of the same service, regenerate the body with `--no-stream` and replay that too.

**The model answered with another session's topic in a fresh session (no agent involved).**
Attribute it before touching anything: `agent_reqdump search " fragment from the wrong answer " --session <fresh-session-id>`.
- `input` match → the request itself carried it; the `source` column names the injector
  (`user` = typed/pasted, `plugin`/`recall`/`runtime-context` = a context-injecting plugin on
  that machine — check its `cordis.patch.yml` and installed plugins).
- `input` clean but `model` match → the request never contained the text and the model produced
  it anyway: a model-service cache/batching bleed (replayed large bodies against the same
  gateway make this far more likely). Replay the clean request from that session's record
  against the suspect service vs a reference service to confirm.
- No match at all → the fragment lives in neither this log's inputs nor outputs; check the
  session that actually produced the wrong answer (the model column in `--format summary`).

**The model started answering about another session's topic after I used this skill.**
The extraction output entered that session's context: a `--format json|jsonl` / `--as body`
run without the file-only defaults, or a `read`/`grep` over the output directory. Nothing
under `~/.dsh` is touched, so DSH's own sessions are unaffected — start a new session (or
compact) to drop the contaminated context, keep to `--format summary`, and leave the
output under `~/.agent_reqdump/out`.

**The source line prints a `~/.dsh/sessions/...` path although I imported the session.**
`--session` resolves disk first, then the import store; a session id can legitimately exist
in both (the live DSH log and an exported archive of it). The source line now prints both
paths with their event counts; when the counts differ it flags `[revisions differ]`. Use
`--source import` to analyze exactly the archive you imported, `--source disk` for the live
log. One zstd file inside a disk session directory is normal: that is the single current
format generation (older generations appear only after DSH migrates the log).

**Does this read credentials?**
No. `apiKeyEnv` names become `$PLACEHOLDER`s; `.credentials.yaml` is never opened.
