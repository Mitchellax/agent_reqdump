// Best-effort reader of a DSH profile's `cordis.patch.yml`, the file that
// persists provider routes (pi-ai providers, DeepSeek adapter, default model).
// Only the indentation-based YAML subset DSH writes is understood; credentials
// are never read — `apiKeyEnv` names are kept as placeholders.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function scalar(text) {
  const s = text.trim();
  if (/^".*"$/.test(s) || /^'.*'$/.test(s)) return s.slice(1, -1);
  if (/^-?\d+$/.test(s)) return Number(s);
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (s.startsWith('[') || s.startsWith('{')) {
    try {
      return JSON.parse(s.replace(/'/g, '"'));
    } catch {
      return s;
    }
  }
  if (s.startsWith('!!')) return { $expr: s };
  return s;
}

/** Parse the YAML subset: nested maps by indentation, `- key: value` list items, plain scalars. */
export function parseYamlSubset(text) {
  const lines = text.split(/\r?\n/).map((raw) => ({ raw })).filter((l) => l.raw.trim() && !l.raw.trim().startsWith('#'));
  let pos = 0;
  const indentOf = (l) => l.raw.match(/^ */)[0].length;
  function parseBlock(indent) {
    const first = lines[pos];
    if (!first || indentOf(first) < indent) return null;
    const isList = first.raw.trim().startsWith('- ') || first.raw.trim() === '-';
    if (isList) {
      const arr = [];
      while (pos < lines.length && indentOf(lines[pos]) === indent && lines[pos].raw.trim().startsWith('-')) {
        const line = lines[pos];
        const rest = line.raw.replace(/^ *- ?/, '');
        if (/^[^:]+:(\s|$)/.test(rest)) {
          line.raw = `${' '.repeat(indent + 2)}${rest}`;
          arr.push(parseBlock(indent + 2));
        } else {
          pos += 1;
          arr.push(rest ? scalar(rest) : parseBlock(indent + 2));
        }
      }
      return arr;
    }
    const obj = {};
    while (pos < lines.length) {
      const line = lines[pos];
      const ind = indentOf(line);
      if (ind < indent) break;
      const m = /^([^:]+):(.*)$/.exec(line.raw.trim());
      if (!m) break;
      const key = m[1].trim().replace(/^["']|["']$/g, '');
      const inline = m[2].trim();
      pos += 1;
      if (inline) obj[key] = scalar(inline);
      else {
        const next = lines[pos];
        obj[key] = next && indentOf(next) > ind ? parseBlock(indentOf(next)) : null;
      }
    }
    return obj;
  }
  return pos < lines.length ? parseBlock(indentOf(lines[pos])) : null;
}

const PI_AI = '@deepseek-ai/dsh-llm-pi-ai';
const DEEPSEEK_API_KEY = '@deepseek-ai/dsh-llm-deepseek-api-key';
const DEEPSEEK_ACCOUNT = '@deepseek-ai/dsh-llm-deepseek-account';
const DEFAULT_MODEL = '@deepseek-ai/dsh-agent-default-model';
const DEEPSEEK_OFFICIAL_BASE = 'https://api.deepseek.com/anthropic';

// Only the endpoint override is kept: a DSH `.env` may hold API keys that this tool has no business reading.
function readDotEnv(home) {
  const file = join(home, '.env');
  if (!existsSync(file)) return {};
  const out = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?DEEPSEEK_BASE_URL\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out.DEEPSEEK_BASE_URL = m[1].replace(/^["']|["']$/g, '');
  }
  return out;
}

/** Load profile routes. `profile` defaults to `$DSH_PROFILE`; without a readable file every profile under `<home>/profiles` is merged (first wins). */
export function readProfile({ home, profile, env = process.env } = {}) {
  const dir = join(home, 'profiles');
  const names = profile ?? env.DSH_PROFILE ?? null;
  const out = { home, profile: names ?? null, path: null, providers: {}, deepseek: null, defaultModel: null, env: readDotEnv(home), warnings: [] };
  let candidates = names ? [join(dir, names, 'cordis.patch.yml')] : [];
  if (!candidates.some(existsSync)) {
    try {
      candidates = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(dir, d.name, 'cordis.patch.yml'));
    } catch {
      return out;
    }
  }
  const seen = new Set();
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    let entries;
    try {
      entries = parseYamlSubset(readFileSync(file, 'utf8'));
    } catch (error) {
      out.warnings.push(`${file}: ${error.message}`);
      continue;
    }
    if (!Array.isArray(entries)) continue;
    if (!out.path) out.path = file;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const key = `${entry.name}|${entry.id ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const config = entry.config ?? {};
      if (entry.name === PI_AI && config.providers) Object.assign(out.providers, config.providers);
      if ((entry.name === DEEPSEEK_API_KEY || entry.name === DEEPSEEK_ACCOUNT) && !out.deepseek) out.deepseek = { ...config, account: entry.name === DEEPSEEK_ACCOUNT };
      if (entry.name === DEFAULT_MODEL && !out.defaultModel) out.defaultModel = config;
    }
  }
  return out;
}

/** Route facts for one provider, normalized for the wire serializers. */
export function routeFor(profile, provider) {
  if (!provider) return null;
  if (provider === 'deepseek-official' || provider === 'deepseek-account') {
    const d = profile.deepseek ?? {};
    const env = profile.env ?? {};
    const baseUrl = d.baseURL ?? env.DEEPSEEK_BASE_URL ?? process.env.DEEPSEEK_BASE_URL ?? DEEPSEEK_OFFICIAL_BASE;
    return {
      adapter: 'deepseek',
      provider,
      api: 'anthropic-messages',
      baseUrl,
      apiKeyEnv: d.apiKeyEnv ?? null,
      account: provider === 'deepseek-account',
      thinking: d.thinking ?? 'enabled',
      defaultReasoningEffort: d.reasoningEffort ?? 'high',
      defaultMaxTokens: d.maxTokens ?? null,
      models: Array.isArray(d.models) ? d.models : [],
    };
  }
  const p = profile.providers?.[provider];
  if (!p) return { adapter: 'pi-ai', provider, api: null, baseUrl: null, apiKeyEnv: null, models: [], compat: {}, unknown: true };
  return {
    adapter: 'pi-ai',
    provider,
    api: p.api ?? null,
    baseUrl: p.baseURL ?? null,
    apiKeyEnv: p.apiKeyEnv ?? null,
    headers: p.headers ?? null,
    compat: p.compat ?? {},
    reasoning: p.reasoning ?? null,
    defaultMaxTokens: p.defaultMaxTokens ?? null,
    defaultContextWindow: p.defaultContextWindow ?? null,
    models: Array.isArray(p.models) ? p.models : [],
  };
}
