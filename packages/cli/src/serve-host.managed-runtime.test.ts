/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  stage: vi.fn(),
  activate: vi.fn(),
  cleanup: vi.fn(),
  readManifest: vi.fn(),
}));

vi.mock('./utils/managed-npm-update.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./utils/managed-npm-update.js')>();
  return {
    ...actual,
    stageManagedNpmUpdate: mocks.stage,
    activateManagedNpmUpdate: mocks.activate,
    cleanupManagedNpmUpdate: mocks.cleanup,
    readInstalledManifest: mocks.readManifest,
  };
});

import { cliServeHost } from './serve-host.js';

describe('cliServeHost managed npm staging', () => {
  const staged = {
    stagingDir: '/tmp/npm-staging',
    versionDir: '/tmp/npm-version',
    launcherRoot: '/updates/npm/launcher',
    baseVersion: '1.0.0',
    bootstrapCtimeMs: 1,
    installArgs: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.stage.mockResolvedValue(staged);
    mocks.activate.mockResolvedValue(undefined);
    mocks.cleanup.mockResolvedValue(undefined);
    mocks.readManifest.mockResolvedValue({
      name: '@qwen-code/qwen-code',
      version: '2.0.0',
      managedRuntimeAdoption: 1,
      managedRuntimeVersion: '1.9.0',
      managedRuntimeServerSha256: 'b'.repeat(64),
    });
  });

  it('returns the pinned runtime target and npm handoff', async () => {
    const result = await cliServeHost.selfUpdate!.stageManagedNpmUpdate(
      '2.0.0',
      '/launcher/cli-entry.js',
      'explicit',
    );
    expect(result).toMatchObject({
      managedRuntimeTarget: {
        runtimeVersion: '1.9.0',
        serverSha256: 'b'.repeat(64),
      },
    });
    expect(JSON.parse(result.npmPin!)).toEqual({
      bootstrap: '/launcher/cli-entry.js',
      updateRoot: '/updates/npm',
      version: '2.0.0',
    });
    expect(mocks.cleanup).not.toHaveBeenCalled();
  });

  it('discards a staged npm target that cannot adopt an explicit runtime', async () => {
    mocks.readManifest.mockResolvedValue({
      name: '@qwen-code/qwen-code',
      version: '2.0.0',
    });
    await expect(
      cliServeHost.selfUpdate!.stageManagedNpmUpdate(
        '2.0.0',
        '/launcher/cli-entry.js',
        'explicit',
      ),
    ).rejects.toThrow('does not support Managed runtime adoption');
    expect(mocks.cleanup).toHaveBeenCalledWith(staged);
  });

  it('discards a staged npm target with malformed runtime metadata', async () => {
    mocks.readManifest.mockResolvedValue({
      name: '@qwen-code/qwen-code',
      version: '2.0.0',
      managedRuntimeVersion: 'invalid',
    });
    await expect(
      cliServeHost.selfUpdate!.stageManagedNpmUpdate(
        '2.0.0',
        '/launcher/cli-entry.js',
        'installed',
      ),
    ).rejects.toThrow('invalid managed runtime version');
    expect(mocks.cleanup).toHaveBeenCalledWith(staged);
  });
});
