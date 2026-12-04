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

function writeChainedTranscript(filePath, sid, cwd, count) {
  const fd = fs.openSync(filePath, 'w');
  let prev = null;
  let buf = '';
  for (let i = 0; i < count; i += 1) {
    const uuid = randomUUID();
    const isUser = i === 0;
    const rec = {
      uuid,
      parentUuid: prev,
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
      expect(res.status).not.toBe(0);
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
    expect(errStderr).toContain('base retained incremental state: rust=1 js=1');
  }, 120_000);

  it('accepts a 45,000-record session whose incremental state is dropped by cache budget (digest-less sidecar with Bloom filter) and compares full Rust/JS parity', async () => {
    const sid = '45454545-4545-4454-8454-454545454545';
    const file = path.join(tempDir, `${sid}.jsonl`);
    writeChainedTranscript(file, sid, tempDir, 45_000);

    const res = await execFileAsync(
      process.execPath,
      [scriptPath, '--file', file, '--rounds', '2'],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(res.stdout).toContain('| 100% (incr: skipped-oversized) |');
  }, 120_000);
});
