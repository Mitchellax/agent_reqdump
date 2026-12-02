import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { recordForStep, scanSession } from '../src/dsh/extract.mjs';
import { projectKey } from '../src/dsh/locate.mjs';
import { attachmentResolver, candidatesIn, defaultStore, detectKind, findImported, importSession, listImports, readManifest } from '../src/store.mjs';
import { toAnthropicMessages } from '../src/wire/anthropic-messages.mjs';
import { toOpenAiChat } from '../src/wire/openai-chat.mjs';
import { sampleSessionV3, sampleSessionV4, toLogText, toZstdFrames } from './fixtures.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.mjs');
const run = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, DSH_SESSION_ID: '', ...env } });

const IMG = { attachmentId: `sha256:${'ab'.repeat(32)}`, mediaType: 'image/png', bytes: 3, width: 2, height: 1, name: 'shot.png' };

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
    const name = Buffer.from(item.name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(item.method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(item.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    local.push(lh, name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(item.method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(item.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += lh.length + name.length + data.length;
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

function makeDownloads() {
  const dir = mkdtempSync(join(tmpdir(), 'agent-reqdump-dl-'));
  const root = { ...sampleSessionV4(), header: { ...sampleSessionV4().header, id: 'session-root1', isSeeded: false } };
  const sub = { ...sampleSessionV3(), header: { ...sampleSessionV3().header, id: 'session-sub1', parentSession: 'session-root1', origin: 'subagent' } };
  const zip = buildZip([
    { name: 'session.v4.jsonl', data: Buffer.from(toLogText(root)), method: 8 },
    { name: 'subagents/session-sub1/session.v3.jsonl', data: Buffer.from(toLogText(sub)), method: 8 },
    { name: `media/${IMG.attachmentId.replace(':', '-')}.png`, data: Buffer.from([1, 2, 3]), method: 0 },
    { name: 'files/ab/abcdef/readme.txt', data: Buffer.from('x'), method: 0 },
  ]);
  const zipPath = join(dir, 'dsh-session-session-root1.zip');
  writeFileSync(zipPath, zip);
  writeFileSync(join(dir, 'session-loose.v4.jsonl.zstd'), toZstdFrames({ ...sampleSessionV0Like(), header: { ...sampleSessionV0Like().header, id: 'session-loose' } }, 2));
  writeFileSync(join(dir, 'unrelated.txt'), 'nope');
  // deterministic ordering for "newest file in the directory"
  const now = Date.now() / 1000;
  utimesSync(zipPath, now, now + 5);
  utimesSync(join(dir, 'session-loose.v4.jsonl.zstd'), now, now);
  return { dir, zipPath };
}

function sampleSessionV0Like() {
  const s = sampleSessionV4();
  return { ...s, header: { ...s.header, version: 4 } };
}

test('detectKind classifies by magic and name', () => {
  const { dir, zipPath } = makeDownloads();
  try {
    assert.equal(detectKind(zipPath), 'zip');
    assert.equal(detectKind(join(dir, 'session-loose.v4.jsonl.zstd')), 'zstd');
    assert.equal(detectKind(join(dir, 'unrelated.txt')), null);
    assert.deepEqual(candidatesIn(dir).map((p) => p.split(/[\\/]/).pop()).sort(), ['dsh-session-session-root1.zip', 'session-loose.v4.jsonl.zstd']);
    assert.equal(candidatesIn(dir).length, 2, 'unrelated files are skipped');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('import keeps the archive byte-for-byte, indexes root and subagent, and is idempotent', () => {
  const { dir, zipPath } = makeDownloads();
  const store = mkdtempSync(join(tmpdir(), 'agent-reqdump-store-'));
  try {
    const [result] = importSession(zipPath, { store });
    assert.equal(result.skipped, false);
    assert.equal(result.manifest.sessionId, 'session-root1');
    assert.deepEqual(result.manifest.logs.map((l) => [l.id, l.root, l.archivePath]), [['session-root1', true, 'session.v4.jsonl'], ['session-sub1', false, 'subagents/session-sub1/session.v3.jsonl']]);
    assert.equal(result.manifest.attachments.media, 1);
    assert.equal(result.manifest.attachments.files, 1);
    assert.deepEqual(readFileSync(result.manifest.file), readFileSync(zipPath));
    assert.ok(result.manifest.logs[0].steps > 0 && result.manifest.logs[0].dispatched > 0);
    assert.equal(importSession(zipPath, { store })[0].skipped, true);
    assert.equal(importSession(zipPath, { store, force: true })[0].skipped, false);

    const imported = listImports(store);
    assert.equal(imported.length, 1);
    assert.equal(findImported(store, 'root1').id, 'session-root1');
    assert.equal(findImported(store, 'sub1').archivePath, 'subagents/session-sub1/session.v3.jsonl');
    assert.equal(findImported(store, 'nope'), null);

    const resolver = attachmentResolver({ file: result.manifest.file, archivePath: 'session.v4.jsonl' });
    assert.deepEqual([...resolver.image(IMG).data], [1, 2, 3]);
    assert.equal(resolver.image({ attachmentId: 'sha256:ff' }), null);

    const dirResults = importSession(dir, { store });
    assert.equal(dirResults.length, 2);
    assert.ok(dirResults.some((r) => r.manifest.source.kind === 'zstd' && r.manifest.sessionId === 'session-loose'));
    assert.equal(listImports(store).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(store, { recursive: true, force: true });
  }
});

test('wire serializers embed imported image bytes and otherwise fall back to DSH handle text', () => {
  const log = sampleSessionV4();
  const { steps } = scanSession(log);
  const record = recordForStep(log, steps[0]);
  const ref = IMG;
  record.request.messages[1].content = [...record.request.messages[1].content, { type: 'image', attachment: ref }, { type: 'file', attachment: { attachmentId: 'sha256:cd', name: 'notes.txt', bytes: 7 } }];
  const attachments = { image: (r) => (r.attachmentId === ref.attachmentId ? { mediaType: 'image/png', data: Buffer.from([1, 2, 3]) } : null) };

  const plain = toOpenAiChat(record, { provider: 'p', baseUrl: 'https://gw.example/v1' });
  assert.equal(typeof plain.body.messages[1].content, 'string');
  assert.match(plain.body.messages[1].content, /^helloImage "shot\.png" \(sha256:/);
  assert.match(plain.body.messages[1].content, /\[File "notes\.txt" \(7 bytes, sha256:cd\) was uploaded/);
  assert.ok(plain.fidelity.notes.some((n) => n.includes('1 image occurrence(s) sent as handle text only')));

  const embedded = toOpenAiChat(record, { provider: 'p', baseUrl: 'https://gw.example/v1', attachments });
  const content = embedded.body.messages[1].content;
  assert.equal(Array.isArray(content), true);
  assert.deepEqual(content.find((p) => p.type === 'image_url'), { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } });
  assert.equal(embedded.fidelity.notes.filter((n) => n.includes('image')).length, 0);
  assert.ok(embedded.fidelity.info.some((n) => n.includes('1 image occurrence(s) embedded')));

  const messages = toAnthropicMessages(record, { attachments });
  const image = messages.body.messages.flatMap((m) => m.content).find((b) => b.type === 'image');
  assert.deepEqual(image, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } });
  assert.equal(messages.fidelity.notes.filter((n) => n.includes('image')).length, 0);
});

test('a session id present on disk and in imports reports both revisions', () => {
  const { dir } = makeDownloads();
  const store = mkdtempSync(join(tmpdir(), 'agent-reqdump-store-'));
  const home = mkdtempSync(join(tmpdir(), 'agent-reqdump-home-'));
  try {
    importSession(dir, { store });
    // the same session id also lives on disk, as DSH would keep it
    const diskDir = join(home, 'sessions', projectKey('D:\\proj'), 'session-root1');
    mkdirSync(diskDir, { recursive: true });
    writeFileSync(join(diskDir, 'session.v4.jsonl.zstd'), toZstdFrames({ ...sampleSessionV4(), header: { ...sampleSessionV4().header, id: 'session-root1' } }, 2));
    const r = run(['extract', '--home', home, '--store', store, '--session', 'root1', '--steps', '1', '--format', 'summary']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /disk session session-root1 .* \(\d+ events\)/);
    assert.match(r.stderr, /import store also holds this id .* --source import to use the archive/);
    assert.equal(r.stderr.includes('revisions differ'), false, 'same fixture, same revision');
    const forced = run(['extract', '--home', home, '--store', store, '--session', 'root1', '--source', 'import', '--steps', '1', '--format', 'summary']);
    assert.match(forced.stderr, /imported session session-root1 .* \(\d+ events, \d+ dispatched steps\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(store, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('cli: import, list, then extract by id or by positional directory', () => {
  const { dir } = makeDownloads();
  const store = mkdtempSync(join(tmpdir(), 'agent-reqdump-store-'));
  const out = mkdtempSync(join(tmpdir(), 'agent-reqdump-out-'));
  try {
    const imp = run(['import', dir, '--store', store]);
    assert.equal(imp.status, 0, imp.stderr);
    assert.match(imp.stdout, /session-root1\s+zip\s+2/);
    assert.match(imp.stdout, /session-loose\s+zstd/);
    const list = run(['sessions', '--store', store, '--imports']);
    assert.match(list.stdout, /import\s+4/);
    assert.match(list.stdout, /subagent\s+3/);
    const byId = run(['extract', '--store', store, '--session', 'sub1', '--steps', '1', '--format', 'summary']);
    assert.equal(byId.status, 0, byId.stderr);
    assert.match(byId.stderr, /imported session session-sub1/);
    assert.match(byId.stdout, /1\.3\s+p\/m/);
    const positional = run(['extract', dir, '--steps', '1', '--out', out, '--wire', 'none'], { AGENT_REQDUMP_STORE: store });
    assert.equal(positional.status, 0, positional.stderr);
    assert.match(positional.stderr, /using .*dsh-session-session-root1\.zip/);
    assert.ok(readdirSync(join(out, 'root1')).includes('turn-2.step-1.json'));
    const store2 = mkdtempSync(join(tmpdir(), 'agent-reqdump-store2-'));
    try {
      assert.equal(defaultStore({ AGENT_REQDUMP_STORE: store2 }), store2);
    } finally {
      rmSync(store2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(store, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});
