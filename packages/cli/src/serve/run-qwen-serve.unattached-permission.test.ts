/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { runQwenServe } from './run-qwen-serve.js';

describe('runQwenServe unattachedPermissionTimeoutMs validation', () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it.each([
    ['NaN', Number.NaN],
    ['negative', -1],
    ['non-integer', 1.5],
  ])(
    'rejects a %s unattachedPermissionTimeoutMs',
    async (_label, invalidTimeoutMs) => {
      tmpDir = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'qws-pt-')),
      );
      const fakeBridge = {
        spawnOrAttach: vi.fn(),
        shutdown: vi.fn().mockResolvedValue(undefined),
        killAllSync: vi.fn(),
      } as unknown as HttpAcpBridge;

      const origEnv = process.env['QWEN_RUNTIME_DIR'];
      process.env['QWEN_RUNTIME_DIR'] = tmpDir;
      try {
        await expect(
          runQwenServe(
            {
              port: 0,
              hostname: '127.0.0.1',
              mode: 'http-bridge',
              workspace: tmpDir,
              maxSessions: 1,
              unattachedPermissionTimeoutMs: invalidTimeoutMs,
            },
            { bridge: fakeBridge },
          ),
        ).rejects.toThrow(/unattachedPermissionTimeoutMs/);
      } finally {
        delete process.env['QWEN_RUNTIME_DIR'];
        if (origEnv !== undefined) {
          process.env['QWEN_RUNTIME_DIR'] = origEnv;
        }
      }
    },
  );
});
