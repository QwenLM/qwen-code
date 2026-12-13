/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

function writeChainedTranscript(
  filePath,
  sid,
  cwd,
  count,
  { forceDense = false } = {},
) {
  const fd = fs.openSync(filePath, 'w');
  let prev = null;
  let branchParent = null;
  let buf = '';
  for (let i = 0; i < count; i += 1) {
    const uuid = randomUUID();
    const isUser = i === 0;
    // Two final sibling assistant records sharing one parent make the cold
    // preflight decline deterministically with zero compact spawns, keeping
    // the exact record/UUID count while routing both arms through dense index.
    const parentUuid =
      forceDense && count >= 4 && i === count - 1 ? branchParent : prev;
    const rec = {
      uuid,
      parentUuid,
      sessionId: sid,
      timestamp: `2026-12-04T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
      type: isUser ? 'user' : 'assistant',
      ...(isUser ? { provenance: 'real_user' } : {}),
      cwd,
      message: {
        role: isUser ? 'user' : 'model',
        parts: [{ text: isUser ? 'first prompt' : `reply-${i}` }],
      },
    };
    buf += `${JSON.stringify(rec)}\n`;
    if (buf.length >= 256 * 1024) {
      fs.writeSync(fd, buf);
      buf = '';
    }
    if (i === count - 3) branchParent = uuid;
    prev = uuid;
  }
  if (buf.length > 0) fs.writeSync(fd, buf);
  fs.closeSync(fd);
}

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const scriptPath = path.join(repoRoot, 'scripts/bench-transcript-index.mjs');
const coreDistReader = path.join(
  repoRoot,
  'packages/core/dist/src/services/session-transcript-reader.js',
);
const hasHelper =
  fs.existsSync(coreDistReader) &&
  fs.existsSync(
    path.join(
      repoRoot,
      `packages/core/vendor/session-scan/${process.arch}-${process.platform}/qwen-session-scan`,
    ),
  );

describe.runIf(hasHelper)('scripts/bench-transcript-index.mjs', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-bench-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('exercises the Rust track on a sub-2MiB --file CJK transcript with >64 KiB first record, >200 turns, and asserts shrink ratio + UTF-8 bytes', () => {
    // Store in an archived-style directory to prove --file does not require an active chats path.
    const archiveDir = path.join(tempDir, 'archived');
    fs.mkdirSync(archiveDir, { recursive: true });
    const sid = '12345678-1234-4123-8123-123456789abc';
    const file = path.join(archiveDir, `${sid}.jsonl`);
    const ws = path.join(tempDir, 'ws');
    const cjk = '中文多字节内容测试'.repeat(20); // 480 UTF-8 bytes vs 160 UTF-16 code units
    const lines = [];
    let prev = null;
    // 220 user turns (>200 single-page limit to exercise R2-1 forward pagination)
    // and first record >80 KiB (>64 KiB to exercise R2-4 streaming readFirstRecordCwd).
    for (let i = 0; i < 220; i += 1) {
      const uuid = `cjk-u-${i}`;
      lines.push(
        JSON.stringify({
          uuid,
          parentUuid: prev,
          sessionId: sid,
          timestamp: `2026-12-04T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
          type: 'user',
          provenance: 'real_user',
          cwd: ws,
          toolCallResult: { big: 'X'.repeat(i === 0 ? 85_000 : 3_000) },
          message: {
            role: 'user',
            parts: [{ text: cjk }],
          },
        }),
      );
      prev = uuid;
    }
    const content = `${lines.join('\n')}\n`;
    fs.writeFileSync(file, content, 'utf8');
    const fileBytes = Buffer.byteLength(content, 'utf8');
    // Strictly below the 2 MiB default threshold to verify R1-2 guard!
    expect(fileBytes).toBeLessThan(2 * 1024 * 1024);
    expect(fileBytes).toBeGreaterThan(512 * 1024);

    const res = spawnSync(
      process.execPath,
      [scriptPath, '--file', file, '--rounds', '2'],
      { encoding: 'utf8', timeout: 60_000 },
    );
    expect(res.status, res.stderr).toBe(0);

    const dataLine = res.stdout
      .trim()
      .split('\n')
      .find(
        (l) => l.startsWith('| ') && l.includes('MB') && !l.includes('Size'),
      );
    expect(dataLine).toBeDefined();
    const match =
      /\|\s*([\d.]+)\s*MB\s*\|\s*([\d.]+)\s*MB\s*\(([\d.]+)x\)/.exec(dataLine);
    expect(match).not.toBeNull();
    const printedPrunedMb = Number(match[2]);
    const printedShrinkRatio = Number(match[3]);
    // Must reflect actual pruning (ratio > 1.5x, pruned < 0.35 MB) AND UTF-8 bytes (> 0.12 MB).
    expect(printedPrunedMb).toBeGreaterThan(0.12);
    expect(printedPrunedMb).toBeLessThan(0.35);
    expect(printedShrinkRatio).toBeGreaterThan(1.5);
  });

  it.skipIf(process.platform === 'win32')(
    'fails loudly when QWEN_SESSION_SCAN_BIN exits non-zero instead of reporting 100% parity on JS fallback (R2-3)',
    () => {
      const stub = path.join(tempDir, 'failing-helper.sh');
      fs.writeFileSync(stub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const file = path.join(
        tempDir,
        '11111111-1111-4111-8111-111111111111.jsonl',
      );
      fs.writeFileSync(
        file,
        `${JSON.stringify({
          uuid: 'u1',
          parentUuid: null,
          sessionId: '11111111-1111-4111-8111-111111111111',
          timestamp: '2026-12-04T00:00:00.000Z',
          type: 'user',
          provenance: 'real_user',
          cwd: tempDir,
          message: { role: 'user', parts: [{ text: 'hi' }] },
        })}\n`,
        'utf8',
      );

      const res = spawnSync(
        process.execPath,
        [scriptPath, '--file', file, '--rounds', '2'],
        {
          encoding: 'utf8',
          timeout: 30_000,
          env: { ...process.env, QWEN_SESSION_SCAN_BIN: stub },
        },
      );
      expect(res.signal).toBeNull();
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('Rust helper probe must read full file');
    },
  );

  it('normalizes no-trailing-newline --file inputs, chains incremental append onto the leaf, and verifies true incremental extension', () => {
    const sid = '22222222-2222-4222-8222-222222222222';
    const file = path.join(tempDir, `${sid}.jsonl`);
    // Single valid record WITHOUT trailing newline (reproduces the no-NL incremental case).
    const singleNoNewline = JSON.stringify({
      uuid: 'only-turn-u1',
      parentUuid: null,
      sessionId: sid,
      timestamp: '2026-12-04T00:00:00.000Z',
      type: 'user',
      provenance: 'real_user',
      cwd: tempDir,
      message: { role: 'user', parts: [{ text: 'no trailing newline' }] },
    });
    fs.writeFileSync(file, singleNoNewline, 'utf8');

    const res = spawnSync(
      process.execPath,
      [scriptPath, '--file', file, '--rounds', '2'],
      { encoding: 'utf8', timeout: 30_000 },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('| 100% |');
  });

  it('extends incrementally on a 36,000-record oversized-tier session and fails loudly if cache expires before append instead of reporting skipped-oversized', async () => {
    const sid = '36363636-3636-4363-8363-363636363636';
    const file = path.join(tempDir, `${sid}.jsonl`);
    writeChainedTranscript(file, sid, tempDir, 36_000);

    const normal = await execFileAsync(
      process.execPath,
      [scriptPath, '--file', file, '--rounds', '2'],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(normal.stdout).toContain('| 100% |');

    const expirePreload = path.join(tempDir, 'expire-on-append.mjs');
    fs.writeFileSync(
      expirePreload,
      [
        "import fs from 'node:fs';",
        'let offsetMs = 0;',
        'const origNow = Date.now.bind(Date);',
        'Date.now = () => origNow() + offsetMs;',
        'const origAppend = fs.appendFileSync.bind(fs);',
        'fs.appendFileSync = (...args) => {',
        '  offsetMs += 6 * 60 * 1000;',
        '  return origAppend(...args);',
        '};',
      ].join('\n'),
      'utf8',
    );
    let failed = false;
    let errStderr = '';
    try {
      await execFileAsync(
        process.execPath,
        [
          '--import',
          pathToFileURL(expirePreload).href,
          scriptPath,
          '--file',
          file,
          '--rounds',
          '2',
        ],
        { encoding: 'utf8', timeout: 120_000 },
      );
    } catch (err) {
      failed = true;
      errStderr = String(err?.stderr ?? '');
    }
    expect(failed).toBe(true);
    // A compact-cold Rust base has no dense admission record, so the loud
    // failure may report rust=undefined instead of rust=admitted.
    expect(errStderr).toMatch(
      /base cache admission: rust=(admitted|undefined) js=admitted/,
    );
  }, 120_000);

  it('accepts a 45,000-record session whose incremental state is dropped by cache budget (digest-less sidecar with Bloom filter) and compares full Rust/JS parity', async () => {
    const sid = '45454545-4545-4454-8454-454545454545';
    const file = path.join(tempDir, `${sid}.jsonl`);
    writeChainedTranscript(file, sid, tempDir, 45_000, { forceDense: true });

    const res = await execFileAsync(
      process.execPath,
      [scriptPath, '--file', file, '--rounds', '2'],
      {
        encoding: 'utf8',
        timeout: 120_000,
        env: { ...process.env, QWEN_BENCH_TRACE_READER: '1' },
      },
    );
    expect(res.stdout).toContain('| 100% (incr: skipped-oversized) |');
    expect(res.stderr).toMatch(/\[trace incremental rust\].*"mode":"fallback"/);
    // Outer ceiling stays above the child's own cap so fixture writing and
    // spawn overhead cannot make vitest abort before the child reports.
  }, 150_000);

  // Separate case so each bench child keeps a timeout its own enclosing test
  // can actually reach; sharing one ceiling would let the first child consume
  // the budget the second one declares.
  it('routes a linear 45,000-record session through compact-cold and pins that mode via reader tracing', async () => {
    const linearSid = '45454545-4545-4454-8454-454545454546';
    const linearFile = path.join(tempDir, `${linearSid}.jsonl`);
    writeChainedTranscript(linearFile, linearSid, tempDir, 45_000);

    const linearRes = await execFileAsync(
      process.execPath,
      [scriptPath, '--file', linearFile, '--rounds', '2'],
      {
        encoding: 'utf8',
        timeout: 120_000,
        env: { ...process.env, QWEN_BENCH_TRACE_READER: '1' },
      },
    );
    expect(linearRes.stdout).toContain('| 100% (incr: compact-cold) |');
    expect(linearRes.stderr).toMatch(
      /\[trace incremental rust\].*"mode":"compact_cold"/,
    );
  }, 150_000);

  it('fails loudly when the base index misses cache due to a transient pre-cache stat EIO instead of reporting skipped-oversized', async () => {
    const sid = '77777777-7777-4777-8777-777777777777';
    const file = path.join(tempDir, `${sid}.jsonl`);
    fs.writeFileSync(
      file,
      `${JSON.stringify({
        uuid: 'small-u1',
        parentUuid: null,
        sessionId: sid,
        timestamp: '2026-12-04T00:00:00.000Z',
        type: 'user',
        provenance: 'real_user',
        cwd: tempDir,
        message: { role: 'user', parts: [{ text: 'hi' }] },
      })}\n`,
      'utf8',
    );

    const readerDistUrl = pathToFileURL(coreDistReader).href;
    const eioPreload = path.join(tempDir, 'eio-on-base-cache-stat.mjs');
    fs.writeFileSync(
      eioPreload,
      [
        "import fs from 'node:fs';",
        "import fsp from 'node:fs/promises';",
        "import { syncBuiltinESMExports } from 'node:module';",
        `const readerMod = await import(${JSON.stringify(readerDistUrl)});`,
        'let armBaseActive = false;',
        'let failNextVerifyStat = false;',
        'const origWrite = fs.writeFileSync.bind(fs);',
        'fs.writeFileSync = (...args) => {',
        `  if (typeof args[0] === 'string' && args[0].endsWith(${JSON.stringify(`${sid}.jsonl`)})) {`,
        '    armBaseActive = true;',
        '  }',
        '  return origWrite(...args);',
        '};',
        'const origAppend = fs.appendFileSync.bind(fs);',
        'fs.appendFileSync = (...args) => {',
        '  armBaseActive = false;',
        '  failNextVerifyStat = false;',
        '  return origAppend(...args);',
        '};',
        'const origStat = fsp.stat.bind(fsp);',
        'fsp.stat = async (p, ...rest) => {',
        `  if (armBaseActive && typeof p === 'string' && p.endsWith(${JSON.stringify(`${sid}.jsonl`)})) {`,
        '    if (failNextVerifyStat) {',
        '      failNextVerifyStat = false;',
        "      const err = new Error('injected EIO');",
        "      err.code = 'EIO';",
        '      throw err;',
        '    }',
        '    readerMod.setSessionTranscriptIndexBuildCompleteHookForTest(() => {',
        '      if (armBaseActive) failNextVerifyStat = true;',
        '    });',
        '  }',
        '  return origStat(p, ...rest);',
        '};',
        'syncBuiltinESMExports();',
      ].join('\n'),
      'utf8',
    );

    let failed = false;
    let errStderr = '';
    try {
      await execFileAsync(
        process.execPath,
        [
          '--import',
          pathToFileURL(eioPreload).href,
          scriptPath,
          '--file',
          file,
          '--rounds',
          '2',
        ],
        { encoding: 'utf8', timeout: 60_000 },
      );
    } catch (err) {
      failed = true;
      errStderr = String(err?.stderr ?? '');
    }
    expect(failed).toBe(true);
    expect(errStderr).toContain(
      'base cache admission: rust=io_error js=io_error',
    );
  }, 60_000);

  it('completes warm-up, rounds, and incremental Managed append on a valid Managed --file session with external resources', async () => {
    const coreDistSrc = path.join(repoRoot, 'packages/core/dist/src');
    const managedWs = path.join(tempDir, 'managed-ws');
    const managedRt = path.join(tempDir, 'managed-rt');
    const sid = '66666666-6666-4666-8666-666666666666';

    // Create the Managed fixture in a real Node subprocess so scripts/tests/test-setup.ts's
    // fs.appendFileSync mock cannot swallow LocalJsonlManagedSessionJournalStore writes.
    const createManagedScript = path.join(tempDir, 'create-managed.mjs');
    fs.writeFileSync(
      createManagedScript,
      [
        "import { createHash } from 'node:crypto';",
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        `const coreDistSrc = ${JSON.stringify(coreDistSrc)};`,
        `const managedWs = ${JSON.stringify(managedWs)};`,
        `const managedRt = ${JSON.stringify(managedRt)};`,
        `const sid = ${JSON.stringify(sid)};`,
        'const [readerMod, storageUtilsMod, journalStoreMod, authorityMod, resourcesMod, projectionMod] = await Promise.all([',
        "  import(pathToFileURL(path.join(coreDistSrc, 'services/session-transcript-reader.js')).href),",
        "  import(pathToFileURL(path.join(coreDistSrc, 'utils/sessionStorageUtils.js')).href),",
        "  import(pathToFileURL(path.join(coreDistSrc, 'managed-runtime/local-jsonl-managed-session-journal-store.js')).href),",
        "  import(pathToFileURL(path.join(coreDistSrc, 'managed-runtime/managed-session-authority.js')).href),",
        "  import(pathToFileURL(path.join(coreDistSrc, 'managed-runtime/managed-session-resources.js')).href),",
        "  import(pathToFileURL(path.join(coreDistSrc, 'managed-runtime/managed-session-message-projection.js')).href),",
        ']);',
        'fs.mkdirSync(managedWs, { recursive: true });',
        'fs.mkdirSync(managedRt, { recursive: true });',
        'const reader = new readerMod.SessionTranscriptReader(managedWs, undefined, managedRt);',
        'const managedFile = reader.getSessionFilePath(sid);',
        'fs.mkdirSync(path.dirname(managedFile), { recursive: true });',
        "fs.writeFileSync(managedFile, '', 'utf8');",
        'const sessionKey = storageUtilsMod.localManagedSessionKey(managedWs, sid);',
        'const store = resourcesMod.LocalManagedSessionResourceStore.create({ runtimeBaseDir: managedRt, sessionKey });',
        'const lease = await authorityMod.LocalManagedSessionAuthority.acquireWriter({ runtimeBaseDir: managedRt, sessionId: sid, transcriptPath: managedFile });',
        'try {',
        "  const ref = { resourceId: 'def-ref', kind: 'test', schemaVersion: 1, byteLength: 4, digest: 'e'.repeat(64) };",
        '  const authority = await authorityMod.LocalManagedSessionAuthority.open({',
        '    journal: journalStoreMod.LocalJsonlManagedSessionJournalStore.fromLease(lease, sessionKey),',
        "    sessionKey, cwd: managedWs, version: 'test', resources: store,",
        "    create: { definitionRef: ref, rootSnapshotRef: ref, createdBy: 'daemon' },",
        '  });',
        '  const projection = new projectionMod.ManagedSessionMessageProjection(authority, store);',
        '  const u1 = {',
        "    uuid: 'managed-u1', parentUuid: null, sessionId: sid,",
        "    timestamp: '2026-12-04T00:00:00.000Z', type: 'user', provenance: 'real_user',",
        "    cwd: managedWs, version: 'test',",
        "    message: { role: 'user', parts: [{ text: 'Managed payload ' + 'M'.repeat(8192) }] },",
        '  };',
        '  await projection.commit(',
        "    { operation: 'commitMessage', commandId: u1.uuid, sessionKey, contentDigest: createHash('sha256').update(JSON.stringify(u1)).digest('hex') },",
        "    { record: u1 }, { class: 'trusted_entry' },",
        '  );',
        '} finally { await lease.release(); }',
        'process.stdout.write(managedFile);',
      ].join('\n'),
      'utf8',
    );
    const { stdout: managedFile } = await execFileAsync(
      process.execPath,
      [createManagedScript],
      { encoding: 'utf8', timeout: 30_000 },
    );

    const res = await execFileAsync(
      process.execPath,
      [scriptPath, '--file', managedFile.trim(), '--rounds', '2'],
      { encoding: 'utf8', timeout: 60_000 },
    );
    expect(res.stdout).toContain('| 100% |');
  }, 60_000);

  it('accepts a 180,000-UUID session whose sidecar omits both prefixSha256 and prefixUuidBloom above the Bloom capacity limit', async () => {
    const sid = '18000000-0000-4000-8000-000000000180';
    const file = path.join(tempDir, `${sid}.jsonl`);
    writeChainedTranscript(file, sid, tempDir, 180_000, { forceDense: true });

    const res = await execFileAsync(
      process.execPath,
      [scriptPath, '--file', file, '--rounds', '2'],
      {
        encoding: 'utf8',
        timeout: 180_000,
        env: { ...process.env, QWEN_BENCH_TRACE_READER: '1' },
      },
    );
    expect(res.stdout).toContain('| 100% (incr: skipped-oversized) |');
    expect(res.stderr).toMatch(/\[trace incremental rust\].*"mode":"fallback"/);
    // Writing the 180,000-record fixture also runs inside this clock, so the
    // ceiling stays above the child's own 180 s cap.
  }, 210_000);

  it('exercises the synthetic --size-mb workload and verifies non-empty turn parity (R3-8)', async () => {
    const res = await execFileAsync(
      process.execPath,
      [scriptPath, '--size-mb', '4', '--rounds', '2'],
      { encoding: 'utf8', timeout: 60_000 },
    );
    expect(res.stdout).toContain('| 100% |');
  }, 60_000);

  it('trims an in-progress Managed --file session to its last committed prefix before incremental verification and honors --runtime-dir', async () => {
    const coreDistSrc = path.join(repoRoot, 'packages/core/dist/src');
    const managedWs = path.join(tempDir, 'managed-tail-ws');
    const managedRt = path.join(tempDir, 'managed-tail-rt');
    const sid = '67676767-6767-4676-8676-676767676767';

    const createScript = path.join(tempDir, 'create-managed-tail.mjs');
    fs.writeFileSync(
      createScript,
      [
        "import { createHash } from 'node:crypto';",
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        `const coreDistSrc = ${JSON.stringify(coreDistSrc)};`,
        `const managedWs = ${JSON.stringify(managedWs)};`,
        `const managedRt = ${JSON.stringify(managedRt)};`,
        `const sid = ${JSON.stringify(sid)};`,
        'const [readerMod, storageUtilsMod, journalStoreMod, authorityMod, resourcesMod, projectionMod] = await Promise.all([',
        "  import(pathToFileURL(path.join(coreDistSrc, 'services/session-transcript-reader.js')).href),",
        "  import(pathToFileURL(path.join(coreDistSrc, 'utils/sessionStorageUtils.js')).href),",
        "  import(pathToFileURL(path.join(coreDistSrc, 'managed-runtime/local-jsonl-managed-session-journal-store.js')).href),",
        "  import(pathToFileURL(path.join(coreDistSrc, 'managed-runtime/managed-session-authority.js')).href),",
        "  import(pathToFileURL(path.join(coreDistSrc, 'managed-runtime/managed-session-resources.js')).href),",
        "  import(pathToFileURL(path.join(coreDistSrc, 'managed-runtime/managed-session-message-projection.js')).href),",
        ']);',
        'fs.mkdirSync(managedWs, { recursive: true });',
        'fs.mkdirSync(managedRt, { recursive: true });',
        'const reader = new readerMod.SessionTranscriptReader(managedWs, undefined, managedRt);',
        'const managedFile = reader.getSessionFilePath(sid);',
        'fs.mkdirSync(path.dirname(managedFile), { recursive: true });',
        "fs.writeFileSync(managedFile, '', 'utf8');",
        'const sessionKey = storageUtilsMod.localManagedSessionKey(managedWs, sid);',
        'const store = resourcesMod.LocalManagedSessionResourceStore.create({ runtimeBaseDir: managedRt, sessionKey });',
        'const lease = await authorityMod.LocalManagedSessionAuthority.acquireWriter({ runtimeBaseDir: managedRt, sessionId: sid, transcriptPath: managedFile });',
        'try {',
        "  const ref = { resourceId: 'def-ref', kind: 'test', schemaVersion: 1, byteLength: 4, digest: 'e'.repeat(64) };",
        '  const authority = await authorityMod.LocalManagedSessionAuthority.open({',
        '    journal: journalStoreMod.LocalJsonlManagedSessionJournalStore.fromLease(lease, sessionKey),',
        "    sessionKey, cwd: managedWs, version: 'test', resources: store,",
        "    create: { definitionRef: ref, rootSnapshotRef: ref, createdBy: 'daemon' },",
        '  });',
        '  const projection = new projectionMod.ManagedSessionMessageProjection(authority, store);',
        '  const commitMsg = async (uuid, parentUuid, text) => {',
        "    const rec = { uuid, parentUuid, sessionId: sid, timestamp: '2026-12-04T00:00:00.000Z', type: 'user', provenance: 'real_user', cwd: managedWs, version: 'test', message: { role: 'user', parts: [{ text }] } };",
        "    await projection.commit({ operation: 'commitMessage', commandId: uuid, sessionKey, contentDigest: createHash('sha256').update(JSON.stringify(rec)).digest('hex') }, { record: rec }, { class: 'trusted_entry' });",
        '  };',
        "  await commitMsg('m-u1', null, 'first committed');",
        "  await commitMsg('m-u2', 'm-u1', 'second committed');",
        '} finally { await lease.release(); }',
        "// Snapshot the log right before the 2nd transaction's final commit marker (simulating a live mid-write copy).",
        "const rawLines = fs.readFileSync(managedFile, 'utf8').trimEnd().split('\\n');",
        'const midWritePath = path.join(path.dirname(managedRt), `${sid}.jsonl`);',
        "fs.writeFileSync(midWritePath, `${rawLines.slice(0, -1).join('\\n')}\\n`, 'utf8');",
        'process.stdout.write(midWritePath);',
      ].join('\n'),
      'utf8',
    );
    const { stdout: midWriteFile } = await execFileAsync(
      process.execPath,
      [createScript],
      { encoding: 'utf8', timeout: 30_000 },
    );

    const res = await execFileAsync(
      process.execPath,
      [
        scriptPath,
        '--file',
        midWriteFile.trim(),
        '--runtime-dir',
        managedRt,
        '--rounds',
        '2',
      ],
      { encoding: 'utf8', timeout: 60_000 },
    );
    expect(res.stdout).toContain('| 100% |');
  }, 60_000);
});
