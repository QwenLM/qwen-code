/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hasRustPromptTimeScanHelper,
  resetSessionPromptTimeScannerCacheForTesting,
  scanSessionPromptTimesBatchWithRust,
  setSessionPromptTimeScanSpawnForTesting,
  type SessionPromptTimeScanSpawn,
} from './session-prompt-time-scanner.js';
import { resetSessionScannerCacheForTesting } from './session-scanner.js';

function createFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = vi.fn(() => true);
  return child;
}

describe('session-prompt-time-scanner one-shot line ceiling', () => {
  let fakeBinDir: string;
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    'QWEN_DISABLE_RUST_SESSION_SCAN',
    'QWEN_DISABLE_RUST_PROMPT_TIME_SCAN',
    'QWEN_PROMPT_TIME_SCAN_MIN_BYTES',
    'QWEN_PROMPT_TIME_SCAN_MIN_FILES',
    'QWEN_DISABLE_RUST_TRANSCRIPT_INDEX',
    'QWEN_HOME',
  ];

  beforeEach(async () => {
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    resetSessionPromptTimeScannerCacheForTesting();
    resetSessionScannerCacheForTesting();
    fakeBinDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-prompt-time-line-cap-'),
    );
  });

  afterEach(async () => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetSessionPromptTimeScannerCacheForTesting();
    resetSessionScannerCacheForTesting();
    await fs.rm(fakeBinDir, { recursive: true, force: true });
  });

  it('kills the helper mid-stream when a line exceeds the client-side ceiling', async () => {
    // A corrupt or version-mismatched helper can stream raw transcript bytes
    // with no newline at all. The one-shot arm's own maxLineChars must fail
    // closed while stdout is still open — otherwise every chunk is appended to
    // the machine's pending buffer and the CLI heap grows to the helper's
    // output size. Asserting only `undefined` would not discriminate: an
    // unterminated garbage stream also fails at finish().
    const binCap = path.join(fakeBinDir, 'bin-line-cap');
    await fs.writeFile(binCap, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const child = createFakeChild();
    setSessionPromptTimeScanSpawnForTesting(
      (() => child) as unknown as SessionPromptTimeScanSpawn,
    );

    const pending = scanSessionPromptTimesBatchWithRust(
      [
        {
          key: 'k1',
          filePath: '/tmp/a.jsonl',
          expectedSessionId: 's1',
          expectedSize: 100,
        },
      ],
      {
        maxLineBytes: 1024,
        maxIndexBytes: 1024 * 1024,
        binaryPath: binCap,
      },
    );
    child.stdout.write('{"version":1,"type":"header"}\n');
    child.stdout.write('x'.repeat(2 * 1024 * 1024 + 1024));
    await new Promise((resolve) => setImmediate(resolve));

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(child.stdout.writableEnded).toBe(false);
    expect(hasRustPromptTimeScanHelper(binCap)).toBe(true);

    child.stdout.end();
    child.emit('close', 0, null);
    expect(await pending).toBeUndefined();
  });
});
