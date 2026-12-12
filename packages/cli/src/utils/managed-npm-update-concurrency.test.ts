/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import lockfile from 'proper-lockfile';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readPidNamespaceId,
  readProcStartToken,
} from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireManagedNpmVersionLease,
  pruneManagedNpmUpdateVersions,
} from './managed-npm-update.js';
import type { ManagedNpmVersionLease } from './managed-npm-update.js';

const fixture = vi.hoisted(() => ({
  bareName: '',
  original: '',
  lstatCalls: [] as string[],
}));

// Keep production deletion, creation and linking operations on the real
// filesystem. These hooks only place acquisition and directory changes at
// controlled points; the callback still executes the real rm afterward.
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

beforeEach(() => {
  fixture.bareName = '';
  fixture.original = '';
  fixture.lstatCalls = [];
});

afterEach(() => {
  vi.restoreAllMocks();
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

  it.skipIf(process.platform !== 'linux')(
    'serializes lease creation with the last candidate deletion',
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-prune-race-'));
      const launcherId = '574c8526593fb595';
      const launcherRoot = path.join(root, launcherId);
      const versionsDir = path.join(launcherRoot, 'versions');
      const target = path.join(versionsDir, '0.29.0');
      const current = path.join(versionsDir, '0.29.4');
      const child = spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 60000)'],
        {
          stdio: 'ignore',
        },
      );
      let lateLease: ManagedNpmVersionLease | null = null;
      let enteredDelete = false;
      const acquire = () =>
        acquireManagedNpmVersionLease({
          updateRoot: root,
          launcherId,
          version: '0.29.0',
          pid: child.pid,
          registerExitHandler: false,
        });
      try {
        await once(child, 'spawn');
        for (const directory of [target, current]) {
          fs.mkdirSync(path.join(directory, 'node_modules'), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(directory, 'node_modules', 'bundle.js'),
            'real-version-payload',
          );
        }
        fs.writeFileSync(
          path.join(launcherRoot, 'active.json'),
          JSON.stringify({ version: '0.29.4' }),
        );
        const actualRm = fs.promises.rm.bind(fs.promises);
        const rmSpy = vi
          .spyOn(fs.promises, 'rm')
          .mockImplementation(
            async (...args: Parameters<typeof fs.promises.rm>) => {
              enteredDelete = true;
              expect(String(args[0])).toBe(target);
              lateLease = await acquire();
              return actualRm(...args);
            },
          );
        const pruned = await pruneManagedNpmUpdateVersions({
          updateRoot: root,
          keepVersions: 1,
          minAgeMs: 0,
        });
        expect(pruned.removed).toBe(1);
        expect(rmSpy).toHaveBeenCalledOnce();
        expect(enteredDelete).toBe(true);
        expect(lateLease).toBeNull();
        expect(fs.existsSync(target)).toBe(false);
        expect(fs.existsSync(current)).toBe(true);

        fs.mkdirSync(path.join(target, 'node_modules'), { recursive: true });
        fs.writeFileSync(
          path.join(target, 'node_modules', 'bundle.js'),
          'runtime',
        );
        const held = await acquire();
        expect(held).not.toBeNull();
        const protectedReport = await pruneManagedNpmUpdateVersions({
          updateRoot: root,
          keepVersions: 1,
          minAgeMs: 0,
        });
        expect(protectedReport.removed).toBe(0);
        expect(protectedReport.errors).toBe(0);
        expect(fs.existsSync(target)).toBe(true);
        expect(fs.existsSync(held!.leasePath)).toBe(true);
        await held!.release();
      } finally {
        if (lateLease) await lateLease.release();
        if (
          child.pid !== undefined &&
          child.exitCode === null &&
          child.signalCode === null
        ) {
          const exited = once(child, 'exit');
          child.kill();
          await exited;
        }
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'refuses a lease when the observed directory changes before creation lock',
    async () => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-lease-checkpoint-'),
      );
      const launcherId = '574c8526593fb595';
      const launcherRoot = path.join(root, launcherId);
      const versionDir = path.join(launcherRoot, 'versions', '0.29.0');
      const child = spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 60000)'],
        {
          stdio: 'ignore',
        },
      );
      const originalLock = lockfile.lock.bind(lockfile);
      let creationLockCalls = 0;
      try {
        fs.mkdirSync(path.join(versionDir, 'node_modules'), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(versionDir, 'node_modules', 'bundle.js'),
          'runtime',
        );
        const versionLock = path.join(
          fs.realpathSync(launcherRoot),
          'leases',
          '.prune-0.29.0',
        );
        await once(child, 'spawn');
        vi.spyOn(lockfile, 'lock').mockImplementationOnce(
          async (...args: Parameters<typeof lockfile.lock>) => {
            creationLockCalls++;
            expect(args[0]).toBe(versionLock);
            await new Promise((resolve) => setImmediate(resolve));
            fs.renameSync(versionDir, `${versionDir}.detached`);
            return originalLock(...args);
          },
        );
        const lease = await acquireManagedNpmVersionLease({
          updateRoot: root,
          launcherId,
          version: '0.29.0',
          pid: child.pid,
          registerExitHandler: false,
        });
        expect(creationLockCalls).toBe(1);
        expect(lease).toBeNull();
        expect(fs.existsSync(`${versionLock}.lock`)).toBe(false);
        expect(fs.readdirSync(path.join(launcherRoot, 'leases'))).toEqual([]);
      } finally {
        vi.restoreAllMocks();
        if (
          child.pid !== undefined &&
          child.exitCode === null &&
          child.signalCode === null
        ) {
          const exited = once(child, 'exit');
          child.kill();
          await exited;
        }
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
