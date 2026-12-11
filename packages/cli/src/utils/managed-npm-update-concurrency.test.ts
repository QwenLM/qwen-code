/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readPidNamespaceId,
  readProcStartToken,
} from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import { describe, expect, it, vi } from 'vitest';
import { acquireManagedNpmVersionLease } from './managed-npm-update.js';

const fixture = vi.hoisted(() => ({
  bareName: '',
  original: '',
  lstatCalls: [] as string[],
}));

// node:fs/promises is a non-configurable ESM namespace. Mock only lstat;
// creation, linking and the competed-for files remain real filesystem work.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const lstat = actual.lstat.bind(actual);
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const filename = String(args[0]);
      fixture.lstatCalls.push(filename);
      if (path.basename(filename) === fixture.bareName) {
        fs.writeFileSync(filename, fixture.original);
        const error: NodeJS.ErrnoException = new Error(
          'bare file appeared after the first name check',
        );
        error.code = 'ENOENT';
        throw error;
      }
      return lstat(...args);
    },
  };
});

describe('managed npm lease concurrency', () => {
  it.skipIf(process.platform !== 'linux')(
    'does not overwrite a competing bare-PID lease during acquisition',
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-lease-atomic-'));
      const launcherId = '574c8526593fb595';
      const bare = path.join(root, launcherId, 'leases', `${process.pid}.json`);
      fixture.bareName = path.basename(bare);
      fixture.original = JSON.stringify({
        version: '0.29.1',
        pid: process.pid,
        pidNs: readPidNamespaceId()! + 1,
        procStart: readProcStartToken(process.pid),
        startedAt: new Date().toISOString(),
      });
      try {
        const lease = await acquireManagedNpmVersionLease({
          updateRoot: root,
          launcherId,
          version: '0.29.2',
          registerExitHandler: false,
        });
        expect(lease).not.toBeNull();
        expect(fs.readFileSync(bare, 'utf8')).toBe(fixture.original);
        expect(path.basename(lease!.leasePath)).toMatch(
          new RegExp(`${process.pid}-[0-9a-f]{8}\\.json$`),
        );
        expect(
          fixture.lstatCalls.filter(
            (filename) => path.basename(filename) === fixture.bareName,
          ),
        ).toEqual([bare]);
        expect(fs.readFileSync(bare, 'utf8')).toBe(fixture.original);

        await lease!.release();
        expect(fs.readFileSync(bare, 'utf8')).toBe(fixture.original);
        expect(fs.existsSync(lease!.leasePath)).toBe(false);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
