/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResourceService } from '@qwen-code/resource';
import { runLogger } from '@qwen-code/core';
import { createCliSettingsService } from './createCliSettingsService.js';
import { createLoadedSettings, type Settings } from './settings.js';
import { loadCliConfig, type CliArgs } from './config.js';
import { createTestPermissionManager } from '../test-utils/permissionManager.js';

const { loadSessionPluginRuntimeMock } = vi.hoisted(() => ({
  loadSessionPluginRuntimeMock: vi.fn(),
}));

vi.mock('@qwen-code/core/plugin-management', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core/plugin-management')>();
  return {
    ...actual,
    loadSessionPluginRuntime: loadSessionPluginRuntimeMock,
  };
});

describe('loadCliConfig plugins_load slow diagnostics', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'qoder-plugins-diag-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('emits still_pending with io_queue_snapshot when plugins_load exceeds 5s', async () => {
    let resolvePlugins!: (value: {
      plugins: [];
      errors: [];
      reload: () => Promise<{ plugins: []; errors: [] }>;
    }) => void;
    loadSessionPluginRuntimeMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePlugins = resolve;
        }),
    );

    const logSpy = vi.spyOn(runLogger, 'log').mockImplementation(() => {});
    const empty = {} as Settings;
    const loadedSettings = createLoadedSettings(
      { path: '', settings: empty, originalSettings: empty },
      { path: '', settings: empty, originalSettings: empty },
      { path: '', settings: empty, originalSettings: empty },
      true,
      [],
      { path: '', settings: empty, originalSettings: empty, readOnly: true },
    );
    const settingsService = createCliSettingsService({
      environmentPolicy: 'session',
    });
    const resourceService = new ResourceService();
    await resourceService.initializeUserResources({ homeDir: tempDir });
    vi.useFakeTimers();

    try {
      const pendingConfig = loadCliConfig(
        loadedSettings,
        'session-plugins-slow',
        {} as CliArgs,
        {
          cwd: tempDir,
          settingsService,
          resourceService,
          permissionManager: createTestPermissionManager(),
        },
      );

      await vi.advanceTimersByTimeAsync(5_000);

      const pendingCall = logSpy.mock.calls.find(
        ([tag]) => tag === '[startup-trace] step=plugins_load state=still_pending',
      );
      expect(pendingCall).toBeDefined();
      expect(pendingCall?.[1]).toMatchObject({
        duration_ms: expect.any(Number),
        io_queue_snapshot: expect.objectContaining({
          active_resources_supported: true,
          active_resources: expect.any(Object),
          resource_watchers: expect.objectContaining({
            active_watchers: expect.any(Number),
          }),
        }),
      });

      resolvePlugins({
        plugins: [],
        errors: [],
        reload: async () => ({ plugins: [], errors: [] }),
      });
      const config = await pendingConfig;
      expect(config.getSessionId()).toBe('session-plugins-slow');

      const finishedCall = logSpy.mock.calls.find(
        ([tag]) => tag === '[startup-trace] step=plugins_load state=finished',
      );
      expect(finishedCall?.[1]).toMatchObject({ status: 'resolved' });
    } finally {
      vi.useRealTimers();
      await resourceService.dispose();
      await settingsService.dispose();
    }
  });
});
