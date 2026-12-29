/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const modified = {
    ...actual,
    constants: { ...actual.constants, O_NOFOLLOW: undefined },
  };
  return { ...modified, default: modified };
});

import { readBoundedLogTail } from './daemon-logs.js';

describe('readBoundedLogTail without O_NOFOLLOW', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses a symlink swap between the fallback lstat and open', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daemon-logs-nofollow-'));
    try {
      const target = path.join(dir, 'daemon.log');
      const secret = path.join(dir, 'secret.log');
      fs.writeFileSync(
        target,
        '2026-12-18T00:00:00.000Z [INFO] [DAEMON] benign ready\n',
      );
      fs.writeFileSync(
        secret,
        '2026-12-18T00:00:00.000Z [INFO] [DAEMON] SECRET_SWAP_CONTENT\n',
      );
      const originalLstat = fs.promises.lstat.bind(fs.promises);
      vi.spyOn(fs.promises, 'lstat').mockImplementation(
        async (candidate, options) => {
          const stat = await originalLstat(candidate, options as never);
          if (candidate === target) {
            fs.unlinkSync(target);
            fs.symlinkSync(secret, target);
          }
          return stat;
        },
      );

      await expect(readBoundedLogTail(target, 4096)).rejects.toMatchObject({
        name: 'UnsafeLogPathError',
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
