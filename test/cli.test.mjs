import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { findSessionFile, listSessionFiles, projectKey } from '../src/dsh/locate.mjs';
import { loadLogZip } from '../src/dsh/log.mjs';
import { sampleSessionV3, sampleSessionV4, toLogText, toZstdFrames } from './fixtures.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.mjs');

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'agent_reqdump-home-'));
  const project = join(home, 'sessions', projectKey('D:\\dsh'));
  const dir = join(project, 'session-abc');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.v3.jsonl.zstd'), toZstdFrames({ ...sampleSessionV3(), header: { ...sampleSessionV3().header, id: 'session-abc' } }, 2));
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), toZstdFrames({ ...sampleSessionV4(), header: { ...sampleSessionV4().header, id: 'session-abc' } }, 2));
  const plain = join(project, 'session-plain');
  mkdirSync(plain, { recursive: true });
  writeFileSync(join(plain, 'session.jsonl'), toLogText({ ...sampleSessionV3(), header: { ...sampleSessionV3().header, id: 'session-plain' } }));
  return home;
}

const run = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

test('projectKey matches the DSH layout', () => {
  assert.equal(projectKey('D:\\dsh'), '--D-dsh--');
  assert.equal(projectKey('/home/me/a b'), '--home-me-a~0020b--');
});

test('lists sessions choosing the highest generation and finds by prefix', () => {
  const home = makeHome();
  try {
    const sessions = listSessionFiles(join(home, 'sessions'));
    assert.equal(sessions.length, 2);
    const abc = sessions.find((s) => s.id === 'session-abc');
    assert.equal(abc.version, 4);
    assert.ok(abc.file.endsWith('session.v4.jsonl.zstd'));
    assert.equal(abc.cwd, 'D:\\proj');
    assert.equal(findSessionFile(join(home, 'sessions'), { id: 'abc' }).id, 'session-abc');
    assert.equal(findSessionFile(join(home, 'sessions'), { id: 'session-plain' }).compression, 'none');
    assert.equal(findSessionFile(join(home, 'sessions'), { cwd: 'D:\\PROJ' }).id, sessions[0].id);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('loadLogZip reads the root session first', () => {
  const body = Buffer.from(toLogText(sampleSessionV4()));
  const sub = Buffer.from(toLogText({ ...sampleSessionV3(), header: { ...sampleSessionV3().header, id: 'sub' } }));
  const zip = buildZip([{ name: 'session.v4.jsonl', data: body, method: 8 }, { name: 'sub-1/session.v3.jsonl', data: sub, method: 0 }]);
  const { logs } = loadLogZip(zip);
  assert.equal(logs.length, 2);
  assert.equal(logs[0].header.id, 'session-test');
  assert.equal(logs[1].header.id, 'sub');
});

test('cli extract writes record, body, and replay snippets', () => {
  const home = makeHome();
  const out = mkdtempSync(join(tmpdir(), 'agent_reqdump-out-'));
  const env = { DSH_SESSION_ID: '', DSH_HOME: home, DSH_PROFILE: 'nope' };
  try {
    const r = run(['extract', '--home', home, '--session', 'abc', '--last', '1', '--out', out, '--wire', 'none'], env);
    assert.equal(r.status, 0, r.stderr);
    const files = readdirSync(join(out, 'abc'));
    assert.ok(files.includes('turn-2.step-1.json'));
    assert.ok(files.includes('index.json'));
    assert.equal(files.some((f) => f.endsWith('.body.json')), false, 'wire none writes no body');

    const r2 = run(['extract', '--home', home, '--session', 'abc', '--steps', '1', '--out', out], env);
    assert.equal(r2.status, 0, r2.stderr);
    const files2 = readdirSync(join(out, 'abc'));
    for (const name of ['turn-2.step-1.body.json', 'turn-2.step-1.curl.sh', 'turn-2.step-1.replay.py', 'turn-2.step-1.replay.ps1']) assert.ok(files2.includes(name), name);
    const record = JSON.parse(readFileSync(join(out, 'abc', 'turn-2.step-1.json'), 'utf8'));
    assert.equal(record.wire.protocol, 'openai-completions');
    assert.equal(record.wire.url, null, 'no profile route and no --base-url');
    assert.ok(record.wire.fidelity.notes.some((n) => n.includes('base URL unknown')));

    const summary = run(['extract', '--home', home, '--session', 'abc', '--format', 'summary'], env);
    assert.equal(summary.status, 0, summary.stderr);
    assert.match(summary.stdout, /2\.1\s+p\/m2/);

    const jsonl = run(['extract', '--home', home, '--session', 'abc', '--format', 'jsonl', '--stdout', '--kind', 'all'], env);
    assert.equal(jsonl.stdout.trim().split('\n').length, 4);
    assert.match(jsonl.stderr, /content will enter this conversation/);

    // json/jsonl never print content without --stdout: they write a file and return its path
    const out2 = mkdtempSync(join(tmpdir(), 'agent-reqdump-out2-'));
    try {
      const toFile = run(['extract', '--home', home, '--session', 'abc', '--format', 'json', '--out', out2], env);
      assert.equal(toFile.status, 0, toFile.stderr);
      assert.match(toFile.stdout, /wrote 3 record\(s\) to .*records\.json/);
      assert.equal(toFile.stdout.includes('"messages"'), false);
      const written = JSON.parse(readFileSync(join(out2, 'abc', 'records.json'), 'utf8'));
      assert.equal(written.length, 3);
    } finally {
      rmSync(out2, { recursive: true, force: true });
    }

    const base = run(['extract', '--home', home, '--session', 'abc', '--steps', '1', '--format', 'json', '--stdout', '--base-url', 'https://gw.example/v1'], env);
    assert.equal(JSON.parse(base.stdout)[0].wire.url, 'https://gw.example/v1/chat/completions');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test('show never prints a body without --stdout', () => {
  const home = makeHome();
  const out = mkdtempSync(join(tmpdir(), 'agent-reqdump-out-'));
  const env = { DSH_SESSION_ID: '', DSH_HOME: home, DSH_PROFILE: 'nope' };
  try {
    assert.equal(run(['extract', '--home', home, '--session', 'abc', '--steps', '1', '--out', out], env).status, 0);
    const recordFile = join(out, 'abc', 'turn-2.step-1.json');
    const path = run(['show', recordFile, '--as', 'body'], env);
    assert.equal(path.status, 0, path.stderr);
    assert.equal(path.stdout.trim(), join(out, 'abc', 'turn-2.step-1.body.json'));
    assert.equal(path.stdout.includes('"messages"'), false);
    const printed = run(['show', recordFile, '--as', 'body', '--stdout'], env);
    assert.ok(JSON.parse(printed.stdout).messages.length > 0);
    assert.match(printed.stderr, /will enter this conversation/);
    const summary = run(['show', recordFile], env);
    assert.equal(summary.stdout.includes('"content"'), false, 'summary carries metadata only');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    let c = (crc ^ byte) & 0xff;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(items) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const item of items) {
    const data = item.method === 8 ? deflateRawSync(item.data) : item.data;
    const crc = crc32(item.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(item.method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(item.data.length, 22);
    lh.writeUInt16LE(item.name.length, 26);
    local.push(lh, Buffer.from(item.name), data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(item.method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(item.data.length, 24);
    ch.writeUInt16LE(item.name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, Buffer.from(item.name));
    offset += lh.length + item.name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, eocd]);
}
