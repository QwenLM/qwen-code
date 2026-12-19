/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  settleOrphanedShellStatusFiles,
  watchOrphanedShellStatusFiles,
} from '../services/backgroundShellRegistry.js';
import { SshExecutionEnvironment } from '../services/ssh-execution-environment.js';
import { makeFakeConfig } from '../test-utils/config.js';
import type { Config, ConfigParameters } from './config.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const mocked = {
    ...actual,
    existsSync: vi.fn(() => true),
    readdirSync: vi.fn(() => []),
    statSync: vi.fn(() => ({ isDirectory: () => true })),
    realpathSync: vi.fn((path) => path),
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
    copyFileSync: vi.fn(),
    unlinkSync: vi.fn(),
    readFileSync: vi.fn(),
  };
  return {
    ...mocked,
    default: mocked, // Required for ESM default imports (import fs from 'node:fs')
  };
});

vi.mock('../services/backgroundShellRegistry.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../services/backgroundShellRegistry.js')
  >()),
  settleOrphanedShellStatusFiles: vi.fn(() => ({ settled: 0, unsettled: [] })),
  watchOrphanedShellStatusFiles: vi.fn(() => vi.fn()),
}));

function makeConfig(overrides: Partial<ConfigParameters>) {
  return makeFakeConfig({
    cwd: '/tmp',
    targetDir: '/path/to/target',
    chatRecording: false,
    usageStatisticsEnabled: false,
    overrideExtensions: [],
    ...overrides,
  });
}

async function initConfig(overrides: Partial<ConfigParameters>) {
  const config = makeConfig(overrides);
  onTestFinished(() => config.shutdown());
  await config.initialize();
  return config;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('orphaned background shell status files', () => {
  const shellDir = (config: Config, sessionId: string) =>
    path.join(
      config.storage.getProjectTempDir(),
      'background-shells',
      sessionId,
    );

  it('settles the session it initializes', async () => {
    const config = await initConfig({ sessionId: 'resumed-session' });
    expect(settleOrphanedShellStatusFiles).toHaveBeenCalledWith(
      shellDir(config, 'resumed-session'),
    );
  });

  it('settles a session it switches to, but not the one it is in', () => {
    const config = makeConfig({ sessionId: 'current-session' });
    config.startNewSession('current-session');
    expect(settleOrphanedShellStatusFiles).not.toHaveBeenCalled();
    config.startNewSession('other-session');
    expect(settleOrphanedShellStatusFiles).toHaveBeenCalledWith(
      shellDir(config, 'other-session'),
    );
  });

  it('watches unsettled orphans until it switches away or shuts down', async () => {
    const orphan = { statusPath: '/tmp/shell-bg_1.status', pid: 4242 };
    const stopFirst = vi.fn();
    const stopSecond = vi.fn();
    vi.mocked(watchOrphanedShellStatusFiles)
      .mockReturnValueOnce(stopFirst)
      .mockReturnValueOnce(stopSecond);
    const config = makeConfig({ sessionId: 'current-session' });
    vi.mocked(settleOrphanedShellStatusFiles)
      .mockReturnValueOnce({ settled: 0, unsettled: [orphan] })
      .mockReturnValueOnce({ settled: 0, unsettled: [orphan] });

    config.startNewSession('resumed-session');
    expect(watchOrphanedShellStatusFiles).toHaveBeenCalledWith([orphan]);
    config.startNewSession('resumed-session');
    expect(stopFirst).not.toHaveBeenCalled();
    config.startNewSession('another-session');
    expect(stopFirst).toHaveBeenCalledOnce();

    await config.shutdown();
    expect(stopSecond).toHaveBeenCalledOnce();
  });

  it('stops the orphan watcher when session initialization fails after recovery', async () => {
    const orphan = { statusPath: '/tmp/shell-bg_1.status', pid: 4242 };
    const stop = vi.fn();
    const config = makeConfig({ sessionId: 'resumed-session' });
    vi.mocked(settleOrphanedShellStatusFiles).mockReturnValueOnce({
      settled: 0,
      unsettled: [orphan],
    });
    vi.mocked(watchOrphanedShellStatusFiles).mockReturnValueOnce(stop);
    vi.spyOn(
      config as unknown as { initializeInternal(): Promise<void> },
      'initializeInternal',
    ).mockRejectedValueOnce(new Error('initialization failed'));

    await expect(config.initialize()).rejects.toThrow('initialization failed');
    expect(stop).toHaveBeenCalledOnce();
  });

  it('does not settle for a Config with an execution environment', () => {
    const config = makeConfig({
      sessionId: 'current-session',
      executionEnvironment: new SshExecutionEnvironment(
        { host: 'host', directory: '/srv/project' },
        '/local/anchor',
      ),
    });
    config.startNewSession('other-session');
    expect(settleOrphanedShellStatusFiles).not.toHaveBeenCalled();
  });

  it('still initializes when settling throws', async () => {
    vi.mocked(settleOrphanedShellStatusFiles).mockImplementationOnce(() => {
      throw Object.assign(new Error('permission denied'), {
        code: 'EACCES',
      });
    });
    const config = await initConfig({ sessionId: 'resumed-session' });
    expect(config.getSessionId()).toBe('resumed-session');
  });
});
