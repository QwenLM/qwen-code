/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import * as settings from '@qwen-code/settings/config/settings.js';
import * as backup from './run-qwen-serve-backup.js';
import { runQwenServe } from './run-qwen-serve.js';
import { makeRuntimeBridge } from './runtime-bridge-test-fixture.js';

it('passes both workspace log directories and Managed storage to backup initialization', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'qws-backup-'));
  const workspace = [join(root, 'one'), join(root, 'two')];
  const managedRoot = join(root, 'managed');
  let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;
  try {
    vi.stubEnv('QWEN_HOME', join(root, 'home'));
    vi.stubEnv('QWEN_RUNTIME_DIR', join(root, 'runtime'));
    for (const cwd of workspace) await mkdir(cwd);
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() =>
      makeRuntimeBridge(),
    );
    const load = settings.loadSettings;
    vi.spyOn(settings, 'loadSettings').mockImplementation((cwd, options) => {
      const loaded = load(cwd, options);
      if (cwd && workspace.includes(cwd))
        loaded.merged.model = {
          ...loaded.merged.model,
          openAILoggingDir: join(cwd, 'logs'),
        };
      return loaded;
    });
    const initialize = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(backup, 'createServeBackups').mockReturnValue({
      initialize,
      close: vi.fn(),
    });
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        requireAuth: true,
        token: 'fixture-token',
        workspace,
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        daemonLogBaseDir: join(root, 'debug'),
        backupConfigFile: join(root, 'config'),
        managedLocalWeb: {
          dataDirectory: managedRoot,
          javaUrl: 'http://127.0.0.1:1',
          signingKey: 'fixture',
          tenantId: 'test',
          actorId: 'test',
          productScope: 'test',
          agentId: 'test',
        },
      },
    );
    await handle.runtimeReady;
    expect(initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        managedRoot,
        workspaceInputs: workspace.map((cwd) =>
          expect.objectContaining({ cwd, openaiLoggingDir: join(cwd, 'logs') }),
        ),
      }),
    );
  } finally {
    await handle?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
