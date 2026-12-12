/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  HookEventName,
  HookType,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { resolveEnvVarsInObject } from '@qwen-code/qwen-code-core/utils/envVarResolver.js';
import { computeHookKey } from '@qwen-code/serve/support/runtime/hooks-key.js';
import {
  buildSessionHooksStatus,
  buildWorkspaceHooksStatus,
} from '../acp-integration/session-hooks-status.js';
import type { LoadedSettings } from '../config/settings.js';
import { enrichWorkspaceHooksStatus } from './workspace-hooks-status.js';

describe('hook status original-text projection', () => {
  it('projects expanded matcher and text fields to both surfaces without exposing secrets', () => {
    const secret = 'resolved-test-wire-secret';
    const resolved = resolveEnvVarsInObject(
      {
        matcher: 'notify-${HOOK_TOKEN}',
        hooks: [
          {
            type: HookType.Http,
            name: 'notify-${HOOK_TOKEN}',
            description: 'http-${HOOK_TOKEN}',
            statusMessage: 'called-${HOOK_TOKEN}',
            if: '${HOOK_TOKEN}',
            allowedEnvVars: ['R8_${HOOK_TOKEN}'],
            url: 'https://${HOOK_TOKEN}@example.invalid/hook',
          },
        ],
      },
      { HOOK_TOKEN: secret },
      { resolveCommandHooks: true, processEnvFallback: false },
    );
    const config = resolved.hooks[0] as unknown as HookConfig;
    const registryHook = {
      eventName: HookEventName.Notification,
      hookId: 'resolved-http',
      matcher: resolved.matcher,
      source: 'user',
      config,
    };
    const literalHook = {
      eventName: HookEventName.Notification,
      hookId: 'literal-http',
      matcher: 'literal-matcher',
      source: 'user',
      config: {
        type: HookType.Http,
        name: 'literal-http',
        url: 'https://literal.example.invalid/hook',
      },
    };
    const hookSystem = {
      getAllHooks: () => [registryHook, literalHook],
      getSessionHooksManager: () => ({
        getAllSessionHooks: () => [registryHook],
      }),
    };
    const world = {
      getSessionId: () => 'test-session',
      getTargetDir: () => '/work/current',
      getDisableAllHooks: () => false,
      getBareMode: () => false,
      isSafeMode: () => false,
      isTrustedFolder: () => true,
      getHookSystem: () => hookSystem,
    } as unknown as Config;

    const key = computeHookKey(
      HookEventName.Notification,
      resolved.matcher,
      config,
    );
    const defaults = { originalSettings: {}, settings: {} };
    const loadedSettings = {
      isTrusted: true,
      merged: {},
      systemDefaults: defaults,
      system: defaults,
      user: {
        ...defaults,
        originalSettings: { hooks: { disabled: [key] } },
      },
      workspace: defaults,
    } as unknown as LoadedSettings;
    const workspace = enrichWorkspaceHooksStatus(
      buildWorkspaceHooksStatus(world, true, {}),
      loadedSettings,
    );
    const session = buildSessionHooksStatus(world, 'test-session');
    const dynamic = workspace.hooks.find(
      (entry) => entry.matcher === 'notify-${HOOK_TOKEN}',
    );
    expect(dynamic?.matcher).toBe('notify-${HOOK_TOKEN}');
    expect(dynamic?.hookKey).toBeUndefined();
    expect(dynamic?.config).toMatchObject({
      name: 'notify-${HOOK_TOKEN}',
      description: 'http-${HOOK_TOKEN}',
      statusMessage: 'called-${HOOK_TOKEN}',
      if: '${HOOK_TOKEN}',
      allowedEnvVars: ['R8_${HOOK_TOKEN}'],
      url: 'https://${HOOK_TOKEN}@example.invalid/hook',
    });
    expect(session.hooks[0]?.matcher).toBe('notify-${HOOK_TOKEN}');
    expect(session.hooks[0]?.hookKey).toBeUndefined();
    const literal = workspace.hooks.find(
      (entry) =>
        entry.config.type === HookType.Http &&
        entry.config.name === 'literal-http',
    );
    expect(literal?.config).toEqual({
      type: HookType.Http,
      name: 'literal-http',
      url: 'https://literal.example.invalid/hook',
    });
    expect(literal?.hookKey).toBe(
      computeHookKey(
        HookEventName.Notification,
        'literal-matcher',
        literalHook.config,
      ),
    );
    expect(workspace.disabledHookKeys).toBeUndefined();
    expect(JSON.stringify({ workspace, session })).not.toContain(secret);
  });
});
