/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as discovery from './daemon-discovery.js';
import {
  readDaemonOccupancy,
  startDaemonOccupancyPublisher,
} from './daemon-occupancy.js';
import {
  cleanupOldRunLogDirs,
  cleanupStaleDaemonDiscoveryFiles,
  cleanupStaleUpdateLeases,
} from './daemon-runtime-hygiene.js';
import { getSseOccupancy } from './sse-occupancy.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function writeFileWithAge(
  filePath: string,
  ageMs: number,
  content: string,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  const mtime = new Date(Date.now() - ageMs);
  fs.utimesSync(filePath, mtime, mtime);
}

function makeDirWithAge(dirPath: string, ageMs: number): void {
  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(path.join(dirPath, 'daemon.log'), 'log');
  const mtime = new Date(Date.now() - ageMs);
  fs.utimesSync(path.join(dirPath, 'daemon.log'), mtime, mtime);
  fs.utimesSync(dirPath, mtime, mtime);
}

describe('daemon-runtime-hygiene', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-runtime-hygiene-')),
    );
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function discoveryRecord(
    pid: number,
    extra: Record<string, unknown> = {},
  ): string {
    return JSON.stringify({
      v: 1,
      pid,
      port: 4170,
      hostname: 'localhost',
      url: 'http://127.0.0.1:4170',
      workspaces: ['/tmp/ws'],
      primaryWorkspace: '/tmp/ws',
      startedAt: '2026-12-01T00:00:00.000Z',
      auth: 'none',
      pidNamespace: discovery.currentPidNamespace(),
      ...extra,
    });
  }

  it('removes only old dead-pid discovery records and never follows symlinks', async () => {
    const daemonDir = path.join(rootDir, 'daemon');
    const stale = path.join(daemonDir, 'daemon-4170.json');
    const current = path.join(daemonDir, 'daemon-4171.json');
    const live = path.join(daemonDir, 'daemon-4172.json');
    const recent = path.join(daemonDir, 'daemon-4173.json');
    const corruptOld = path.join(daemonDir, 'daemon-4174.json');
    const corruptRecent = path.join(daemonDir, 'daemon-4175.json');
    const token = path.join(daemonDir, 'daemon-4170-1001.token');
    const outside = path.join(rootDir, 'outside.json');
    const symlinkRecord = path.join(daemonDir, 'daemon-4176.json');

    writeFileWithAge(stale, 2 * HOUR_MS, discoveryRecord(1001));
    writeFileWithAge(current, 2 * HOUR_MS, discoveryRecord(5555));
    writeFileWithAge(live, 2 * HOUR_MS, discoveryRecord(1002));
    writeFileWithAge(recent, 5 * 60 * 1000, discoveryRecord(1001));
    writeFileWithAge(corruptOld, 25 * HOUR_MS, '{not-json');
    writeFileWithAge(corruptRecent, 2 * HOUR_MS, '{not-json');
    writeFileWithAge(token, 2 * HOUR_MS, 'secret');
    writeFileWithAge(outside, 2 * HOUR_MS, discoveryRecord(1001));
    fs.symlinkSync(outside, symlinkRecord);

    const result = await cleanupStaleDaemonDiscoveryFiles({
      daemonDir,
      currentPid: 5555,
      minAgeMs: HOUR_MS,
      isPidAlive: (pid) => pid === 1002,
    });

    expect(result.completed).toBe(true);
    expect(result.errors).toBe(0);
    expect(result.removed).toBe(2);
    expect(result.removedPaths.sort()).toEqual([stale, corruptOld].sort());
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(corruptOld)).toBe(false);
    expect(fs.existsSync(current)).toBe(true);
    expect(fs.existsSync(live)).toBe(true);
    expect(fs.existsSync(recent)).toBe(true);
    expect(fs.existsSync(corruptRecent)).toBe(true);
    expect(fs.existsSync(token)).toBe(true);
    expect(fs.existsSync(symlinkRecord)).toBe(true);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('skips a discovery record swapped for a symlink after validation', async () => {
    const daemonDir = path.join(rootDir, 'daemon');
    const record = path.join(daemonDir, 'daemon-4170.json');
    const outside = path.join(rootDir, 'outside-toctou.json');
    writeFileWithAge(record, 2 * HOUR_MS, discoveryRecord(1001));
    writeFileWithAge(outside, 2 * HOUR_MS, discoveryRecord(1001));

    let swapped = false;
    const result = await cleanupStaleDaemonDiscoveryFiles({
      daemonDir,
      currentPid: 5555,
      minAgeMs: HOUR_MS,
      isPidAlive: (pid) => {
        if (pid === 1001 && !swapped) {
          swapped = true;
          fs.renameSync(record, `${record}.retired`);
          fs.symlinkSync(outside, record);
        }
        return false;
      },
    });

    expect(swapped).toBe(true);
    expect(result.matched).toBe(1);
    expect(result.removed).toBe(0);
    expect(result.skipped).toBe(1);
    expect(fs.lstatSync(record).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('clears only the occupancy sidecars matching an exited daemon', async () => {
    const daemonDir = path.join(rootDir, 'daemon');
    const record: discovery.DaemonDiscoveryRecord = {
      v: 1,
      pid: 1001,
      port: 4170,
      hostname: '127.0.0.1',
      url: 'http://127.0.0.1:4170',
      workspaces: [rootDir],
      primaryWorkspace: rootDir,
      startedAt: '2026-12-01T00:00:00.000Z',
      serviceStartedAt: '2026-12-01T01:00:00.000Z',
      auth: 'none',
      pidNamespace: 'pid:[1]',
    };
    const canonical = discovery.writeDaemonDiscovery(record, daemonDir);
    const entry = { record, path: canonical };
    const namespace = vi
      .spyOn(discovery, 'currentPidNamespace')
      .mockReturnValue(record.pidNamespace);
    // A zombie has exited even though another signal-0 probe would succeed.
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const isPidAlive = vi.fn(() => false);
    const stop = startDaemonOccupancyPublisher(entry, getSseOccupancy, vi.fn());
    try {
      await vi.waitFor(() => expect(readDaemonOccupancy(entry)?.total).toBe(0));
      const sample = fs
        .readdirSync(daemonDir)
        .find(
          (name) => name.startsWith('occupancy-') && name.endsWith('.json'),
        )!;
      const temporary = `${sample}.12345678-1234-4234-8234-123456789abc.tmp`;
      const unknown = 'occupancy-4170-00000000000000000000000000000001.json';
      fs.writeFileSync(path.join(daemonDir, temporary), 'fixture');
      fs.writeFileSync(path.join(daemonDir, unknown), 'fixture');

      const mismatched = discovery.daemonDiscoveryFilePath(4171, daemonDir);
      fs.unlinkSync(canonical);
      writeFileWithAge(mismatched, 2 * HOUR_MS, JSON.stringify(record));
      const options = {
        daemonDir,
        currentPid: 5555,
        isPidAlive,
      };
      expect(await cleanupStaleDaemonDiscoveryFiles(options)).toMatchObject({
        removedPaths: [mismatched],
      });
      expect(kill).not.toHaveBeenCalled();
      expect(fs.readdirSync(daemonDir).sort()).toEqual(
        [sample, temporary, unknown].sort(),
      );

      writeFileWithAge(canonical, 2 * HOUR_MS, JSON.stringify(record));
      const dryRun = await cleanupStaleDaemonDiscoveryFiles({
        ...options,
        dryRun: true,
      });
      expect(dryRun).toMatchObject({ matched: 1, removed: 0 });
      expect(kill).not.toHaveBeenCalled();
      expect(fs.readdirSync(daemonDir).sort()).toEqual(
        [path.basename(canonical), sample, temporary, unknown].sort(),
      );

      isPidAlive.mockClear();
      expect(await cleanupStaleDaemonDiscoveryFiles(options)).toMatchObject({
        removedPaths: [canonical],
        errors: 0,
      });
      expect(isPidAlive).toHaveBeenCalledExactlyOnceWith(record.pid);
      expect(kill).not.toHaveBeenCalled();
      expect(fs.readdirSync(daemonDir)).toEqual([unknown]);
    } finally {
      kill.mockRestore();
      namespace.mockRestore();
      await stop();
    }
  });

  it.each([undefined, 'pid:[1]'])(
    'keeps a namespace-less Linux discovery and its sidecars with reader namespace %s',
    async (readerNamespace) => {
      const daemonDir = path.join(rootDir, 'daemon');
      const record: discovery.DaemonDiscoveryRecord = {
        v: 1,
        pid: 1001,
        port: 4170,
        hostname: '127.0.0.1',
        url: 'http://127.0.0.1:4170',
        workspaces: [rootDir],
        primaryWorkspace: rootDir,
        startedAt: '2026-12-01T00:00:00.000Z',
        auth: 'none',
      };
      const filePath = discovery.writeDaemonDiscovery(record, daemonDir);
      writeFileWithAge(filePath, 2 * HOUR_MS, JSON.stringify(record));
      const entry = { record, path: filePath };
      const stop = startDaemonOccupancyPublisher(
        entry,
        getSseOccupancy,
        vi.fn(),
      );
      const platform = process.platform;
      const namespace = vi
        .spyOn(discovery, 'currentPidNamespace')
        .mockReturnValue(readerNamespace);
      try {
        await vi.waitFor(() =>
          expect(readDaemonOccupancy(entry)).toBeDefined(),
        );
        const files = fs.readdirSync(daemonDir).sort();
        expect(files).toHaveLength(2);
        const snapshot = files.find((file) => file.startsWith('occupancy-'))!;
        const staging = `${snapshot}.12345678-1234-4234-8234-123456789abc.tmp`;
        fs.writeFileSync(path.join(daemonDir, staging), 'fixture');
        const isPidAlive = vi.fn(() => false);
        Object.defineProperty(process, 'platform', { value: 'linux' });
        expect(
          await cleanupStaleDaemonDiscoveryFiles({
            daemonDir,
            currentPid: 5555,
            isPidAlive,
          }),
        ).toMatchObject({ matched: 0, removed: 0, skipped: 1 });
        expect(isPidAlive).not.toHaveBeenCalled();
        expect(fs.readdirSync(daemonDir).sort()).toEqual(
          [...files, staging].sort(),
        );
      } finally {
        Object.defineProperty(process, 'platform', { value: platform });
        namespace.mockRestore();
        await stop();
      }
    },
  );

  it('skips a discovery record replaced by another regular file after validation', async () => {
    const daemonDir = path.join(rootDir, 'daemon');
    const record = path.join(daemonDir, 'daemon-4170.json');
    writeFileWithAge(record, 2 * HOUR_MS, discoveryRecord(1001));

    let swapped = false;
    const result = await cleanupStaleDaemonDiscoveryFiles({
      daemonDir,
      currentPid: 5555,
      minAgeMs: HOUR_MS,
      isPidAlive: (pid) => {
        if (pid === 1001 && !swapped) {
          swapped = true;
          fs.renameSync(record, `${record}.retired`);
          fs.writeFileSync(record, discoveryRecord(1002));
        }
        return false;
      },
    });

    expect(swapped).toBe(true);
    expect(result.matched).toBe(1);
    expect(result.removed).toBe(0);
    expect(result.skipped).toBe(1);
    expect(fs.statSync(record).isFile()).toBe(true);
  });

  it('supports dryRun and abort for discovery cleanup', async () => {
    const daemonDir = path.join(rootDir, 'daemon');
    const stale = path.join(daemonDir, 'daemon-4170.json');
    writeFileWithAge(stale, 2 * HOUR_MS, discoveryRecord(1001));

    const dryRun = await cleanupStaleDaemonDiscoveryFiles({
      daemonDir,
      currentPid: 5555,
      minAgeMs: HOUR_MS,
      isPidAlive: () => false,
      dryRun: true,
    });
    expect(dryRun.matched).toBe(1);
    expect(dryRun.removed).toBe(0);
    expect(fs.existsSync(stale)).toBe(true);

    const controller = new AbortController();
    controller.abort();
    const aborted = await cleanupStaleDaemonDiscoveryFiles({
      daemonDir,
      currentPid: 5555,
      isPidAlive: () => false,
      signal: controller.signal,
    });
    expect(aborted.completed).toBe(false);
    expect(aborted.removed).toBe(0);
    expect(fs.existsSync(stale)).toBe(true);

    const missing = await cleanupStaleDaemonDiscoveryFiles({
      daemonDir: path.join(rootDir, 'missing'),
      isPidAlive: () => false,
    });
    expect(missing).toMatchObject({
      scanned: 0,
      removed: 0,
      completed: true,
    });
  });

  it('keeps discovery records written from another PID namespace', async () => {
    const daemonDir = path.join(rootDir, 'daemon');
    const foreignNamespace = path.join(daemonDir, 'daemon-4008.json');
    writeFileWithAge(
      foreignNamespace,
      2 * HOUR_MS,
      discoveryRecord(424242, {
        pidNamespace: 'pid:[4026539999]',
        port: 4008,
      }),
    );

    let currentNamespace: string | undefined;
    try {
      currentNamespace = fs.readlinkSync('/proc/self/ns/pid');
    } catch {
      currentNamespace = undefined;
    }
    const localNamespace = path.join(daemonDir, 'daemon-4009.json');
    if (currentNamespace !== undefined) {
      writeFileWithAge(
        localNamespace,
        2 * HOUR_MS,
        discoveryRecord(424243, {
          pidNamespace: currentNamespace,
          port: 4009,
        }),
      );
    }

    const result = await cleanupStaleDaemonDiscoveryFiles({
      daemonDir,
      currentPid: 5555,
      minAgeMs: HOUR_MS,
      isPidAlive: () => false,
    });

    expect(result.completed).toBe(true);
    expect(result.errors).toBe(0);
    expect(fs.existsSync(foreignNamespace)).toBe(true);
    if (currentNamespace !== undefined) {
      expect(fs.existsSync(localNamespace)).toBe(false);
      expect(result.removedPaths).toEqual([localNamespace]);
    }
  });

  it('skips discovery cleanup when the daemon directory is a symlink', async () => {
    const outsideDir = path.join(rootDir, 'outside-daemon');
    const outsideRecord = path.join(outsideDir, 'daemon-4170.json');
    writeFileWithAge(outsideRecord, 2 * HOUR_MS, discoveryRecord(1001));
    const daemonDir = path.join(rootDir, 'daemon');
    fs.symlinkSync(outsideDir, daemonDir);

    const result = await cleanupStaleDaemonDiscoveryFiles({
      daemonDir,
      currentPid: 5555,
      minAgeMs: HOUR_MS,
      isPidAlive: () => false,
    });

    expect(result.matched).toBe(0);
    expect(result.removed).toBe(0);
    expect(result.skipped).toBe(1);
    expect(fs.existsSync(outsideRecord)).toBe(true);
  });

  it('removes only old dead-pid leases and preserves active.json and versions', async () => {
    const updatesDir = path.join(rootDir, 'updates', 'npm');
    const launcher = path.join(updatesDir, '0123456789abcdef');
    const leasesDir = path.join(launcher, 'leases');
    const staleLease = path.join(leasesDir, '1001.json');
    const suffixedStaleLease = path.join(leasesDir, '1003-abcdef12.json');
    const currentLease = path.join(leasesDir, '5555.json');
    const liveLease = path.join(leasesDir, '1002.json');
    const recentLease = path.join(leasesDir, '1004.json');
    const malformedLease = path.join(leasesDir, '1005.json');
    const mismatchedLease = path.join(leasesDir, '1006.json');
    const foreignNamespaceLease = path.join(leasesDir, '1007.json');
    const pruneFile = path.join(leasesDir, '.prune-0.29.0');
    const activeFile = path.join(launcher, 'active.json');
    const versionFile = path.join(launcher, 'versions', '0.29.0', 'cli.js');

    writeFileWithAge(
      staleLease,
      2 * HOUR_MS,
      JSON.stringify({ version: '0.29.0', pid: 1001 }),
    );
    writeFileWithAge(
      suffixedStaleLease,
      2 * HOUR_MS,
      JSON.stringify({ version: '0.29.0', pid: 1003 }),
    );
    writeFileWithAge(
      currentLease,
      2 * HOUR_MS,
      JSON.stringify({ version: '0.29.0', pid: 5555 }),
    );
    writeFileWithAge(
      liveLease,
      2 * HOUR_MS,
      JSON.stringify({ version: '0.29.0', pid: 1002 }),
    );
    writeFileWithAge(
      recentLease,
      5 * 60 * 1000,
      JSON.stringify({ version: '0.29.0', pid: 1004 }),
    );
    writeFileWithAge(malformedLease, 2 * HOUR_MS, '{not-json');
    writeFileWithAge(
      mismatchedLease,
      2 * HOUR_MS,
      JSON.stringify({ version: '0.29.0', pid: 9999 }),
    );
    writeFileWithAge(
      foreignNamespaceLease,
      2 * HOUR_MS,
      JSON.stringify({ version: '0.29.0', pid: 1007, pidNs: -1 }),
    );
    writeFileWithAge(pruneFile, 2 * HOUR_MS, '');
    writeFileWithAge(activeFile, 2 * HOUR_MS, '{"version":"0.29.0"}');
    writeFileWithAge(versionFile, 2 * HOUR_MS, 'cli');

    const result = await cleanupStaleUpdateLeases({
      updatesDir,
      currentPid: 5555,
      minAgeMs: HOUR_MS,
      isPidAlive: (pid) => pid === 1002,
    });

    expect(result.completed).toBe(true);
    expect(result.errors).toBe(0);
    expect(result.removed).toBe(2);
    expect(result.removedPaths.sort()).toEqual(
      [staleLease, suffixedStaleLease].sort(),
    );
    expect(fs.existsSync(staleLease)).toBe(false);
    expect(fs.existsSync(suffixedStaleLease)).toBe(false);
    expect(fs.existsSync(currentLease)).toBe(true);
    expect(fs.existsSync(liveLease)).toBe(true);
    expect(fs.existsSync(recentLease)).toBe(true);
    expect(fs.existsSync(malformedLease)).toBe(true);
    expect(fs.existsSync(mismatchedLease)).toBe(true);
    expect(fs.existsSync(foreignNamespaceLease)).toBe(true);
    expect(fs.existsSync(pruneFile)).toBe(true);
    expect(fs.existsSync(activeFile)).toBe(true);
    expect(fs.existsSync(versionFile)).toBe(true);
  });

  it('skips a lease swapped for a symlink after validation', async () => {
    const updatesDir = path.join(rootDir, 'updates', 'npm');
    const launcher = path.join(updatesDir, '0123456789abcdef');
    const lease = path.join(launcher, 'leases', '1001.json');
    const outside = path.join(rootDir, 'outside-lease.json');
    writeFileWithAge(
      lease,
      2 * HOUR_MS,
      JSON.stringify({ version: '0.29.0', pid: 1001 }),
    );
    writeFileWithAge(outside, 2 * HOUR_MS, 'outside');

    let swapped = false;
    const result = await cleanupStaleUpdateLeases({
      updatesDir,
      currentPid: 5555,
      minAgeMs: HOUR_MS,
      isPidAlive: (pid) => {
        if (pid === 1001 && !swapped) {
          swapped = true;
          fs.renameSync(lease, `${lease}.retired`);
          fs.symlinkSync(outside, lease);
        }
        return false;
      },
    });

    expect(swapped).toBe(true);
    expect(result.matched).toBe(1);
    expect(result.removed).toBe(0);
    expect(result.skipped).toBe(1);
    expect(fs.lstatSync(lease).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('skips a lease replaced by another regular file after validation', async () => {
    const updatesDir = path.join(rootDir, 'updates', 'npm');
    const launcher = path.join(updatesDir, '0123456789abcdef');
    const lease = path.join(launcher, 'leases', '1001.json');
    writeFileWithAge(
      lease,
      2 * HOUR_MS,
      JSON.stringify({ version: '0.29.0', pid: 1001 }),
    );

    let swapped = false;
    const result = await cleanupStaleUpdateLeases({
      updatesDir,
      currentPid: 5555,
      minAgeMs: HOUR_MS,
      isPidAlive: (pid) => {
        if (pid === 1001 && !swapped) {
          swapped = true;
          fs.renameSync(lease, `${lease}.retired`);
          fs.writeFileSync(
            lease,
            JSON.stringify({ version: '0.29.0', pid: 1002 }),
          );
        }
        return false;
      },
    });

    expect(swapped).toBe(true);
    expect(result.matched).toBe(1);
    expect(result.removed).toBe(0);
    expect(result.skipped).toBe(1);
    expect(fs.statSync(lease).isFile()).toBe(true);
  });

  it('skips symlinked updates roots and ancestors when managedRoot is provided', async () => {
    const rootLease = path.join(
      rootDir,
      'outside-npm',
      'launcher-a',
      'leases',
      '1001-deadbeef.json',
    );
    writeFileWithAge(
      rootLease,
      2 * HOUR_MS,
      JSON.stringify({ version: '0.29.0', pid: 1001 }),
    );
    const updatesDir = path.join(rootDir, 'updates', 'npm');
    fs.mkdirSync(path.dirname(updatesDir), { recursive: true });
    fs.symlinkSync(path.join(rootDir, 'outside-npm'), updatesDir);

    const rootResult = await cleanupStaleUpdateLeases({
      managedRoot: rootDir,
      updatesDir,
      currentPid: 5555,
      minAgeMs: HOUR_MS,
      isPidAlive: () => false,
    });
    expect(rootResult.completed).toBe(true);
    expect(rootResult.removed).toBe(0);
    expect(rootResult.scanned).toBe(0);
    expect(rootResult.skipped).toBe(1);
    expect(fs.existsSync(rootLease)).toBe(true);

    fs.rmSync(path.join(rootDir, 'updates'), {
      recursive: true,
      force: true,
    });
    const ancestorLease = path.join(
      rootDir,
      'outside-updates',
      'npm',
      'launcher-b',
      'leases',
      '1002-deadbeef.json',
    );
    writeFileWithAge(
      ancestorLease,
      2 * HOUR_MS,
      JSON.stringify({ version: '0.29.0', pid: 1002 }),
    );
    fs.symlinkSync(
      path.join(rootDir, 'outside-updates'),
      path.join(rootDir, 'updates'),
    );

    const ancestorResult = await cleanupStaleUpdateLeases({
      managedRoot: rootDir,
      updatesDir: path.join(rootDir, 'updates', 'npm'),
      currentPid: 5555,
      minAgeMs: HOUR_MS,
      isPidAlive: () => false,
    });
    expect(ancestorResult.completed).toBe(true);
    expect(ancestorResult.removed).toBe(0);
    expect(ancestorResult.scanned).toBe(0);
    expect(ancestorResult.skipped).toBe(1);
    expect(fs.existsSync(ancestorLease)).toBe(true);
  });

  it('cleans old run-log directories while protecting the latest link target', async () => {
    const logsDir = path.join(rootDir, 'logs');
    const runsDir = path.join(logsDir, 'runs');
    const oldRun = path.join(runsDir, 'old-run');
    const recentRun = path.join(runsDir, 'recent-run');
    const protectedRun = path.join(runsDir, 'latest-run');
    const outsideDir = path.join(rootDir, 'outside-run');
    const linkedRun = path.join(runsDir, 'linked-run');
    const locator = path.join(runsDir, 'recent-fallback');

    makeDirWithAge(oldRun, 2 * DAY_MS);
    makeDirWithAge(recentRun, 2 * HOUR_MS);
    makeDirWithAge(protectedRun, 2 * DAY_MS);
    makeDirWithAge(outsideDir, 2 * DAY_MS);
    fs.symlinkSync(outsideDir, linkedRun);
    fs.writeFileSync(locator, 'latest-run\n');
    fs.symlinkSync(
      path.join('runs', 'latest-run'),
      path.join(logsDir, 'latest'),
    );

    const cutoff = new Date(Date.now() - DAY_MS);
    const dryRun = await cleanupOldRunLogDirs({
      logsDir,
      cutoffDate: cutoff,
      dryRun: true,
    });
    expect(dryRun.matched).toBe(1);
    expect(dryRun.removed).toBe(0);
    expect(fs.existsSync(oldRun)).toBe(true);

    const result = await cleanupOldRunLogDirs({ logsDir, cutoffDate: cutoff });
    expect(result.completed).toBe(true);
    expect(result.errors).toBe(0);
    expect(result.removed).toBe(1);
    expect(result.removedPaths).toEqual([oldRun]);
    expect(fs.existsSync(oldRun)).toBe(false);
    expect(fs.existsSync(recentRun)).toBe(true);
    expect(fs.existsSync(protectedRun)).toBe(true);
    expect(fs.existsSync(linkedRun)).toBe(true);
    expect(fs.existsSync(outsideDir)).toBe(true);
    expect(fs.existsSync(locator)).toBe(true);
  });

  it('prunes the sibling audits directory with an old run directory', async () => {
    const logsDir = path.join(rootDir, 'logs');
    const runDir = path.join(logsDir, 'runs', 'run-abc');
    const auditDir = path.join(logsDir, 'audits', 'run-abc');
    makeDirWithAge(runDir, 2 * DAY_MS);
    makeDirWithAge(auditDir, 2 * DAY_MS);
    const result = await cleanupOldRunLogDirs({
      logsDir,
      cutoffDate: new Date(Date.now() - DAY_MS),
    });
    expect(result.completed).toBe(true);
    expect(result.errors).toBe(0);
    expect(fs.existsSync(runDir)).toBe(false);
    expect(fs.existsSync(auditDir)).toBe(false);
  });

  it('does not delete external audit dirs through a symlinked audits root', async () => {
    const logsDir = path.join(rootDir, 'logs');
    const runDir = path.join(logsDir, 'runs', 'run-abc');
    const outside = path.join(rootDir, 'outside-audits');
    makeDirWithAge(runDir, 2 * DAY_MS);
    fs.mkdirSync(path.join(outside, 'run-abc'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'run-abc', 'keep.txt'), 'keep');
    fs.symlinkSync(outside, path.join(logsDir, 'audits'));
    const result = await cleanupOldRunLogDirs({
      logsDir,
      cutoffDate: new Date(Date.now() - DAY_MS),
    });
    expect(result.completed).toBe(true);
    expect(result.errors).toBe(0);
    expect(fs.existsSync(runDir)).toBe(false);
    expect(fs.existsSync(path.join(outside, 'run-abc', 'keep.txt'))).toBe(true);
  });

  it('keeps aged run-log directories whose -p<pid> process is alive', async () => {
    const logsDir = path.join(rootDir, 'logs');
    const runsDir = path.join(logsDir, 'runs');
    const liveRun = path.join(runsDir, '2026-10-01T00-00-00-p424242');
    const deadRun = path.join(runsDir, '2026-10-01T00-00-00-p434343');
    makeDirWithAge(liveRun, 2 * DAY_MS);
    makeDirWithAge(deadRun, 2 * DAY_MS);
    fs.writeFileSync(path.join(liveRun, 'daemon.log'), 'fresh log content');
    fs.utimesSync(
      liveRun,
      new Date(Date.now() - 2 * DAY_MS),
      new Date(Date.now() - 2 * DAY_MS),
    );

    const result = await cleanupOldRunLogDirs({
      logsDir,
      cutoffDate: new Date(Date.now() - DAY_MS),
      isPidAlive: (pid) => pid === 424242,
    });

    expect(result.completed).toBe(true);
    expect(result.errors).toBe(0);
    expect(result.matched).toBe(1);
    expect(result.removedPaths).toEqual([deadRun]);
    expect(fs.existsSync(liveRun)).toBe(true);
    expect(fs.existsSync(deadRun)).toBe(false);
  });

  it('refuses to sweep when the runs directory itself is a symlink', async () => {
    const logsDir = path.join(rootDir, 'logs');
    const outsideRuns = path.join(rootDir, 'outside-runs');
    const oldRun = path.join(outsideRuns, 'old-run');
    makeDirWithAge(oldRun, 2 * DAY_MS);
    fs.mkdirSync(logsDir, { recursive: true });
    fs.symlinkSync(outsideRuns, path.join(logsDir, 'runs'));

    const result = await cleanupOldRunLogDirs({
      logsDir,
      cutoffDate: new Date(Date.now() - DAY_MS),
    });
    expect(result.matched).toBe(0);
    expect(result.removed).toBe(0);
    expect(result.skipped).toBe(1);
    expect(fs.existsSync(oldRun)).toBe(true);
  });

  it('honors abort before starting run-log cleanup', async () => {
    const logsDir = path.join(rootDir, 'logs');
    const oldRun = path.join(logsDir, 'runs', 'old-run');
    makeDirWithAge(oldRun, 2 * DAY_MS);
    const controller = new AbortController();
    controller.abort();
    const result = await cleanupOldRunLogDirs({
      logsDir,
      cutoffDate: new Date(Date.now() - DAY_MS),
      signal: controller.signal,
    });
    expect(result.completed).toBe(false);
    expect(result.removed).toBe(0);
    expect(fs.existsSync(oldRun)).toBe(true);
  });
});
