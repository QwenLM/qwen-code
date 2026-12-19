/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  hasHelper,
  scriptPath,
  writeChainedTranscript,
} from './bench-transcript-index-fixtures.js';

const execFileAsync = promisify(execFile);

describe.runIf(hasHelper)('scripts/bench-transcript-index.mjs', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-bench-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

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
});
