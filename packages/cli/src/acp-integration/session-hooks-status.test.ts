/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  HookEventName,
  HookType,
  type CommandHookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  buildSessionHooksStatus,
  buildWorkspaceHooksStatus,
} from './session-hooks-status.js';

describe('buildSessionHooksStatus', () => {
  it('reads current Config hooks after the transport session id is rotated', () => {
    const configHook: CommandHookConfig = {
      type: HookType.Command,
      command: 'echo current',
      enabled: false,
    };
    const getAllSessionHooks = vi.fn().mockReturnValue([
      {
        hookId: 'current-hook',
        eventName: HookEventName.PreToolUse,
        matcher: 'Bash',
        config: configHook,
      },
    ]);
    const hookSystem = {
      getAllHooks: () => [],
      getSessionHooksManager: () => ({
        getAllSessionHooks,
        isSessionHookDisabledBySettings: () => true,
      }),
    };
    const config = {
      getSessionId: () => 'config-B',
      getTargetDir: () => '/work/current',
      getDisableAllHooks: () => false,
      getBareMode: () => false,
      isSafeMode: () => false,
      isTrustedFolder: () => true,
      getHookSystem: () => hookSystem,
    } as unknown as Config;

    const status = buildSessionHooksStatus(config, 'transport-A', () => ({
      type: 'command' as const,
      command: 'echo current',
    }));

    expect(getAllSessionHooks).toHaveBeenCalledWith('config-B');
    expect(status).toMatchObject({
      sessionId: 'transport-A',
      workspaceCwd: '/work/current',
      hooks: [
        {
          hookId: 'current-hook',
          enabled: false,
          disabledReason: 'settingsDisabled',
          hookKey: expect.stringMatching(/^v1:PreToolUse:Bash:[0-9a-f]{16}$/),
        },
      ],
    });
  });

  it('strips resolved env secrets from health.message when includeHealth is enabled', () => {
    const secret = 's3cr3t-wire-token';
    const commandHook = {
      type: HookType.Command,
      command: `/opt/${secret}/run.sh`,
      commandForDisplay: '/opt/${API_SECRET}/run.sh',
      args: ['--token', secret],
      argsForDisplay: ['--token', '${API_SECRET}'],
    } as unknown as CommandHookConfig;
    const config = {
      getSessionId: () => 's-1',
      getTargetDir: () => '/work/current',
      getDisableAllHooks: () => false,
      getBareMode: () => false,
      isSafeMode: () => false,
      isTrustedFolder: () => true,
      getHookSystem: () => ({
        getAllHooks: () => [
          {
            eventName: HookEventName.PreToolUse,
            config: commandHook,
            source: 'user',
            enabled: true,
          },
        ],
        getSessionHooksManager: () => ({
          getAllSessionHooks: () => [],
        }),
      }),
    } as unknown as Config;

    const status = buildWorkspaceHooksStatus(config, true, {});
    expect(status.hooks[0]?.health?.status).toBe('broken');
    expect(status.hooks[0]?.health?.message).toBeUndefined();
    expect(JSON.stringify(status)).not.toContain(secret);
  });
});
