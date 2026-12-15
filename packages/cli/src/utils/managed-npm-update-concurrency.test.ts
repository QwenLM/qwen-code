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
  linkErrorCode: '',
  linkCalls: 0,
  wxWriteFailCode: '',
  symlinkLeasesTarget: '',
  realpathFailPath: '',
  realpathFailCode: '',
}));

// Keep production deletion, creation and linking operations on the real
// filesystem. These hooks only place acquisition and directory changes at
// controlled points; the callback still executes the real rm afterward.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const lstat = actual.lstat.bind(actual);
  const link = actual.link.bind(actual);
  const mkdir = actual.mkdir.bind(actual);
  const writeFile = actual.writeFile.bind(actual);
  const realpath = actual.realpath.bind(actual);
  return {
    ...actual,
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      if (
        fixture.realpathFailPath &&
        String(args[0]) === fixture.realpathFailPath
      ) {
        const error: NodeJS.ErrnoException = new Error(
          `realpath refused (${fixture.realpathFailCode})`,
        );
        error.code = fixture.realpathFailCode;
        throw error;
      }
      return realpath(...args);
    },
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
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      const target = String(args[0]);
      if (
        fixture.symlinkLeasesTarget &&
        path.basename(target) === 'leases' &&
        !fs.existsSync(target)
      ) {
        fs.symlinkSync(fixture.symlinkLeasesTarget, target, 'dir');
      }
      return mkdir(...args);
    },
    link: async (...args: Parameters<typeof actual.link>) => {
      fixture.linkCalls++;
      if (fixture.linkErrorCode) {
        const error: NodeJS.ErrnoException = new Error(
          `hard link unsupported (${fixture.linkErrorCode})`,
        );
        error.code = fixture.linkErrorCode;
        throw error;
      }
      return link(...args);
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const opts = args[2];
      if (
        fixture.wxWriteFailCode &&
        typeof opts === 'object' &&
        opts !== null &&
        'flag' in opts &&
        opts.flag === 'wx'
      ) {
        // Simulate O_CREAT|O_EXCL creating a 0-byte target file before a mid-write ENOSPC.
        fs.writeFileSync(String(args[0]), '');
        const error: NodeJS.ErrnoException = new Error(
          `write failed (${fixture.wxWriteFailCode})`,
        );
        error.code = fixture.wxWriteFailCode;
        throw error;
      }
      return writeFile(...args);
    },
  };
});

beforeEach(() => {
  fixture.bareName = '';
  fixture.original = '';
  fixture.lstatCalls = [];
  fixture.linkErrorCode = '';
  fixture.linkCalls = 0;
  fixture.wxWriteFailCode = '';
  fixture.symlinkLeasesTarget = '';
  fixture.realpathFailPath = '';
  fixture.realpathFailCode = '';
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('managed npm lease concurrency', () => {
  it.skipIf(process.platform !== 'linux')(
    'does not overwrite a competing bare-PID lease during acquisition',
    async () => {
      const root = fs.mkdtempSync(
        path.join(fs.realpathSync(os.tmpdir()), 'qwen-lease-atomic-'),
      );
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
      const root = fs.mkdtempSync(
        path.join(fs.realpathSync(os.tmpdir()), 'qwen-prune-race-'),
      );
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
        const leaseToRelease = lateLease as ManagedNpmVersionLease | null;
        if (leaseToRelease) await leaseToRelease.release();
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
        path.join(fs.realpathSync(os.tmpdir()), 'qwen-lease-checkpoint-'),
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

  it.each(['EOPNOTSUPP', 'EPERM'] as const)(
    'falls back to atomic exclusive writeFile when link(2) fails with %s and still protects the version (R5-4)',
    async (errorCode) => {
      const root = fs.mkdtempSync(
        path.join(fs.realpathSync(os.tmpdir()), 'qwen-lease-wx-'),
      );
      const launcherId = '574c8526593fb595';
      const launcherRoot = path.join(root, launcherId);
      const versionsDir = path.join(launcherRoot, 'versions');
      const target = path.join(versionsDir, '0.29.0');
      const current = path.join(versionsDir, '0.29.4');
      try {
        for (const directory of [target, current]) {
          fs.mkdirSync(path.join(directory, 'node_modules'), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(directory, 'node_modules', 'bundle.js'),
            'runtime',
          );
        }
        fs.writeFileSync(
          path.join(launcherRoot, 'active.json'),
          JSON.stringify({ version: '0.29.4' }),
        );
        fixture.linkErrorCode = errorCode;

        const lease = await acquireManagedNpmVersionLease({
          updateRoot: root,
          launcherId,
          version: '0.29.0',
          registerExitHandler: false,
        });
        expect(fixture.linkCalls).toBeGreaterThan(0);
        expect(lease).not.toBeNull();
        expect(fs.existsSync(lease!.leasePath)).toBe(true);
        // No leftover `.tmp-*` file after exclusive write fallback.
        const leaseEntries = fs.readdirSync(path.join(launcherRoot, 'leases'));
        expect(leaseEntries.filter((n) => n.startsWith('.tmp-'))).toEqual([]);

        const pruned = await pruneManagedNpmUpdateVersions({
          updateRoot: root,
          keepVersions: 1,
          minAgeMs: 0,
          pinned: null,
        });
        expect(pruned.removed).toBe(0);
        expect(fs.existsSync(target)).toBe(true);

        await lease!.release();
        expect(fs.existsSync(lease!.leasePath)).toBe(false);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'preserves competing bare-PID lease on EEXIST even when link(2) falls back to wx (R5-4)',
    async () => {
      const root = fs.mkdtempSync(
        path.join(fs.realpathSync(os.tmpdir()), 'qwen-lease-wx-eexist-'),
      );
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
      fixture.linkErrorCode = 'EOPNOTSUPP';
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
        await lease!.release();
        expect(fs.readFileSync(bare, 'utf8')).toBe(fixture.original);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('removes a partial target file when wx fallback fails mid-write (ENOSPC)', async () => {
    const root = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'qwen-lease-wx-enospc-'),
    );
    const launcherId = '574c8526593fb595';
    fixture.linkErrorCode = 'EOPNOTSUPP';
    fixture.wxWriteFailCode = 'ENOSPC';
    try {
      const lease = await acquireManagedNpmVersionLease({
        updateRoot: root,
        launcherId,
        version: '0.29.2',
        registerExitHandler: false,
      });
      expect(lease).toBeNull();
      expect(fs.readdirSync(path.join(root, launcherId, 'leases'))).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to lock or delete when leases/ becomes an in-root symlink before per-version lock', async () => {
    const root = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'qwen-prune-symlink-'),
    );
    const launcherId = '574c8526593fb595';
    const launcherRoot = path.join(root, launcherId);
    const versionsDir = path.join(launcherRoot, 'versions');
    const target = path.join(versionsDir, '0.29.0');
    const current = path.join(versionsDir, '0.29.4');
    try {
      for (const directory of [target, current]) {
        fs.mkdirSync(path.join(directory, 'node_modules'), { recursive: true });
        fs.writeFileSync(
          path.join(directory, 'node_modules', 'bundle.js'),
          'runtime',
        );
        // Age the versions: prune captures `nowMs` once at entry, so a fresh
        // directory whose fs mtime lands at/after that instant reads as "too
        // young" under minAgeMs 0 and is kept without reaching the symlink
        // guard this test exists to pin.
        const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
        fs.utimesSync(directory, old, old);
      }
      fs.writeFileSync(
        path.join(launcherRoot, 'active.json'),
        JSON.stringify({ version: '0.29.4' }),
      );
      // Plant an in-root symlink (`leases -> versions/0.29.4`) only when prune
      // creates `leases/` for the per-version lock after initial read saw ENOENT.
      fixture.symlinkLeasesTarget = current;
      const lockSpy = vi.spyOn(lockfile, 'lock');

      const pruned = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 1,
        minAgeMs: 0,
        pinned: null,
      });
      expect(pruned.removed).toBe(0);
      expect(pruned.incomplete).toBe(true);
      expect(pruned.incompleteReason).toBe('managed_updates_unreadable');
      expect(fs.existsSync(target)).toBe(true);
      const pruneLockCalls = lockSpy.mock.calls.filter((call) =>
        String(call[0]).includes('.prune-'),
      );
      expect(pruneLockCalls).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // The two launcher-level realpath guards are not reachable with a permission
  // fixture (a symlink launcher entry is skipped earlier, and realpath on a real
  // directory under a searchable parent does not fail on the directory's own
  // mode), so they are pinned by injecting the refusal at that exact call.
  for (const level of ['launcher', 'versions'] as const) {
    it(`reports incomplete when the ${level} realpath is refused`, async () => {
      const root = fs.mkdtempSync(
        path.join(fs.realpathSync(os.tmpdir()), 'qwen-prune-realpath-'),
      );
      const launcherRoot = path.join(root, '574c8526593fb595');
      const versionsDir = path.join(launcherRoot, 'versions');
      const target = path.join(versionsDir, '0.29.0');
      try {
        for (const version of ['0.29.0', '0.29.4']) {
          const dir = path.join(versionsDir, version);
          fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
          fs.writeFileSync(path.join(dir, 'node_modules', 'bundle.js'), 'x');
          const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
          fs.utimesSync(dir, old, old);
        }
        fs.writeFileSync(
          path.join(launcherRoot, 'active.json'),
          JSON.stringify({ version: '0.29.4' }),
        );
        fixture.realpathFailPath =
          level === 'launcher' ? launcherRoot : versionsDir;
        fixture.realpathFailCode = 'EACCES';
        const lockSpy = vi.spyOn(lockfile, 'lock');

        const pruned = await pruneManagedNpmUpdateVersions({
          updateRoot: root,
          keepVersions: 1,
          minAgeMs: 0,
          pinned: null,
        });
        expect(pruned.removed).toBe(0);
        expect(pruned.errors).toBeGreaterThan(0);
        expect(pruned.incomplete).toBe(true);
        expect(pruned.incompleteReason).toBe('managed_updates_unreadable');
        expect(fs.existsSync(target)).toBe(true);
        expect(
          lockSpy.mock.calls.filter((call) =>
            String(call[0]).includes('.prune-'),
          ),
        ).toEqual([]);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
