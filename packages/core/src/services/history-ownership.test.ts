/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getProjectHash, sanitizeCwd } from '../utils/paths.js';

const { isZombieMock } = vi.hoisted(() => ({
  isZombieMock: vi.fn<(_pid: number) => boolean>(() => false),
}));

vi.mock('../utils/process-liveness.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/process-liveness.js')>();
  return {
    ...actual,
    isZombie: isZombieMock,
  };
});

import {
  holdHistoryOwner,
  withHistoryMaintenance,
} from './history-ownership.js';

describe('history-ownership', () => {
  let root: string;
  let cwd: string;
  let key: string;
  let pendingReleases: Array<() => void>;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'history-ownership-')),
    );
    cwd = path.join(root, 'repo-one');
    key = '.history-' + getProjectHash(sanitizeCwd(path.resolve(cwd))) + '.';
    pendingReleases = [];
    isZombieMock.mockReset();
    isZombieMock.mockReturnValue(false);
  });

  afterEach(() => {
    while (pendingReleases.length > 0) {
      pendingReleases.pop()?.();
    }
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function acquire(targetRoot: string, targetCwd: string) {
    const release = holdHistoryOwner(targetRoot, targetCwd);
    if (release) pendingReleases.push(release);
    return release;
  }

  function listMarkers(): string[] {
    return fs.readdirSync(root).filter((name) => name.startsWith(key));
  }

  it('cleans up confirmed-exited owner markers when maintenance runs', async () => {
    const release = acquire(root, cwd);
    expect(release).toBeDefined();
    const [marker] = listMarkers();
    expect(marker).toBeDefined();

    const originalKill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === process.pid && signal === 0) {
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      }
      return originalKill(pid, signal);
    });

    await expect(
      withHistoryMaintenance(root, cwd, async () => 'ok'),
    ).resolves.toBe('ok');
    expect(listMarkers()).toEqual([]);
  });

  it('treats zombie processes as exited and cleans up their marker, while live EPERM claims still block', async () => {
    const release = acquire(root, cwd);
    expect(release).toBeDefined();
    const [marker] = listMarkers();
    expect(marker).toBeDefined();

    const originalKill = process.kill.bind(process);
    let killBehavior: 'alive' | 'eperm' = 'eperm';
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === process.pid && signal === 0) {
        if (killBehavior === 'eperm') {
          throw Object.assign(new Error('denied'), { code: 'EPERM' });
        }
        return true;
      }
      return originalKill(pid, signal);
    });

    // Non-zombie EPERM is still live: must block and keep the marker.
    isZombieMock.mockReturnValue(false);
    await expect(
      withHistoryMaintenance(root, cwd, async () => 'nope'),
    ).rejects.toThrow('Workspace history is busy');
    expect(listMarkers()).toEqual([marker]);

    // Zombie EPERM has exited: must allow maintenance and remove the stale marker.
    isZombieMock.mockReturnValue(true);
    await expect(
      withHistoryMaintenance(root, cwd, async () => 'zombie-eperm'),
    ).resolves.toBe('zombie-eperm');
    expect(listMarkers()).toEqual([]);

    // Same for kill(pid, 0) succeeding on a zombie process.
    const releaseSecond = acquire(root, cwd);
    expect(releaseSecond).toBeDefined();
    killBehavior = 'alive';
    isZombieMock.mockReturnValue(true);
    await expect(
      withHistoryMaintenance(root, cwd, async () => 'zombie-alive'),
    ).resolves.toBe('zombie-alive');
    expect(listMarkers()).toEqual([]);
  });

  it('keeps unverifiable and foreign-domain markers intact and blocks maintenance', async () => {
    const foreign = path.join(
      root,
      `${key}owner-${'0'.repeat(64)}-${process.pid}-abcdef`,
    );
    fs.mkdirSync(foreign);

    await expect(
      withHistoryMaintenance(root, cwd, async () => 'nope'),
    ).rejects.toThrow('Workspace history is busy');
    expect(fs.existsSync(foreign)).toBe(true);
  });

  it('prunes confirmed-exited local claims across workspaces on acquire while preserving live, own-PID, foreign, symlink, and non-empty entries', () => {
    const baselineExitListeners = process.listenerCount('exit');
    const probe = holdHistoryOwner(root, cwd);
    expect(probe).toBeDefined();
    expect(process.listenerCount('exit')).toBe(baselineExitListeners + 1);
    const secondProbe = holdHistoryOwner(root, cwd);
    expect(secondProbe).toBeDefined();
    expect(process.listenerCount('exit')).toBe(baselineExitListeners + 1);
    const [probeName] = listMarkers();
    expect(probeName).toBeDefined();
    const domain = /^owner-([a-f0-9]{64})-/.exec(
      probeName!.slice(key.length),
    )?.[1];
    expect(domain).toMatch(/^[a-f0-9]{64}$/);
    probe?.();
    probe?.();
    expect(process.listenerCount('exit')).toBe(baselineExitListeners + 1);
    secondProbe?.();
    expect(process.listenerCount('exit')).toBe(baselineExitListeners);

    const otherCwd = path.join(root, 'repo-two');
    const otherKey =
      '.history-' + getProjectHash(sanitizeCwd(path.resolve(otherCwd))) + '.';

    const deadPid = 900001;
    const zombiePid = 900002;
    const livePid = 900003;
    const epermPid = 900004;

    const staleOwnerSame = `${key}owner-${domain}-${deadPid}-aaa111`;
    const staleOwnerOther = `${otherKey}owner-${domain}-${deadPid}-bbb222`;
    const staleOffline = `${otherKey}offline-${domain}-${deadPid}-ccc333`;
    const staleMaintenance = `${key}maintenance-${domain}-${deadPid}-ddd444`;
    const staleZombie = `${otherKey}owner-${domain}-${zombiePid}-eee555`;

    const liveMarker = `${otherKey}owner-${domain}-${livePid}-fff666`;
    const epermMarker = `${otherKey}owner-${domain}-${epermPid}-ggg777`;
    const ownPidMarker = `${otherKey}owner-${domain}-${process.pid}-hhh888`;
    const foreignMarker = `${otherKey}owner-${'0'.repeat(64)}-${deadPid}-iii999`;
    const nonEmptyMarker = `${otherKey}owner-${domain}-${deadPid}-jjj000`;
    const symlinkTarget = path.join(root, 'real-dir');
    const symlinkMarker = `${otherKey}owner-${domain}-${deadPid}-kkk111`;
    const unrelatedDir = path.join(root, 'projects');

    for (const name of [
      staleOwnerSame,
      staleOwnerOther,
      staleOffline,
      staleMaintenance,
      staleZombie,
      liveMarker,
      epermMarker,
      ownPidMarker,
      foreignMarker,
      nonEmptyMarker,
    ]) {
      fs.mkdirSync(path.join(root, name));
    }
    fs.writeFileSync(path.join(root, nonEmptyMarker, 'keep.txt'), 'data');
    fs.mkdirSync(symlinkTarget);
    fs.symlinkSync(symlinkTarget, path.join(root, symlinkMarker), 'junction');
    fs.mkdirSync(unrelatedDir);

    const originalKill = process.kill.bind(process);
    const killSpy = vi
      .spyOn(process, 'kill')
      .mockImplementation((pid, signal) => {
        if (signal === 0) {
          if (pid === deadPid) {
            throw Object.assign(new Error('gone'), { code: 'ESRCH' });
          }
          if (pid === zombiePid || pid === livePid) {
            return true;
          }
          if (pid === epermPid) {
            throw Object.assign(new Error('denied'), { code: 'EPERM' });
          }
        }
        return originalKill(pid, signal);
      });
    isZombieMock.mockImplementation(
      (pid) => pid === zombiePid || pid === process.pid,
    );

    const release = holdHistoryOwner(root, cwd);
    expect(release).toBeDefined();
    expect(process.listenerCount('exit')).toBe(baselineExitListeners + 1);
    try {
      for (const removed of [
        staleOwnerSame,
        staleOwnerOther,
        staleOffline,
        staleMaintenance,
        staleZombie,
      ]) {
        expect(fs.existsSync(path.join(root, removed))).toBe(false);
      }

      for (const kept of [
        liveMarker,
        epermMarker,
        ownPidMarker,
        foreignMarker,
        nonEmptyMarker,
        symlinkMarker,
      ]) {
        expect(fs.existsSync(path.join(root, kept))).toBe(true);
      }
      expect(
        fs.readFileSync(path.join(root, nonEmptyMarker, 'keep.txt'), 'utf8'),
      ).toBe('data');
      expect(fs.existsSync(symlinkTarget)).toBe(true);
      expect(fs.existsSync(unrelatedDir)).toBe(true);
      expect(listMarkers()).toHaveLength(1);

      const deadPidChecks = killSpy.mock.calls.filter(
        ([pid, signal]) => pid === deadPid && signal === 0,
      );
      expect(deadPidChecks).toHaveLength(1);
    } finally {
      release?.();
    }

    expect(listMarkers()).toEqual([]);
    expect(process.listenerCount('exit')).toBe(baselineExitListeners);
  });

  it('cleans up unreleased claims on normal exit and prunes abruptly killed claims on next acquire', () => {
    const normalExit = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { holdHistoryOwner } from '@qwen-code/qwen-code-core/services/history-ownership.js';
         const [r, c] = process.argv.slice(1);
         process.exit(holdHistoryOwner(r, c) ? 0 : 1);`,
        root,
        cwd,
      ],
      { encoding: 'utf8', timeout: 10000 },
    );
    expect(normalExit.status).toBe(0);
    expect(listMarkers()).toEqual([]);

    const killed = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { holdHistoryOwner } from '@qwen-code/qwen-code-core/services/history-ownership.js';
         const [r, c] = process.argv.slice(1);
         if (!holdHistoryOwner(r, c)) process.exit(2);
         process.kill(process.pid, 'SIGKILL');`,
        root,
        cwd,
      ],
      { encoding: 'utf8', timeout: 10000 },
    );
    if (process.platform === 'win32') {
      expect(killed.status).toBe(1);
      expect(killed.signal).toBeNull();
    } else {
      expect(killed.signal).toBe('SIGKILL');
    }
    expect(listMarkers()).toHaveLength(1);

    const otherCwd = path.join(root, 'repo-other');
    const release = holdHistoryOwner(root, otherCwd);
    expect(release).toBeDefined();
    try {
      expect(listMarkers()).toEqual([]);
    } finally {
      release?.();
    }
    expect(
      fs.readdirSync(root).filter((name) => name.startsWith('.history-')),
    ).toEqual([]);
  });
});
