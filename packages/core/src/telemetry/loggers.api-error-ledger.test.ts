/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import * as usageErrorLedger from '../services/usage-error-ledger.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { logApiError } from './loggers.js';
import { ApiErrorEvent } from './types.js';

describe('logApiError error ledger isolation', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-loggers-'));
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T00:00:00.000Z'));
    vi.spyOn(
      usageErrorLedger,
      'recordApiErrorFromEventBestEffort',
    ).mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('does not write api-errors JSONL under the runtime usage directory', async () => {
    await Storage.runWithResolvedRuntimeBaseDir(tempRoot, async () => {
      logApiError(
        makeFakeConfig({ sessionId: 'test-session-id' }),
        new ApiErrorEvent({
          model: 'test-model',
          durationMs: 100,
          promptId: 'user_query',
          errorMessage: 'test error',
        }),
      );
      vi.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const usageDir = path.join(Storage.getRuntimeBaseDir(), 'usage');
      const entries = await fs.readdir(usageDir).catch(() => []);
      expect(
        entries.filter(
          (name) => name.startsWith('api-errors-') && name.endsWith('.jsonl'),
        ),
      ).toEqual([]);
    });
  });
});
