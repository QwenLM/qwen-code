/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import {
  readPidNamespaceId,
  readProcStartToken,
} from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';
import {
  acquireManagedNpmVersionLease,
  DEFAULT_MANAGED_NPM_MIN_AGE_MS,
  prepareManagedNpmUpdate,
  pruneManagedNpmUpdateVersions,
} from './managed-npm-update.js';

const LAUNCHER_ID = '574c8526593fb595';
const DAY_MS = 24 * 60 * 60 * 1000;

function writeVersion(
  versionsDir: string,
  version: string,
  mtime: Date,
  payload = 'x'.repeat(128),
): string {
  const dir = path.join(versionsDir, version);
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'bundle.js'), payload);
  fs.utimesSync(dir, mtime, mtime);
  return dir;
}

describe('pruneManagedNpmUpdateVersions', () => {
  const tempDirs: string[] = [];
  const children: Array<ReturnType<typeof spawn>> = [];

  async function startLiveChild() {
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 60_000)'],
      { stdio: 'ignore' },
    );
    children.push(child);
    await once(child, 'spawn');
    return child;
  }

  async function stopChild(child: ReturnType<typeof spawn>) {
    if (
      child.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
  }

  function readCurrentIdentity(pid: number) {
    return {
      pidNs: readPidNamespaceId(),
      procStart: readProcStartToken(pid),
    };
  }

  afterEach(async () => {
    for (const child of children.splice(0)) await stopChild(child);
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const mkTempRoot = () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-managed-npm-prune-'),
    );
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps active, pinned, newest N, and within-grace versions while pruning older versions and dead staging dirs', async () => {
    const root = mkTempRoot();
    const launcherRoot = path.join(root, LAUNCHER_ID);
    const versionsDir = path.join(launcherRoot, 'versions');
    fs.mkdirSync(versionsDir, { recursive: true });

    const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
    const oldDate = new Date(nowMs - 5 * DAY_MS);
    const recentDate = new Date(nowMs - 2 * 60 * 60 * 1000); // within 24h grace

    // 0.29.8 and 0.29.7 are newest 2 (kept by keepVersions=2)
    const v298 = writeVersion(versionsDir, '0.29.8', oldDate);
    const v297 = writeVersion(versionsDir, '0.29.7', oldDate);
    // 0.29.6 is recent (< 24h grace) -> kept
    const v296 = writeVersion(versionsDir, '0.29.6', recentDate);
    // 0.29.5 is pinned by running process -> kept
    const v295 = writeVersion(versionsDir, '0.29.5', oldDate);
    // 0.29.4 is pointed to by active.json -> kept
    const v294 = writeVersion(versionsDir, '0.29.4', oldDate);
    // 0.29.3 and 0.29.2 are old and unreferenced -> pruned
    const v293 = writeVersion(versionsDir, '0.29.3', oldDate, 'a'.repeat(200));
    const v292 = writeVersion(versionsDir, '0.29.2', oldDate, 'b'.repeat(300));

    // A genuinely dead child provides the identity-checked stale lease that
    // authorizes reclaiming its matching orphaned staging directory.
    const child = await startLiveChild();
    const childLease = await acquireManagedNpmVersionLease({
      updateRoot: root,
      launcherId: LAUNCHER_ID,
      version: '0.29.9',
      pid: child.pid,
      registerExitHandler: false,
    });
    expect(childLease).not.toBeNull();
    const deadStaging = path.join(versionsDir, `.0.29.9-${child.pid}-abc123`);
    fs.mkdirSync(deadStaging, { recursive: true });
    fs.writeFileSync(path.join(deadStaging, 'partial.bin'), 'c'.repeat(50));
    await stopChild(child);
    const ownerContent = fs.readFileSync(childLease!.leasePath, 'utf8');
    fs.writeFileSync(path.join(deadStaging, '.qwen-owner.json'), ownerContent);

    fs.writeFileSync(
      path.join(launcherRoot, 'active.json'),
      JSON.stringify({ version: '0.29.4' }),
    );

    const preview = await pruneManagedNpmUpdateVersions({
      updateRoot: root,
      keepVersions: 2,
      minAgeMs: DEFAULT_MANAGED_NPM_MIN_AGE_MS,
      dryRun: true,
      now: () => nowMs,
      pinned: { launcherId: LAUNCHER_ID, version: '0.29.5' },
    });
    expect(preview).toEqual({
      removed: 2,
      kept: 5,
      orphanedStagingRemoved: 1,
      reclaimedBytes: 550 + Buffer.byteLength(ownerContent),
      errors: 0,
      removedVersions: ['0.29.3', '0.29.2'],
    });
    expect(fs.existsSync(v293)).toBe(true);
    expect(fs.existsSync(v292)).toBe(true);
    expect(fs.existsSync(deadStaging)).toBe(true);

    const actual = await pruneManagedNpmUpdateVersions({
      updateRoot: root,
      keepVersions: 2,
      minAgeMs: DEFAULT_MANAGED_NPM_MIN_AGE_MS,
      dryRun: false,
      now: () => nowMs,
      pinned: { launcherId: LAUNCHER_ID, version: '0.29.5' },
    });
    expect(actual).toEqual(preview);

    expect(fs.existsSync(v298)).toBe(true);
    expect(fs.existsSync(v297)).toBe(true);
    expect(fs.existsSync(v296)).toBe(true);
    expect(fs.existsSync(v295)).toBe(true);
    expect(fs.existsSync(v294)).toBe(true);
    expect(fs.existsSync(v293)).toBe(false);
    expect(fs.existsSync(v292)).toBe(false);
    expect(fs.existsSync(deadStaging)).toBe(false);
  });

  it('fails closed when active.json is corrupt JSON', async () => {
    const root = mkTempRoot();
    const launcherRoot = path.join(root, LAUNCHER_ID);
    const versionsDir = path.join(launcherRoot, 'versions');
    fs.mkdirSync(versionsDir, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * DAY_MS);
    const v1 = writeVersion(versionsDir, '0.29.1', oldDate);
    const v2 = writeVersion(versionsDir, '0.29.2', oldDate);
    const v3 = writeVersion(versionsDir, '0.29.3', oldDate);
    fs.writeFileSync(path.join(launcherRoot, 'active.json'), '{broken');

    const res = await pruneManagedNpmUpdateVersions({
      updateRoot: root,
      keepVersions: 1,
      minAgeMs: 0,
      pinned: null,
    });
    expect(res.removed).toBe(0);
    expect(fs.existsSync(v1)).toBe(true);
    expect(fs.existsSync(v2)).toBe(true);
    expect(fs.existsSync(v3)).toBe(true);
  });

  it('skips a launcher when active.json is locked by an active update', async () => {
    const root = mkTempRoot();
    const launcherRoot = path.join(root, LAUNCHER_ID);
    const versionsDir = path.join(launcherRoot, 'versions');
    fs.mkdirSync(versionsDir, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * DAY_MS);
    const v1 = writeVersion(versionsDir, '0.29.1', oldDate);
    writeVersion(versionsDir, '0.29.2', oldDate);
    const activeFile = path.join(launcherRoot, 'active.json');
    fs.writeFileSync(activeFile, JSON.stringify({ version: '0.29.2' }));

    const release = await lockfile.lock(activeFile, { realpath: false });
    try {
      const res = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 1,
        minAgeMs: 0,
        pinned: null,
      });
      expect(res.removed).toBe(0);
      expect(res.errors).toBe(0);
      expect(fs.existsSync(v1)).toBe(true);
    } finally {
      await release();
    }
  });

  it('clamps keepVersions <= 0 to 1 and never follows symlinks outside updateRoot', async () => {
    const root = mkTempRoot();
    const externalDir = mkTempRoot();
    const externalVictim = path.join(externalDir, 'victim');
    fs.mkdirSync(externalVictim, { recursive: true });
    fs.writeFileSync(path.join(externalVictim, 'keep.txt'), 'safe');

    const launcherRoot = path.join(root, LAUNCHER_ID);
    const versionsDir = path.join(launcherRoot, 'versions');
    fs.mkdirSync(versionsDir, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * DAY_MS);

    const v2 = writeVersion(versionsDir, '0.29.2', oldDate);
    fs.symlinkSync(externalVictim, path.join(versionsDir, '0.29.1'));

    const res = await pruneManagedNpmUpdateVersions({
      updateRoot: root,
      keepVersions: 0,
      minAgeMs: 0,
      pinned: null,
    });
    expect(res.removed).toBe(0);
    expect(res.kept).toBe(1);
    expect(fs.existsSync(v2)).toBe(true);
    expect(fs.existsSync(path.join(externalVictim, 'keep.txt'))).toBe(true);
  });

  it('protects live leases and reclaims leases and staging from a genuinely dead process', async () => {
    const root = mkTempRoot();
    const launcherRoot = path.join(root, LAUNCHER_ID);
    const versionsDir = path.join(launcherRoot, 'versions');
    fs.mkdirSync(versionsDir, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * DAY_MS);
    const liveVersion = writeVersion(versionsDir, '0.29.1', oldDate);
    const deadVersion = writeVersion(versionsDir, '0.29.2', oldDate);
    writeVersion(versionsDir, '0.29.3', oldDate);
    fs.writeFileSync(
      path.join(launcherRoot, 'active.json'),
      JSON.stringify({ version: '0.29.3' }),
    );
    const liveLease = await acquireManagedNpmVersionLease({
      updateRoot: root,
      launcherId: LAUNCHER_ID,
      version: '0.29.1',
      registerExitHandler: false,
    });
    expect(liveLease).not.toBeNull();
    const child = await startLiveChild();
    const childLease = await acquireManagedNpmVersionLease({
      updateRoot: root,
      launcherId: LAUNCHER_ID,
      version: '0.29.2',
      pid: child.pid,
      registerExitHandler: false,
    });
    expect(childLease).not.toBeNull();
    const deadLeasePath = childLease!.leasePath;
    const deadStaging = path.join(versionsDir, `.0.29.2-${child.pid}-abc123`);
    fs.mkdirSync(deadStaging, { recursive: true });
    await stopChild(child);
    fs.writeFileSync(
      path.join(deadStaging, '.qwen-owner.json'),
      fs.readFileSync(deadLeasePath, 'utf8'),
    );

    const preview = await pruneManagedNpmUpdateVersions({
      updateRoot: root,
      keepVersions: 1,
      minAgeMs: 0,
      dryRun: true,
      pinned: null,
    });
    expect(preview.removedVersions).toEqual(['0.29.2']);
    expect(preview.orphanedStagingRemoved).toBe(1);
    expect(fs.existsSync(deadLeasePath)).toBe(true);
    expect(fs.existsSync(deadStaging)).toBe(true);
    expect(fs.existsSync(deadVersion)).toBe(true);

    const actual = await pruneManagedNpmUpdateVersions({
      updateRoot: root,
      keepVersions: 1,
      minAgeMs: 0,
      dryRun: false,
      pinned: null,
    });
    expect(actual.removedVersions).toEqual(['0.29.2']);
    expect(actual.orphanedStagingRemoved).toBe(1);
    expect(fs.existsSync(liveVersion)).toBe(true);
    expect(fs.existsSync(deadVersion)).toBe(false);
    expect(fs.existsSync(deadLeasePath)).toBe(false);
    expect(fs.existsSync(deadStaging)).toBe(false);
    await liveLease?.release();
  });

  it.skipIf(process.platform !== 'linux')(
    'preserves foreign or unproven leases and their staging directories (R4-1)',
    async () => {
      const root = mkTempRoot();
      const launcherRoot = path.join(root, LAUNCHER_ID);
      const versionsDir = path.join(launcherRoot, 'versions');
      const leasesDir = path.join(launcherRoot, 'leases');
      fs.mkdirSync(versionsDir, { recursive: true });
      fs.mkdirSync(leasesDir, { recursive: true });
      const oldDate = new Date(Date.now() - 10 * DAY_MS);
      const foreignVersion = writeVersion(versionsDir, '0.29.1', oldDate);
      const legacyVersion = writeVersion(versionsDir, '0.29.2', oldDate);
      writeVersion(versionsDir, '0.29.3', oldDate);
      fs.writeFileSync(
        path.join(launcherRoot, 'active.json'),
        JSON.stringify({ version: '0.29.3' }),
      );
      const identity = readCurrentIdentity(process.pid);
      expect(identity.pidNs).not.toBeNull();
      expect(identity.procStart).not.toBeNull();
      const foreignLease = path.join(leasesDir, '99999999.json');
      const legacyLease = path.join(leasesDir, '99999998.json');
      fs.writeFileSync(
        foreignLease,
        JSON.stringify({
          version: '0.29.1',
          pid: 99999999,
          pidNs: identity.pidNs! + 1,
          procStart: identity.procStart,
          startedAt: new Date().toISOString(),
        }),
      );
      fs.writeFileSync(
        legacyLease,
        JSON.stringify({
          version: '0.29.2',
          pid: 99999998,
          startedAt: new Date().toISOString(),
        }),
      );
      const unknownStaging = path.join(versionsDir, '.0.29.1-99999997-abc123');
      fs.mkdirSync(unknownStaging, { recursive: true });

      const preview = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 1,
        minAgeMs: 0,
        dryRun: true,
        pinned: null,
      });
      expect(preview.removedVersions).toEqual([]);
      expect(preview.orphanedStagingRemoved).toBe(0);
      expect(fs.existsSync(unknownStaging)).toBe(true);

      const actual = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 1,
        minAgeMs: 0,
        pinned: null,
      });
      expect(actual.removedVersions).toEqual([]);
      expect(actual.orphanedStagingRemoved).toBe(0);
      expect(actual.kept).toBe(3);
      expect(fs.existsSync(foreignLease)).toBe(true);
      expect(fs.existsSync(legacyLease)).toBe(true);
      expect(fs.existsSync(foreignVersion)).toBe(true);
      expect(fs.existsSync(legacyVersion)).toBe(true);
      expect(fs.existsSync(unknownStaging)).toBe(true);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'writes a suffix lease instead of replacing an unproven bare-PID record (R4-1)',
    async () => {
      const root = mkTempRoot();
      const leasesDir = path.join(root, LAUNCHER_ID, 'leases');
      fs.mkdirSync(leasesDir, { recursive: true });
      const identity = readCurrentIdentity(process.pid);
      const barePath = path.join(leasesDir, `${process.pid}.json`);
      const original = JSON.stringify({
        version: '0.29.1',
        pid: process.pid,
        pidNs: identity.pidNs! + 1,
        procStart: identity.procStart,
        startedAt: new Date().toISOString(),
      });
      fs.writeFileSync(barePath, original);

      const lease = await acquireManagedNpmVersionLease({
        updateRoot: root,
        launcherId: LAUNCHER_ID,
        version: '0.29.2',
        registerExitHandler: false,
      });
      expect(lease).not.toBeNull();
      expect(path.basename(lease!.leasePath)).toMatch(
        new RegExp(`${process.pid}-[0-9a-f]{8}\\.json$`),
      );
      expect(fs.readFileSync(barePath, 'utf8')).toBe(original);
      const record = JSON.parse(fs.readFileSync(lease!.leasePath, 'utf8')) as {
        pidNs?: unknown;
        procStart?: unknown;
      };
      expect(record.pidNs).toBe(identity.pidNs);
      expect(record.procStart).toBe(identity.procStart);

      await lease!.release();
      expect(fs.readFileSync(barePath, 'utf8')).toBe(original);
    },
  );

  it('fails closed on corrupt live lease files and supports acquire/release', async () => {
    const root = mkTempRoot();
    const launcherRoot = path.join(root, LAUNCHER_ID);
    const versionsDir = path.join(launcherRoot, 'versions');
    const leasesDir = path.join(launcherRoot, 'leases');
    fs.mkdirSync(versionsDir, { recursive: true });
    fs.mkdirSync(leasesDir, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * DAY_MS);
    const v1 = writeVersion(versionsDir, '0.29.1', oldDate);
    writeVersion(versionsDir, '0.29.2', oldDate);
    fs.writeFileSync(
      path.join(launcherRoot, 'active.json'),
      JSON.stringify({ version: '0.29.2' }),
    );
    fs.writeFileSync(path.join(leasesDir, `${process.pid}.json`), '{broken');

    const blocked = await pruneManagedNpmUpdateVersions({
      updateRoot: root,
      keepVersions: 1,
      minAgeMs: 0,
      pinned: null,
    });
    expect(blocked.removed).toBe(0);
    expect(fs.existsSync(v1)).toBe(true);

    fs.writeFileSync(
      path.join(leasesDir, `${process.pid}.json`),
      JSON.stringify({ version: '0.29.1' }),
    );
    const lease = await acquireManagedNpmVersionLease({
      updateRoot: root,
      launcherId: LAUNCHER_ID,
      version: '0.29.1',
      registerExitHandler: false,
    });
    expect(lease).not.toBeNull();
    expect(lease!.version).toBe('0.29.1');
    expect(fs.existsSync(lease!.leasePath)).toBe(true);
    await lease!.release();
    expect(fs.existsSync(lease!.leasePath)).toBe(false);
  });

  it('honors a live lease written mid-prune before deleting that version (F1)', async () => {
    const root = mkTempRoot();
    const launcherRoot = path.join(root, LAUNCHER_ID);
    const versionsDir = path.join(launcherRoot, 'versions');
    fs.mkdirSync(versionsDir, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * DAY_MS);

    // Prune walks versions in descending semver order: 0.29.3 (kept),
    // 0.29.2 (removed first), 0.29.1 (candidate removed second).
    const v3 = writeVersion(versionsDir, '0.29.3', oldDate);
    const v2 = writeVersion(versionsDir, '0.29.2', oldDate);
    const v1 = writeVersion(versionsDir, '0.29.1', oldDate);
    fs.writeFileSync(
      path.join(launcherRoot, 'active.json'),
      JSON.stringify({ version: '0.29.3' }),
    );

    const realRm = fs.promises.rm.bind(fs.promises);
    const lateLeaseRef: {
      current: Awaited<ReturnType<typeof acquireManagedNpmVersionLease>>;
    } = { current: null };
    const rmSpy = vi
      .spyOn(fs.promises, 'rm')
      .mockImplementation(async (targetPath, opts) => {
        // While 0.29.2 is being deleted, a sibling process starts on 0.29.1
        // and registers its live lease after the initial lease-dir scan.
        if (String(targetPath).endsWith(`${path.sep}0.29.2`)) {
          lateLeaseRef.current = await acquireManagedNpmVersionLease({
            updateRoot: root,
            launcherId: LAUNCHER_ID,
            version: '0.29.1',
            registerExitHandler: false,
          });
        }
        return realRm(targetPath, opts);
      });

    try {
      const res = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 1,
        minAgeMs: 0,
        pinned: null,
      });
      expect(lateLeaseRef.current).not.toBeNull();
      expect(res.removedVersions).toEqual(['0.29.2']);
      expect(res.removed).toBe(1);
      expect(res.kept).toBe(2);
      expect(fs.existsSync(v3)).toBe(true);
      expect(fs.existsSync(v2)).toBe(false);
      expect(fs.existsSync(v1)).toBe(true);
    } finally {
      rmSpy.mockRestore();
      await lateLeaseRef.current?.release();
    }
  });

  it('fails closed when leases is a symlink, a regular file, or contains a symlinked lease file', async () => {
    const oldDate = new Date(Date.now() - 10 * DAY_MS);

    // Case 1: symlinked leases directory pointing outside launcherRoot
    const root1 = mkTempRoot();
    const externalLeases = mkTempRoot();
    const launcher1 = path.join(root1, LAUNCHER_ID);
    const versions1 = path.join(launcher1, 'versions');
    fs.mkdirSync(versions1, { recursive: true });
    const v1a = writeVersion(versions1, '0.29.1', oldDate);
    writeVersion(versions1, '0.29.2', oldDate);
    fs.writeFileSync(
      path.join(launcher1, 'active.json'),
      JSON.stringify({ version: '0.29.2' }),
    );
    fs.symlinkSync(externalLeases, path.join(launcher1, 'leases'));

    const res1 = await pruneManagedNpmUpdateVersions({
      updateRoot: root1,
      keepVersions: 1,
      minAgeMs: 0,
      pinned: null,
    });
    expect(res1.removed).toBe(0);
    expect(fs.existsSync(v1a)).toBe(true);
    // acquireManagedNpmVersionLease also refuses to follow a symlinked leases dir
    const refusedLease = await acquireManagedNpmVersionLease({
      updateRoot: root1,
      launcherId: LAUNCHER_ID,
      version: '0.29.2',
      registerExitHandler: false,
    });
    expect(refusedLease).toBeNull();
    expect(fs.readdirSync(externalLeases)).toEqual([]);

    // Case 2: leases path occupied by a regular file (blocks lease writes)
    const root2 = mkTempRoot();
    const launcher2 = path.join(root2, LAUNCHER_ID);
    const versions2 = path.join(launcher2, 'versions');
    fs.mkdirSync(versions2, { recursive: true });
    const v2a = writeVersion(versions2, '0.29.1', oldDate);
    writeVersion(versions2, '0.29.2', oldDate);
    fs.writeFileSync(
      path.join(launcher2, 'active.json'),
      JSON.stringify({ version: '0.29.2' }),
    );
    fs.writeFileSync(path.join(launcher2, 'leases'), 'not-a-directory');

    const res2 = await pruneManagedNpmUpdateVersions({
      updateRoot: root2,
      keepVersions: 1,
      minAgeMs: 0,
      pinned: null,
    });
    expect(res2.removed).toBe(0);
    expect(fs.existsSync(v2a)).toBe(true);

    // Case 3: symlinked <pid>.json file inside leases directory
    const root3 = mkTempRoot();
    const externalLeaseFile = path.join(mkTempRoot(), 'outside.json');
    fs.writeFileSync(
      externalLeaseFile,
      JSON.stringify({ version: '0.29.1', pid: process.pid }),
    );
    const launcher3 = path.join(root3, LAUNCHER_ID);
    const versions3 = path.join(launcher3, 'versions');
    const leases3 = path.join(launcher3, 'leases');
    fs.mkdirSync(versions3, { recursive: true });
    fs.mkdirSync(leases3, { recursive: true });
    const v3a = writeVersion(versions3, '0.29.1', oldDate);
    writeVersion(versions3, '0.29.2', oldDate);
    fs.writeFileSync(
      path.join(launcher3, 'active.json'),
      JSON.stringify({ version: '0.29.2' }),
    );
    fs.symlinkSync(
      externalLeaseFile,
      path.join(leases3, `${process.pid}.json`),
    );

    const res3 = await pruneManagedNpmUpdateVersions({
      updateRoot: root3,
      keepVersions: 1,
      minAgeMs: 0,
      pinned: null,
    });
    expect(res3.removed).toBe(0);
    expect(fs.existsSync(v3a)).toBe(true);
  });

  it('stops fail-closed when a live lease becomes unreadable mid-prune', async () => {
    const root = mkTempRoot();
    const launcherRoot = path.join(root, LAUNCHER_ID);
    const versionsDir = path.join(launcherRoot, 'versions');
    const leasesDir = path.join(launcherRoot, 'leases');
    fs.mkdirSync(versionsDir, { recursive: true });
    fs.mkdirSync(leasesDir, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * DAY_MS);

    writeVersion(versionsDir, '0.29.3', oldDate);
    const v2 = writeVersion(versionsDir, '0.29.2', oldDate);
    const v1 = writeVersion(versionsDir, '0.29.1', oldDate);
    fs.writeFileSync(
      path.join(launcherRoot, 'active.json'),
      JSON.stringify({ version: '0.29.3' }),
    );

    const realRm = fs.promises.rm.bind(fs.promises);
    const rmSpy = vi
      .spyOn(fs.promises, 'rm')
      .mockImplementation(async (targetPath, opts) => {
        if (String(targetPath).endsWith(`${path.sep}0.29.2`)) {
          fs.writeFileSync(path.join(leasesDir, `${process.pid}.json`), '{bad');
        }
        return realRm(targetPath, opts);
      });

    try {
      const res = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 1,
        minAgeMs: 0,
        pinned: null,
      });
      expect(res.removedVersions).toEqual(['0.29.2']);
      expect(fs.existsSync(v2)).toBe(false);
      expect(fs.existsSync(v1)).toBe(true);
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('honors concurrent lease acquisition on a fresh launcher root (R2-1)', async () => {
    const root = mkTempRoot();
    const leasesDir = path.join(root, LAUNCHER_ID, 'leases');
    // Barrier: hold both acquirers at the leases/ mkdir until both have passed
    // the lstat(ENOENT) pre-check, reproducing the two-process creation race.
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realMkdir = fs.promises.mkdir.bind(fs.promises);
    const mkdirSpy = vi
      .spyOn(fs.promises, 'mkdir')
      .mockImplementation(async (targetPath, opts) => {
        if (String(targetPath) === leasesDir) {
          arrived += 1;
          if (arrived === 2) release();
          await gate;
        }
        return realMkdir(targetPath, opts);
      });

    try {
      const sibling = await startLiveChild();
      const [a, b] = await Promise.all([
        acquireManagedNpmVersionLease({
          updateRoot: root,
          launcherId: LAUNCHER_ID,
          version: '0.29.1',
          pid: process.pid,
          registerExitHandler: false,
        }),
        acquireManagedNpmVersionLease({
          updateRoot: root,
          launcherId: LAUNCHER_ID,
          version: '0.29.1',
          pid: sibling.pid,
          registerExitHandler: false,
        }),
      ]);
      // A non-recursive mkdir throws EEXIST for the loser, which the outer
      // catch turns into a null lease — leaving that process unprotected.
      expect(mkdirSpy).toHaveBeenCalled();
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
      expect(fs.existsSync(a!.leasePath)).toBe(true);
      expect(fs.existsSync(b!.leasePath)).toBe(true);
      expect(a!.leasePath).not.toBe(b!.leasePath);
      await a?.release();
      await b?.release();
    } finally {
      mkdirSpy.mockRestore();
    }
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'does not memoize a failed or released process lease (R3-2)',
    async () => {
      vi.resetModules();
      const { ensureProcessManagedNpmVersionLease } = await import(
        './managed-npm-update.js'
      );
      const root = mkTempRoot();
      const bootstrap = path.join(root, 'bootstrap.js');
      fs.writeFileSync(bootstrap, '');
      vi.stubEnv(
        'QWEN_CODE_MANAGED_NPM_PIN',
        JSON.stringify({ bootstrap, version: '0.29.1', updateRoot: root }),
      );
      const launcherId = createHash('sha256')
        .update(fs.realpathSync(bootstrap))
        .digest('hex')
        .slice(0, 16);
      const leasesDir = path.join(root, launcherId, 'leases');
      fs.mkdirSync(leasesDir, { recursive: true });

      // A transient failure must not be cached forever: the next call may succeed.
      fs.chmodSync(leasesDir, 0o555);
      const first = await ensureProcessManagedNpmVersionLease();
      expect(first).toBeNull();

      fs.chmodSync(leasesDir, 0o755);
      const second = await ensureProcessManagedNpmVersionLease();
      expect(second).not.toBeNull();
      expect(fs.existsSync(second!.leasePath)).toBe(true);

      // Releasing clears the memo, so the next acquire is a fresh lease file,
      // not the stale released object.
      await second!.release();
      expect(fs.existsSync(second!.leasePath)).toBe(false);
      const third = await ensureProcessManagedNpmVersionLease();
      expect(third).not.toBeNull();
      expect(fs.existsSync(third!.leasePath)).toBe(true);
      await third!.release();
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'reclaims foreign-boot staging directories after the age bound while preserving fresh ones (R5-2)',
    async () => {
      const root = mkTempRoot();
      const launcherRoot = path.join(root, LAUNCHER_ID);
      const versionsDir = path.join(launcherRoot, 'versions');
      fs.mkdirSync(versionsDir, { recursive: true });
      writeVersion(versionsDir, '0.29.4', new Date(Date.now() - 5 * DAY_MS));
      fs.writeFileSync(
        path.join(launcherRoot, 'active.json'),
        JSON.stringify({ version: '0.29.4' }),
      );

      const identity = readCurrentIdentity(process.pid);
      expect(identity.pidNs).not.toBeNull();
      const foreignOwner = JSON.stringify({
        version: '0.29.5',
        pid: 99999991,
        pidNs: identity.pidNs,
        procStart: '00000000-0000-0000-0000-000000000000:42',
      });

      const freshForeign = path.join(versionsDir, '.0.29.5-99999991-aaa111');
      fs.mkdirSync(freshForeign, { recursive: true });
      fs.writeFileSync(
        path.join(freshForeign, '.qwen-owner.json'),
        foreignOwner,
      );

      const agedForeign = path.join(versionsDir, '.0.29.5-99999991-bbb222');
      fs.mkdirSync(path.join(agedForeign, 'node_modules'), { recursive: true });
      const agedOwnerFile = path.join(agedForeign, '.qwen-owner.json');
      fs.writeFileSync(agedOwnerFile, foreignOwner);
      fs.writeFileSync(
        path.join(agedForeign, 'node_modules', 'partial.js'),
        'p'.repeat(120),
      );
      const twoDaysAgo = new Date(Date.now() - 2 * DAY_MS);
      fs.utimesSync(agedOwnerFile, twoDaysAgo, twoDaysAgo);
      fs.utimesSync(
        path.join(agedForeign, 'node_modules'),
        twoDaysAgo,
        twoDaysAgo,
      );
      fs.utimesSync(agedForeign, twoDaysAgo, twoDaysAgo);

      const pruned = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 1,
        minAgeMs: 0,
        pinned: null,
      });
      expect(pruned.orphanedStagingRemoved).toBe(1);
      expect(fs.existsSync(freshForeign)).toBe(true);
      expect(fs.existsSync(agedForeign)).toBe(false);
    },
  );

  it('reclaims aged legacy active.json.<dead pid> without identity payload in both prune and prepare (R5-12)', async () => {
    const root = mkTempRoot();
    vi.stubEnv('QWEN_HOME', path.join(root, 'home'));
    vi.stubEnv('NPM_CONFIG_GLOBALCONFIG', path.join(root, 'npmrc'));
    fs.writeFileSync(path.join(root, 'npmrc'), '');
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: '@qwen-code/qwen-code', version: '1.0.0' }),
    );
    const bootstrap = path.join(root, 'cli-entry.js');
    fs.writeFileSync(bootstrap, '');
    const updateRoot = path.join(root, 'updates');
    const prepared = prepareManagedNpmUpdate('0.29.5', bootstrap, updateRoot);
    fs.mkdirSync(path.join(prepared.launcherRoot, 'versions'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(prepared.launcherRoot, 'active.json'),
      JSON.stringify({ version: '0.29.5' }),
    );

    const legacyPayload = JSON.stringify({
      version: '0.29.4',
      bootstrap,
      baseVersion: '1.0.0',
      bootstrapCtimeMs: 1,
    });
    const oldDate = new Date(Date.now() - 2 * DAY_MS);

    const agedLegacyForPrune = path.join(
      prepared.launcherRoot,
      'active.json.99999993',
    );
    fs.writeFileSync(agedLegacyForPrune, legacyPayload);
    fs.utimesSync(agedLegacyForPrune, oldDate, oldDate);

    const freshLegacy = path.join(
      prepared.launcherRoot,
      'active.json.99999994',
    );
    fs.writeFileSync(freshLegacy, legacyPayload);

    const pruned = await pruneManagedNpmUpdateVersions({
      updateRoot,
      keepVersions: 1,
      minAgeMs: 0,
      pinned: null,
    });
    expect(pruned.orphanedStagingRemoved).toBe(1);
    expect(fs.existsSync(agedLegacyForPrune)).toBe(false);
    expect(fs.existsSync(freshLegacy)).toBe(true);

    // Also reclaimed during prepareManagedNpmUpdate once past the age bound.
    fs.utimesSync(freshLegacy, oldDate, oldDate);
    prepareManagedNpmUpdate('0.29.6', bootstrap, updateRoot);
    expect(fs.existsSync(freshLegacy)).toBe(false);
  });

  it('reclaims aged lease temp files while preserving fresh ones and honoring dryRun (R5-13)', async () => {
    const root = mkTempRoot();
    const launcherRoot = path.join(root, LAUNCHER_ID);
    const versionsDir = path.join(launcherRoot, 'versions');
    const leasesDir = path.join(launcherRoot, 'leases');
    fs.mkdirSync(versionsDir, { recursive: true });
    fs.mkdirSync(leasesDir, { recursive: true });
    writeVersion(versionsDir, '0.29.4', new Date(Date.now() - 5 * DAY_MS));
    fs.writeFileSync(
      path.join(launcherRoot, 'active.json'),
      JSON.stringify({ version: '0.29.4' }),
    );

    const nowMs = Date.now();
    const freshTmp = path.join(leasesDir, '.tmp-99999991-a1b2c3d4');
    const agedTmp = path.join(leasesDir, '.tmp-99999992-deadbeef');
    fs.writeFileSync(freshTmp, '{}');
    fs.writeFileSync(agedTmp, '{}');
    const tenMinAgo = new Date(nowMs - 10 * 60 * 1000);
    fs.utimesSync(agedTmp, tenMinAgo, tenMinAgo);

    const preview = await pruneManagedNpmUpdateVersions({
      updateRoot: root,
      keepVersions: 1,
      minAgeMs: 0,
      dryRun: true,
      now: () => nowMs,
      pinned: null,
    });
    expect(preview.incomplete).toBeUndefined();
    expect(fs.existsSync(agedTmp)).toBe(true);
    expect(fs.existsSync(freshTmp)).toBe(true);

    const actual = await pruneManagedNpmUpdateVersions({
      updateRoot: root,
      keepVersions: 1,
      minAgeMs: 0,
      now: () => nowMs,
      pinned: null,
    });
    expect(actual.incomplete).toBeUndefined();
    expect(fs.existsSync(agedTmp)).toBe(false);
    expect(fs.existsSync(freshTmp)).toBe(true);
  });

  it('reports incomplete=true on lock contention, unreadable active.json, or unreadable leases (R5-14)', async () => {
    const root = mkTempRoot();
    const launcherRoot = path.join(root, LAUNCHER_ID);
    const versionsDir = path.join(launcherRoot, 'versions');
    const leasesDir = path.join(launcherRoot, 'leases');
    fs.mkdirSync(versionsDir, { recursive: true });
    fs.mkdirSync(leasesDir, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * DAY_MS);
    writeVersion(versionsDir, '0.29.1', oldDate);
    writeVersion(versionsDir, '0.29.2', oldDate);
    const activeFile = path.join(launcherRoot, 'active.json');
    fs.writeFileSync(activeFile, JSON.stringify({ version: '0.29.2' }));

    // 1. Lock contention (ELOCKED)
    const release = await lockfile.lock(activeFile, { realpath: false });
    try {
      const warnings: string[] = [];
      const busy = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 1,
        minAgeMs: 0,
        pinned: null,
        onWarning: (message) => warnings.push(message),
      });
      expect(busy.incomplete).toBe(true);
      expect(busy.incompleteReason).toBe('managed_updates_busy');
      expect(busy.removed).toBe(0);
      // The injected sink is the only operator-visible signal in daemon
      // context; a silent lock contention would hide the reason.
      expect(warnings.join('\n')).toContain('managed_updates_busy');
    } finally {
      await release();
    }

    // 2. Unreadable active.json
    fs.writeFileSync(activeFile, '{broken');
    const badActive = await pruneManagedNpmUpdateVersions({
      updateRoot: root,
      keepVersions: 1,
      minAgeMs: 0,
      pinned: null,
    });
    expect(badActive.incomplete).toBe(true);
    expect(badActive.incompleteReason).toBe('managed_updates_unreadable');

    // 3. Unreadable lease file
    fs.writeFileSync(activeFile, JSON.stringify({ version: '0.29.2' }));
    fs.writeFileSync(path.join(leasesDir, '12345.json'), '{broken');
    const badLease = await pruneManagedNpmUpdateVersions({
      updateRoot: root,
      keepVersions: 1,
      minAgeMs: 0,
      pinned: null,
    });
    expect(badLease.incomplete).toBe(true);
    expect(badLease.incompleteReason).toBe('managed_updates_unreadable');
  });

  it('marks the pass incomplete when the prune lock is compromised after the version loop', async () => {
    const root = mkTempRoot();
    const launcherRoot = path.join(root, LAUNCHER_ID);
    const versionsDir = path.join(launcherRoot, 'versions');
    fs.mkdirSync(versionsDir, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * DAY_MS);
    writeVersion(versionsDir, '0.29.2', oldDate);
    writeVersion(versionsDir, '0.29.1', oldDate);
    fs.writeFileSync(
      path.join(launcherRoot, 'active.json'),
      JSON.stringify({ version: '0.29.2' }),
    );

    const originalLock = lockfile.lock.bind(lockfile);
    const lockSpy = vi
      .spyOn(lockfile, 'lock')
      .mockImplementationOnce(
        async (...args: Parameters<typeof lockfile.lock>) => {
          const release = await originalLock(...args);
          // A lock can also be lost while it is being released, after the last
          // per-version check. The pass must still not report a clean complete.
          return async () => {
            args[1]?.onCompromised?.(
              Object.assign(new Error('lock lost'), { code: 'ECOMPROMISED' }),
            );
            await release();
          };
        },
      );
    try {
      const res = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 1,
        minAgeMs: 0,
        pinned: null,
      });
      expect(res.removed).toBe(1);
      expect(res.incomplete).toBe(true);
      expect(res.incompleteReason).toBe('managed_updates_busy');
    } finally {
      lockSpy.mockRestore();
    }
  });

  it('marks the pass incomplete when a version prune lock is compromised during release', async () => {
    const root = mkTempRoot();
    const launcherRoot = path.join(root, LAUNCHER_ID);
    const versionsDir = path.join(launcherRoot, 'versions');
    fs.mkdirSync(versionsDir, { recursive: true });
    const oldDate = new Date(Date.now() - 10 * DAY_MS);
    writeVersion(versionsDir, '0.29.2', oldDate);
    writeVersion(versionsDir, '0.29.1', oldDate);
    fs.writeFileSync(
      path.join(launcherRoot, 'active.json'),
      JSON.stringify({ version: '0.29.2' }),
    );

    const originalLock = lockfile.lock.bind(lockfile);
    let lockCalls = 0;
    const lockSpy = vi
      .spyOn(lockfile, 'lock')
      .mockImplementation(async (...args: Parameters<typeof lockfile.lock>) => {
        const release = await originalLock(...args);
        lockCalls += 1;
        if (lockCalls === 2) {
          return async () => {
            args[1]?.onCompromised?.(
              Object.assign(new Error('lock lost'), { code: 'ECOMPROMISED' }),
            );
            await release();
          };
        }
        return release;
      });
    try {
      const res = await pruneManagedNpmUpdateVersions({
        updateRoot: root,
        keepVersions: 1,
        minAgeMs: 0,
        pinned: null,
      });
      expect(res.removed).toBe(1);
      expect(res.incomplete).toBe(true);
      expect(res.incompleteReason).toBe('managed_updates_busy');
    } finally {
      lockSpy.mockRestore();
    }
  });
});
