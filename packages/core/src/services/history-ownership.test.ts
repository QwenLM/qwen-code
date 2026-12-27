/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'history-ownership-')),
    );
    cwd = path.join(root, 'repo-one');
    key = '.history-' + getProjectHash(sanitizeCwd(path.resolve(cwd))) + '.';
    isZombieMock.mockReset();
    isZombieMock.mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function listMarkers(): string[] {
    return fs.readdirSync(root).filter((name) => name.startsWith(key));
  }

  it('cleans up confirmed-exited owner markers when maintenance runs', async () => {
    const release = holdHistoryOwner(root, cwd);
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
    const release = holdHistoryOwner(root, cwd);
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
    const releaseSecond = holdHistoryOwner(root, cwd);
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
});
