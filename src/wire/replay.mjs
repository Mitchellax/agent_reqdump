// Replay snippets for a wire request. Bodies are written to a sibling file so
// the snippets never inline megabytes of JSON or fight shell quoting.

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

/** Write the body to `bodyPath` and reference it from the snippets. */
export function snippets({ url, headers, body }, bodyPath) {
  const headerArgs = replayHeaders(headers).map(([k, v]) => `-H ${shellSingle(`${k}: ${v}`)}`).join(' \\\n  ');
  const psHeaderArgs = replayHeaders(headers).map(([k, v]) => `-H @{'${k}'=${psSingle(v)}}`).join(' ');
  return {
    curl: `#!/usr/bin/env sh\n# Replay exactly what the harness sent. Substitute the $PLACEHOLDER credentials first.\ncurl -sS -N ${shellSingle(url)} \\\n  ${headerArgs} \\\n  --data-binary @${shellSingle(bodyPath)}\n`,
    pwsh: `# Replay exactly what the harness sent. Substitute the $PLACEHOLDER credentials first.\nInvoke-RestMethod -Method Post -Uri ${psSingle(url)} ${psHeaderArgs} -InFile ${psSingle(bodyPath)} -ContentType 'application/json'\n`,
    python: `import json, pathlib, requests  # pip install requests\n\nURL = ${JSON.stringify(url)}\nHEADERS = ${JSON.stringify(Object.fromEntries(replayHeaders(headers)), null, 2).replaceAll('\n', '\n    ')}\nBODY = json.loads(pathlib.Path(${JSON.stringify(bodyPath)}).read_text(encoding='utf-8'))\n\nr = requests.post(URL, headers=HEADERS, json=BODY, stream=BODY.get('stream', False), timeout=600)\nprint(r.status_code)\nfor line in r.iter_lines(decode_unicode=True) if BODY.get('stream') else [r.text]:\n    print(line)\n`,
  };
}
