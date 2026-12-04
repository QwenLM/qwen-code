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

  it('exercises the Rust track on a sub-2MiB --file CJK transcript and reports accurate UTF-8 pruned bytes', () => {
    // Store in an archived-style directory to prove --file does not require an active chats path.
    const archiveDir = path.join(tempDir, 'archived');
    fs.mkdirSync(archiveDir, { recursive: true });
    const sid = '12345678-1234-4123-8123-123456789abc';
    const file = path.join(archiveDir, `${sid}.jsonl`);
    const ws = path.join(tempDir, 'ws');
    const cjk = '中文多字节内容测试'.repeat(60); // 1,440 UTF-8 bytes vs 480 UTF-16 code units
    const lines = [];
    let prev = null;
    for (let i = 0; i < 160; i += 1) {
      const uuid = `cjk-${i}`;
      lines.push(
        JSON.stringify({
          uuid,
          parentUuid: prev,
          sessionId: sid,
          timestamp: '2026-12-04T00:00:00.000Z',
          type: i % 2 === 0 ? 'user' : 'assistant',
          ...(i % 2 === 0 ? { provenance: 'real_user' } : {}),
          cwd: ws,
          toolCallResult: { big: 'X'.repeat(2000) },
          message: {
            role: i % 2 === 0 ? 'user' : 'model',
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
    expect(fileBytes).toBeGreaterThan(256 * 1024);

    const res = spawnSync(
      process.execPath,
      [scriptPath, '--file', file, '--rounds', '2'],
      { encoding: 'utf8', timeout: 60_000 },
    );
    expect(res.status, res.stderr).toBe(0);

    // Parse printed Pruned MB from the Markdown table row and verify it reflects
    // UTF-8 bytes (~0.24+ MB), not UTF-16 code units (~0.09 MB).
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
    // 160 lines * ~1,440 UTF-8 bytes of CJK alone > 230 KiB (~0.22 MiB);
    // counting UTF-16 code units would under-report to ~0.09 MiB.
    expect(printedPrunedMb).toBeGreaterThan(0.2);
  });
});
