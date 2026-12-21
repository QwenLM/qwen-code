/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as housekeepingCleanup from '@qwen-code/serve/support/utils/housekeeping/cleanup.js';
import { runDaemonHousekeepingPass } from './daemon-housekeeping.js';
import * as runtimeHygiene from './daemon-runtime-hygiene.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MARKER_PREFIX = '.daemon-runtime-hygiene-';

function makeSettings(): LoadedSettings {
  return {
    isTrusted: true,
    merged: { general: {}, model: {} },
    system: { settings: { model: {} } },
    user: { settings: { model: {} } },
    systemDefaults: { settings: { model: {} } },
    workspace: { settings: { general: {}, model: {} } },
  } as unknown as LoadedSettings;
}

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

function exitedPid(): number {
  const result = spawnSync(process.execPath, ['-e', '']);
  if (typeof result.pid !== 'number') {
    throw new Error('Unable to obtain an exited child pid');
  }
  return result.pid;
}

describe('daemon housekeeping runtime hygiene', () => {
  let tempRoot: string;
  let fakeQwenDir: string;
  let workspace: string;
  let deadPid: number;

  beforeEach(() => {
    tempRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-hk-runtime-hygiene-')),
    );
    fakeQwenDir = path.join(tempRoot, 'qwen-global');
    workspace = path.join(tempRoot, 'ws-a');
    fs.mkdirSync(fakeQwenDir, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(fakeQwenDir);
    deadPid = exitedPid();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  function runPass(signal: AbortSignal = new AbortController().signal) {
    return runDaemonHousekeepingPass(
      {
        getWorkspaces: () => [
          {
            workspaceCwd: workspace,
            trusted: true,
            sessionRuntimeBaseDir: fakeQwenDir,
          },
        ],
        loadSettings: () => makeSettings(),
      },
      signal,
    );
  }

  it('sweeps discovery files, update leases and run logs without breaking existing sweeps', async () => {
    const staleHistory = path.join(
      fakeQwenDir,
      'file-history',
      '22222222-2222-4222-8222-222222222222',
    );
    makeDirWithAge(staleHistory, 45 * DAY_MS);

    const daemonDir = path.join(fakeQwenDir, 'daemon');
    const staleDiscovery = path.join(daemonDir, 'daemon-4170.json');
    const ownDiscovery = path.join(daemonDir, 'daemon-4171.json');
    writeFileWithAge(
      staleDiscovery,
      2 * HOUR_MS,
      JSON.stringify({ v: 1, pid: deadPid }),
    );
    writeFileWithAge(
      ownDiscovery,
      2 * HOUR_MS,
      JSON.stringify({ v: 1, pid: process.pid }),
    );

    const launcher = path.join(
      fakeQwenDir,
      'updates',
      'npm',
      '0123456789abcdef',
    );
    const leasesDir = path.join(launcher, 'leases');
    const staleLease = path.join(leasesDir, `${deadPid}.json`);
    const ownLease = path.join(leasesDir, `${process.pid}.json`);
    const activeFile = path.join(launcher, 'active.json');
    const versionFile = path.join(launcher, 'versions', '0.30.3', 'cli.js');
    writeFileWithAge(
      staleLease,
      2 * HOUR_MS,
      JSON.stringify({ version: '0.30.3', pid: deadPid }),
    );
    writeFileWithAge(
      ownLease,
      2 * HOUR_MS,
      JSON.stringify({ version: '0.30.3', pid: process.pid }),
    );
    writeFileWithAge(activeFile, 2 * HOUR_MS, '{"version":"0.30.3"}');
    writeFileWithAge(versionFile, 2 * HOUR_MS, 'cli');

    const logsDir = path.join(fakeQwenDir, 'logs');
    const runsDir = path.join(logsDir, 'runs');
    const oldRun = path.join(runsDir, 'old-run');
    const protectedRun = path.join(runsDir, 'latest-run');
    const recentRun = path.join(runsDir, 'recent-run');
    makeDirWithAge(oldRun, 45 * DAY_MS);
    makeDirWithAge(protectedRun, 45 * DAY_MS);
    makeDirWithAge(recentRun, HOUR_MS);
    fs.symlinkSync(
      path.join('runs', 'latest-run'),
      path.join(logsDir, 'latest'),
    );

    await runPass();

    expect(fs.existsSync(staleHistory)).toBe(false);
    expect(fs.existsSync(staleDiscovery)).toBe(false);
    expect(fs.existsSync(ownDiscovery)).toBe(true);
    expect(fs.existsSync(staleLease)).toBe(false);
    expect(fs.existsSync(ownLease)).toBe(true);
    expect(fs.existsSync(activeFile)).toBe(true);
    expect(fs.existsSync(versionFile)).toBe(true);
    expect(fs.existsSync(oldRun)).toBe(false);
    expect(fs.existsSync(protectedRun)).toBe(true);
    expect(fs.existsSync(recentRun)).toBe(true);

    for (const suffix of ['discovery', 'leases', 'run-logs']) {
      expect(
        fs.existsSync(path.join(fakeQwenDir, `${MARKER_PREFIX}${suffix}`)),
      ).toBe(true);
    }

    const secondStaleDiscovery = path.join(daemonDir, 'daemon-4172.json');
    writeFileWithAge(
      secondStaleDiscovery,
      2 * HOUR_MS,
      JSON.stringify({ v: 1, pid: deadPid }),
    );
    await runPass();
    expect(fs.existsSync(secondStaleDiscovery)).toBe(true);

    for (const name of fs.readdirSync(fakeQwenDir)) {
      if (!name.startsWith(MARKER_PREFIX) || name.endsWith('.lock')) continue;
      const markerPath = path.join(fakeQwenDir, name);
      const old = new Date(Date.now() - 25 * HOUR_MS);
      fs.utimesSync(markerPath, old, old);
    }
    await runPass();
    expect(fs.existsSync(secondStaleDiscovery)).toBe(false);
  });

  it('passes the managed qwen root so symlinked updates roots are not swept', async () => {
    const outsideUpdates = path.join(tempRoot, 'outside-updates');
    const staleLease = path.join(
      outsideUpdates,
      'npm',
      '0123456789abcdef',
      'leases',
      `${deadPid}.json`,
    );
    writeFileWithAge(
      staleLease,
      2 * HOUR_MS,
      JSON.stringify({ version: '0.30.3', pid: deadPid }),
    );
    fs.symlinkSync(outsideUpdates, path.join(fakeQwenDir, 'updates'));

    await runPass();

    expect(fs.existsSync(staleLease)).toBe(true);
    expect(
      fs.existsSync(path.join(fakeQwenDir, `${MARKER_PREFIX}leases`)),
    ).toBe(true);
  });

  it('keeps other sweeps independent when a runtime hygiene sweep throws', async () => {
    const staleHistory = path.join(
      fakeQwenDir,
      'file-history',
      '33333333-3333-4333-8333-333333333333',
    );
    makeDirWithAge(staleHistory, 45 * DAY_MS);
    const staleDiscovery = path.join(fakeQwenDir, 'daemon', 'daemon-4180.json');
    writeFileWithAge(
      staleDiscovery,
      2 * HOUR_MS,
      JSON.stringify({ v: 1, pid: deadPid }),
    );
    const oldRun = path.join(fakeQwenDir, 'logs', 'runs', 'old-run');
    makeDirWithAge(oldRun, 45 * DAY_MS);
    vi.spyOn(runtimeHygiene, 'cleanupStaleUpdateLeases').mockRejectedValue(
      new Error('lease sweep failed'),
    );

    await runPass();

    expect(fs.existsSync(staleHistory)).toBe(false);
    expect(fs.existsSync(staleDiscovery)).toBe(false);
    expect(fs.existsSync(oldRun)).toBe(false);
    expect(
      fs.existsSync(path.join(fakeQwenDir, `${MARKER_PREFIX}discovery`)),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(fakeQwenDir, `${MARKER_PREFIX}leases`)),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(fakeQwenDir, `${MARKER_PREFIX}run-logs`)),
    ).toBe(true);
  });

  it('does not run runtime hygiene sweeps after an earlier sweep aborts', async () => {
    const staleDiscovery = path.join(fakeQwenDir, 'daemon', 'daemon-4190.json');
    writeFileWithAge(
      staleDiscovery,
      2 * HOUR_MS,
      JSON.stringify({ v: 1, pid: deadPid }),
    );
    const oldHistory = path.join(
      fakeQwenDir,
      'file-history',
      '44444444-4444-4444-8444-444444444444',
    );
    makeDirWithAge(oldHistory, 45 * DAY_MS);
    const controller = new AbortController();
    const original = housekeepingCleanup.cleanupOldFileHistoryBackups;
    const spy = vi
      .spyOn(housekeepingCleanup, 'cleanupOldFileHistoryBackups')
      .mockImplementation(async (options) => {
        controller.abort();
        return original(options);
      });

    await runPass(controller.signal);
    spy.mockRestore();

    expect(fs.existsSync(staleDiscovery)).toBe(true);
    expect(fs.existsSync(oldHistory)).toBe(true);
    for (const suffix of ['discovery', 'leases', 'run-logs']) {
      expect(
        fs.existsSync(path.join(fakeQwenDir, `${MARKER_PREFIX}${suffix}`)),
      ).toBe(false);
    }
  });
});
