/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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
});
