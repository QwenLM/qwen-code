/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import type {
  DaemonWorkspaceService,
  WorkspaceSettingsWrite,
} from './workspace-service/types.js';
import { createWorkspaceRegistry } from './workspace-registry.js';
import {
  request,
  createServeApp,
  fakeBridge,
  baseOpts,
  WS_BOUND,
  makeWorkspaceRuntimeForTest,
} from './__tests__/server-test-fixture.js';

describe('createServeApp primary aux-model settings wiring', () => {
  it('routes subscription companion writes through deps.persistSettings on POST /workspace/settings', async () => {
    const settingsPath = path.join(process.env['QWEN_HOME']!, 'settings.json');
    await fsp.mkdir(path.dirname(settingsPath), { recursive: true });
    await fsp.writeFile(
      settingsPath,
      JSON.stringify({
        modelProviders: {
          [AuthType.QWEN_SUBSCRIPTION]: [
            {
              id: 'qwen-sub-fast',
              name: 'Sub Fast',
              subscriptionChatModel: true,
              subscriptionScenes: ['fast'],
            },
          ],
        },
      }),
    );
    try {
      const persistSetting = vi.fn(async () => {});
      const persistSettings = vi.fn(
        async (
          _workspace: string,
          _writes:
            | WorkspaceSettingsWrite[]
            | ((
                fresh: ReturnType<typeof loadSettings>,
              ) => WorkspaceSettingsWrite[]),
          _assertGenerationOpen?: () => void,
        ) => {},
      );
      const bridge = fakeBridge();
      const primaryReload = vi.fn().mockResolvedValue({ status: 'applied' });
      const workspaceRegistry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-aux',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
          workspaceService: {
            reloadModelProviders: primaryReload,
          } as unknown as DaemonWorkspaceService,
        }),
      ]);
      const app = createServeApp(
        { ...baseOpts, token: 'tkn', workspace: WS_BOUND },
        undefined,
        {
          bridge,
          workspaceRegistry,
          persistSetting,
          persistSettings,
        },
      );
      const response = await request(app)
        .post('/workspace/settings')
        .set('Authorization', 'Bearer tkn')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          scope: 'user',
          key: 'fastModel',
          value: 'qwen-sub-fast(qwen-subscription)',
        });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        key: 'fastModel',
        scope: 'user',
        value: `qwen-subscription:qwen-sub-fast\0${QWEN_SUBSCRIPTION_BASE_URL}`,
        requiresRestart: false,
      });
      expect(persistSetting).not.toHaveBeenCalled();
      expect(persistSettings).toHaveBeenCalledOnce();
      const [workspace, requestedWrites] = persistSettings.mock.calls[0]!;
      expect(workspace).toBe(WS_BOUND);
      expect(typeof requestedWrites).toBe('function');
      const fresh = loadSettings(WS_BOUND, {
        skipLoadEnvironment: true,
        workspaceTrusted: true,
      });
      const writes =
        typeof requestedWrites === 'function'
          ? requestedWrites(fresh)
          : requestedWrites;
      expect(writes).toEqual([
        expect.objectContaining({
          scope: SettingScope.User,
          key: `modelProviders.${AuthType.QWEN_SUBSCRIPTION}`,
        }),
        {
          scope: SettingScope.User,
          key: 'fastModel',
          value: `qwen-subscription:qwen-sub-fast\0${QWEN_SUBSCRIPTION_BASE_URL}`,
        },
      ]);
      expect(primaryReload).toHaveBeenCalledOnce();
    } finally {
      await fsp.rm(settingsPath, { force: true });
    }
  });
});
