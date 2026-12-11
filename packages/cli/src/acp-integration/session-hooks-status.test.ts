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
import { buildSessionHooksStatus } from './session-hooks-status.js';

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
        isSessionHookDisabledBySettings: () => false,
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
          disabledReason: 'registryDisabled',
          hookKey: expect.stringMatching(/^v1:PreToolUse:Bash:[0-9a-f]{16}$/),
        },
      ],
    });
  });
});
