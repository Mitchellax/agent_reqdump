// Replay snippets for a wire request. Bodies are written to a sibling file so
// the snippets never inline megabytes of JSON or fight shell quoting.
// The python tester is the one-click path: it POSTs the body and, when the
// endpoint answers with SSE, assembles the stream back into the equivalent
// non-streaming response (text, reasoning, tool calls, usage, finish reason)
// and saves the assembled response plus the raw SSE for endpoint diffing.

function shellSingle(text) {
  return `'${String(text).replaceAll("'", `'"'"'`)}'`;
}

function psSingle(text) {
  return `'${String(text).replaceAll("'", "''")}'`;
}

const BODY_HEADERS = new Set(['content-type', 'authorization', 'x-api-key', 'anthropic-version', 'anthropic-beta', 'x-dsh-auth-token']);

/** Header pairs worth sending in a replay (transport-internal ones are dropped). */
export function replayHeaders(headers) {
  return Object.entries(headers ?? {}).filter(([name]) => BODY_HEADERS.has(name.toLowerCase()) || name.toLowerCase().startsWith('x-') || name.toLowerCase().startsWith('anthropic'));
}

// The python source is a raw template: backslashes must survive verbatim, so no
// escape processing happens here (String.raw); values enter via __PLACEHOLDER__.
const PY = String.raw`#!/usr/bin/env python3
# agent_reqdump one-click tester. POSTs the recorded body; when the endpoint
# answers with SSE, the stream is assembled back into the equivalent
# non-streaming response (text, reasoning, tool calls, usage, finish reason)
# so outputs from two endpoints can be diffed directly. Writes
# <stem>.response.json (assembled) and <stem>.sse.txt (raw stream) next to this
# script. Standard library only; Python 3.8+.
import http.client
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

PROTOCOL = __PROTOCOL__
URL = __URL__
HEADERS = __HEADERS__
BODY = json.loads(Path(__file__).with_name(__BODY_NAME__).read_text(encoding="utf-8"))

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except AttributeError:
    pass


def sse_events(lines):
    # One data line per event; neither OpenAI nor Anthropic split payloads.
    event = None
    for line in lines:
        line = line.rstrip("\r\n")
        if not line or line.startswith(":"):
            continue
        if line.startswith("event:"):
            event = line[6:].strip()
            continue
        if line.startswith("data:"):
            yield event, line[5:].strip()
            event = None


def assemble_openai(events):
    content, reasoning, calls, unmapped = [], [], {}, set()
    finish = usage = None
    ident = {}
    chunks = 0
    terminal = False
    error = None
    for event, payload in events:
        if payload == "[DONE]":
            terminal = True
            break
        try:
            obj = json.loads(payload)
        except ValueError:
            continue
        chunks += 1
        if obj.get("error") is not None:
            error = obj["error"]
            break
        for key in ("id", "model", "created"):
            if obj.get(key) is not None:
                ident.setdefault(key, obj[key])
        if obj.get("usage"):
            usage = obj["usage"]
        for choice in obj.get("choices") or []:
            delta = choice.get("delta") or {}
            if delta.get("content"):
                content.append(delta["content"])
            if delta.get("reasoning_content"):
                reasoning.append(delta["reasoning_content"])
            for call in delta.get("tool_calls") or []:
                slot = calls.setdefault(call.get("index", 0), {"id": None, "type": "function", "function": {"name": None, "arguments": ""}})
                slot["id"] = call.get("id") or slot["id"]
                slot["type"] = call.get("type") or slot["type"]
                fn = call.get("function") or {}
                slot["function"]["name"] = fn.get("name") or slot["function"]["name"]
                slot["function"]["arguments"] += fn.get("arguments") or ""
            if choice.get("finish_reason"):
                finish = choice["finish_reason"]
            # A delta field the assembler did not map is surfaced, not dropped:
            # gateways that stream reasoning under another name would silently
            # lose it otherwise.
            unmapped.update(key for key in delta if key not in ("content", "reasoning_content", "tool_calls", "role", "function_call"))
    message = {"role": "assistant", "content": "".join(content) or None}
    if reasoning:
        message["reasoning_content"] = "".join(reasoning)
    if calls:
        message["tool_calls"] = [calls[key] for key in sorted(calls)]
    response = {
        "id": ident.get("id"),
        "object": "chat.completion",
        "created": ident.get("created"),
        "model": ident.get("model") or BODY.get("model"),
        "choices": [{"index": 0, "message": message, "finish_reason": finish}],
        "usage": usage,
        "agent_reqdump": {"assembled_from_sse": True, "sse_chunks": chunks, "unmapped_delta_keys": sorted(unmapped)},
    }
    if error is not None:
        response["error"] = error
    return response, terminal


def assemble_anthropic(events):
    blocks, unmapped, ident, usage = {}, [], {}, {}
    stop_reason = None
    chunks = 0
    terminal = False
    error = None
    for event, payload in events:
        try:
            obj = json.loads(payload)
        except ValueError:
            continue
        etype = event or obj.get("type")
        chunks += 1
        if etype == "message_start":
            message = obj.get("message") or {}
            ident = {"id": message.get("id"), "model": message.get("model")}
            usage.update(message.get("usage") or {})
        elif etype == "content_block_start":
            block = obj.get("content_block") or {}
            blocks[obj.get("index")] = {"type": block.get("type"), "text": "", "thinking": "", "json": "", "signature": "", "id": block.get("id"), "name": block.get("name")}
        elif etype == "content_block_delta":
            delta = obj.get("delta") or {}
            target = blocks.setdefault(obj.get("index"), {"type": delta.get("type"), "text": "", "thinking": "", "json": "", "signature": "", "id": None, "name": None})
            kind = delta.get("type")
            if kind == "text_delta":
                target["text"] += delta.get("text") or ""
            elif kind == "thinking_delta":
                target["thinking"] += delta.get("thinking") or ""
            elif kind == "input_json_delta":
                target["json"] += delta.get("partial_json") or ""
            elif kind == "signature_delta":
                target["signature"] += delta.get("signature") or ""
            elif kind:
                unmapped.append(kind)
        elif etype == "message_delta":
            delta = obj.get("delta") or {}
            if delta.get("stop_reason"):
                stop_reason = delta["stop_reason"]
            usage.update(obj.get("usage") or {})
        elif etype == "error":
            error = obj.get("error")
            break
        elif etype == "message_stop":
            terminal = True
            break
    content = []
    for index in sorted(blocks):
        block = blocks[index]
        if block["type"] == "text":
            content.append({"type": "text", "text": block["text"]})
        elif block["type"] == "thinking":
            piece = {"type": "thinking", "thinking": block["thinking"]}
            if block["signature"]:
                piece["signature"] = block["signature"]
            content.append(piece)
        elif block["type"] == "tool_use":
            try:
                args = json.loads(block["json"]) if block["json"] else {}
            except ValueError:
                args = {"agent_reqdump_note": "tool arguments JSON did not terminate", "raw": block["json"]}
            content.append({"type": "tool_use", "id": block["id"], "name": block["name"], "input": args})
    response = {
        "id": ident.get("id"),
        "type": "message",
        "role": "assistant",
        "model": ident.get("model") or BODY.get("model"),
        "content": content,
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": usage,
        "agent_reqdump": {"assembled_from_sse": True, "sse_chunks": chunks, "unmapped_delta_types": sorted(set(unmapped))},
    }
    if error is not None:
        response["error"] = error
    return response, terminal


def usage_line(usage):
    if not usage:
        return "usage=-"
    inp = usage.get("prompt_tokens", usage.get("input_tokens"))
    out = usage.get("completion_tokens", usage.get("output_tokens"))
    cached = (usage.get("prompt_tokens_details") or {}).get("cached_tokens")
    if cached is None:
        cached = usage.get("cache_read_input_tokens") or usage.get("prompt_cache_hit_tokens")
    cached = f" (+{cached} cached)" if cached else ""
    return f"usage in={inp}{cached}/out={out}"


def finish_of(response):
    if PROTOCOL == "anthropic-messages":
        return response.get("stop_reason")
    choices = response.get("choices") or [{}]
    return choices[0].get("finish_reason")


def main():
    streaming = bool(BODY.get("stream"))
    request = urllib.request.Request(URL, data=json.dumps(BODY).encode("utf-8"), headers=HEADERS, method="POST")
    started = time.perf_counter()
    raw_lines, response, status, truncated = [], None, None, False
    try:
        with urllib.request.urlopen(request, timeout=600) as resp:
            status = resp.status
            content_type = resp.headers.get("content-type", "")
            if streaming and "text/event-stream" in content_type:
                first = None
                for raw in resp:
                    if first is None and raw.lstrip().startswith(b"data:"):
                        first = (time.perf_counter() - started) * 1000
                    raw_lines.append(raw.decode("utf-8", "replace"))
                # A premature close surfaces as a clean EOF here (readline returns
                # b"" without raising), so the terminal marker is the real
                # truncation signal: [DONE] / message_stop must have been seen.
                response, terminal = (assemble_anthropic if PROTOCOL == "anthropic-messages" else assemble_openai)(sse_events(raw_lines))
                meta = response.setdefault("agent_reqdump", {})
                meta["first_token_ms"] = round(first) if first is not None else None
                meta["total_ms"] = round((time.perf_counter() - started) * 1000)
                if not terminal:
                    meta["truncated_stream"] = True
            else:
                response = json.loads(resp.read().decode("utf-8"))
                if streaming:
                    response = {"agent_reqdump_note": "stream:true was requested but the endpoint answered non-streaming", "endpoint_response": response}
    except urllib.error.HTTPError as http_error:
        status = http_error.code
        body_text = http_error.read().decode("utf-8", "replace")
        try:
            response = json.loads(body_text)
        except ValueError:
            response = None
        if not isinstance(response, dict):
            response = {"raw_body": body_text}
        response["agent_reqdump"] = {"http_status": status}
    except (ConnectionResetError, TimeoutError, OSError, http.client.HTTPException) as transport:
        # A stream cut mid-way still assembles what arrived: truncated output is
        # itself a precision finding.
        truncated = True
        if raw_lines:
            response, terminal = (assemble_anthropic if PROTOCOL == "anthropic-messages" else assemble_openai)(sse_events(raw_lines))
            meta = response.setdefault("agent_reqdump", {})
            meta["truncated_stream"] = True
            meta["transport_error"] = f"{type(transport).__name__}: {transport}"
        else:
            response = {"agent_reqdump_note": f"request failed before any byte: {type(transport).__name__}: {transport}"}
    if not isinstance(response, dict):
        response = {"raw": response}
    total_ms = round((time.perf_counter() - started) * 1000)
    stem = Path(__file__).name.replace(".replay.py", "")
    response_path = Path(__file__).with_name(stem + ".response.json")
    sse_path = Path(__file__).with_name(stem + ".sse.txt")
    if raw_lines:
        sse_path.write_text("".join(raw_lines), encoding="utf-8")
    response_path.write_text(json.dumps(response, ensure_ascii=False, indent=2), encoding="utf-8")
    meta = response.get("agent_reqdump") or {}
    parts = [f"status={status}"]
    parts.append(f"chunks={meta['sse_chunks']}" if "sse_chunks" in meta else "chunks=-")
    parts.append(f"first_token_ms={meta['first_token_ms']}" if meta.get("first_token_ms") is not None else "first_token_ms=-")
    parts.append(f"total_ms={total_ms}")
    parts.append(f"finish={finish_of(response)}")
    parts.append(usage_line(response.get("usage")))
    if truncated:
        parts.append("TRUNCATED-STREAM")
    if meta.get("unmapped_delta_keys") or meta.get("unmapped_delta_types"):
        parts.append("UNMAPPED-DELTA-FIELDS (see agent_reqdump)")
    print(" ".join(str(part) for part in parts))
    print(f"saved: {response_path.name}" + (f" + {sse_path.name}" if raw_lines else ""))
    print(json.dumps(response, ensure_ascii=False, indent=2))


main()
`;

/** Write the body to `bodyPath` and reference it from the snippets. */
export function snippets({ api, protocol, url, headers, body }, bodyPath) {
  const proto = protocol ?? api ?? 'openai-completions';
  const protocolConst = proto === 'anthropic-messages' ? 'anthropic-messages' : 'openai-completions';
  const headerArgs = replayHeaders(headers).map(([k, v]) => `-H ${shellSingle(`${k}: ${v}`)}`).join(' \\\n  ');
  const psHeaderArgs = replayHeaders(headers).map(([k, v]) => `-H @{'${k}'=${psSingle(v)}}`).join(' ');
  const python = PY
    .replace('__PROTOCOL__', JSON.stringify(protocolConst))
    .replace('__URL__', JSON.stringify(url ?? ''))
    .replace('__HEADERS__', JSON.stringify(Object.fromEntries(replayHeaders(headers)), null, 2).replaceAll('\n', '\n    '))
    .replace('__BODY_NAME__', JSON.stringify(bodyPath));
  return {
    curl: `#!/usr/bin/env sh\n# Raw fire-and-see replay (SSE prints as-is; prefer .replay.py for an assembled response).\ncurl -sS -N ${shellSingle(url)} \\\n  ${headerArgs} \\\n  --data-binary @${shellSingle(bodyPath)}\n`,
    pwsh: `# Raw fire-and-see replay (SSE prints as-is; prefer .replay.py for an assembled response).\nInvoke-RestMethod -Method Post -Uri ${psSingle(url)} ${psHeaderArgs} -InFile ${psSingle(bodyPath)} -ContentType 'application/json'\n`,
    python,
  };
}
