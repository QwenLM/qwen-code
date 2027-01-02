/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  getCircuitBreakerKey,
  HookCircuitBreaker,
} from '@qwen-code/qwen-code-core/hooks/hook-circuit-breaker.js';
import { HOOK_PUBLIC_PROJECTION } from '@qwen-code/acp-bridge/status';
import {
  HookEventName,
  HookType,
  type CommandHookConfig,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { resolveEnvVarsInObject } from '@qwen-code/qwen-code-core/utils/envVarResolver.js';
import { computeHookKey } from '@qwen-code/serve/support/runtime/hooks-key.js';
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

    const workspace = buildWorkspaceHooksStatus(world, true, {});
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
    expect(JSON.stringify({ workspace, session })).not.toContain(secret);
  });
});

describe('hook error text projection', () => {
  async function afterSpawnFailure(config: CommandHookConfig, dir: string) {
    const spawnError = await new Promise<NodeJS.ErrnoException>((resolve) => {
      const child = spawn(config.command, config.args ?? [], {
        stdio: 'ignore',
      });
      child.once('error', resolve);
    });
    expect(spawnError.code).toBe('ENOENT');
    return afterFailure(config, spawnError, dir);
  }

  function afterFailure(config: HookConfig, error: Error, dir: string) {
    const breaker = new HookCircuitBreaker(1);
    const key = getCircuitBreakerKey(config, HookEventName.Notification);
    breaker.recordOutcome(key, config, {
      hookConfig: config,
      eventName: HookEventName.Notification,
      success: false,
      outcome: 'non_blocking_error',
      error,
      duration: 1,
    });
    const rawMuteMessage = breaker.getMuteState(
      key,
      config,
      HookEventName.Notification,
    )?.message;
    const entry = {
      eventName: HookEventName.Notification,
      hookId: 'failure',
      source: 'user',
      enabled: true,
      config,
    };
    const hookSystem = {
      getHookCircuitBreaker: () => breaker,
      getAllHooks: () => [entry],
      getSessionHooksManager: () => ({
        getAllSessionHooks: () => [entry],
      }),
    };
    const world = {
      getSessionId: () => 'test-session',
      getTargetDir: () => dir,
      getDisableAllHooks: () => false,
      getBareMode: () => false,
      isSafeMode: () => false,
      isTrustedFolder: () => true,
      getHookSystem: () => hookSystem,
    } as unknown as Config;
    return {
      rawMuteMessage,
      workspace: buildWorkspaceHooksStatus(world, true, {}),
      session: buildSessionHooksStatus(world, 'test-session'),
    };
  }

  it('suppresses expanded spawn paths in mute messages while keeping literal display', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-mute-secret-'));
    try {
      const secret = 'resolved-hook-path-secret';
      const config = resolveEnvVarsInObject(
        {
          type: HookType.Command,
          command: '${PRIVATE_HOOK_BIN}',
          args: [],
        },
        { PRIVATE_HOOK_BIN: path.join(dir, secret) },
        { resolveCommandHooks: true, processEnvFallback: false },
      ) as CommandHookConfig;
      const result = await afterSpawnFailure(config, dir);
      expect(result.rawMuteMessage).toContain(secret);
      expect(result.workspace.hooks[0].muteMessage).toBeUndefined();
      expect(result.session.hooks[0].muteMessage).toBeUndefined();
      expect(
        JSON.stringify({
          workspace: result.workspace,
          session: result.session,
        }),
      ).not.toContain(secret);
      expect(result.workspace.hooks[0].publicProjection).toBe(
        HOOK_PUBLIC_PROJECTION,
      );
      expect(result.session.hooks[0].publicProjection).toBe(
        HOOK_PUBLIC_PROJECTION,
      );
      expect(result.workspace.hooks[0].config).toMatchObject({
        command: '${PRIVATE_HOOK_BIN}',
        commandText: '${PRIVATE_HOOK_BIN}',
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves literal spawn errors when no expansion is possible', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-mute-literal-'));
    try {
      const config: CommandHookConfig = {
        type: HookType.Command,
        command: path.join(dir, 'literal-missing-hook'),
      };
      const result = await afterSpawnFailure(config, dir);
      expect(result.rawMuteMessage).toContain('literal-missing-hook');
      expect(result.workspace.hooks[0].muteMessage).toContain(
        'literal-missing-hook',
      );
      expect(result.session.hooks[0].muteMessage).toContain(
        'literal-missing-hook',
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('suppresses mute messages when an expanded env map can carry secrets', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-mute-env-'));
    try {
      const secret = 'env-map-secret';
      const resolved = resolveEnvVarsInObject(
        {
          hooks: {
            Notification: [
              {
                hooks: [
                  {
                    type: HookType.Command,
                    command: path.join(dir, 'literal-missing-hook'),
                    async: true,
                    env: { API_TOKEN: '${API_TOKEN}' },
                  },
                ],
              },
            ],
          },
        },
        { API_TOKEN: secret },
        { resolveCommandHooks: true, processEnvFallback: false },
      ) as unknown as {
        hooks: Record<string, Array<{ hooks: CommandHookConfig[] }>>;
      };
      const config = resolved.hooks['Notification'][0].hooks[0];
      expect(config.env?.['API_TOKEN']).toBe(secret);
      const result = await afterSpawnFailure(config, dir);
      expect(result.rawMuteMessage).toContain('literal-missing-hook');
      expect(result.workspace.hooks[0].muteMessage).toBeUndefined();
      expect(result.session.hooks[0].muteMessage).toBeUndefined();
      expect(
        JSON.stringify({
          workspace: result.workspace,
          session: result.session,
        }),
      ).not.toContain(secret);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['literal', 'https://user:url-secret@example.invalid/hook'],
    ['expanded when the hook runs', 'https://$HOOK_USER@example.invalid/hook'],
  ])('suppresses credentials in an HTTP URL: %s', async (_, url) => {
    const config: HookConfig = { type: HookType.Http, url };
    // A request for such a URL is refused with an error that repeats it.
    const error = await fetch(
      url.replace('$HOOK_USER', 'user:url-secret'),
    ).then(
      () => new Error('not refused'),
      (refusal: Error) => refusal,
    );
    const result = afterFailure(config, error, '/work/current');
    expect(result.rawMuteMessage).toContain('url-secret');
    for (const status of [result.workspace, result.session]) {
      expect(status.hooks[0]?.config).toEqual({
        type: HookType.Http,
        url: 'https://***REDACTED***@example.invalid/hook',
      });
      expect(status.hooks[0]?.enabled).toBe(false);
      expect(status.hooks[0]?.muteMessage).toBeUndefined();
      expect(JSON.stringify(status)).not.toContain('url-secret');
    }
  });

  it('suppresses mute details when runtime interpolation provides the URL', () => {
    const url = '${HOOK_URL}';
    const error = new Error('refused request with a private expanded URL');
    const { rawMuteMessage, workspace, session } = afterFailure(
      { type: HookType.Http, url, allowedEnvVars: ['HOOK_URL'] },
      error,
      '/work/current',
    );
    expect(rawMuteMessage).toContain(error.message);
    for (const status of [workspace, session]) {
      expect(status.hooks[0]).toMatchObject({
        config: { type: 'http', url },
        disabledReason: 'autoMuted',
        enabled: false,
      });
      expect(status.hooks[0]?.muteMessage).toBeUndefined();
    }
  });

  it('keeps mute details for an HTTP URL with empty userinfo', () => {
    const url = 'https://:@example.invalid/hook';
    const error = new Error('HTTP hook returned 503');
    const { rawMuteMessage, workspace, session } = afterFailure(
      { type: HookType.Http, url },
      error,
      '/work/current',
    );
    expect(rawMuteMessage).toContain(error.message);
    expect(workspace.hooks[0]?.muteMessage).toBe(rawMuteMessage);
    expect(session.hooks[0]?.muteMessage).toBe(rawMuteMessage);
  });

  it('suppresses mute messages when expanded HTTP headers can carry secrets', () => {
    const secret = 'header-map-secret';
    const resolved = resolveEnvVarsInObject(
      {
        hooks: {
          Notification: [
            {
              hooks: [
                {
                  type: HookType.Http,
                  url: 'https://example.invalid/hook',
                  headers: { Authorization: 'Bearer ${API_TOKEN}' },
                },
              ],
            },
          ],
        },
      },
      { API_TOKEN: secret },
      { resolveCommandHooks: true, processEnvFallback: false },
    ) as unknown as {
      hooks: Record<string, Array<{ hooks: HookConfig[] }>>;
    };
    const config = resolved.hooks['Notification'][0].hooks[0];
    const breaker = new HookCircuitBreaker(1);
    const key = getCircuitBreakerKey(config, HookEventName.Notification);
    breaker.recordOutcome(key, config, {
      hookConfig: config,
      eventName: HookEventName.Notification,
      success: false,
      outcome: 'non_blocking_error',
      error: new Error(`request failed with ${secret}`),
      duration: 1,
    });
    expect(
      breaker.getMuteState(key, config, HookEventName.Notification)?.message,
    ).toContain(secret);
    const entry = {
      eventName: HookEventName.Notification,
      hookId: 'http-failure',
      source: 'user',
      config,
    };
    const hookSystem = {
      getHookCircuitBreaker: () => breaker,
      getAllHooks: () => [entry],
      getSessionHooksManager: () => ({
        getAllSessionHooks: () => [entry],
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
    const workspace = buildWorkspaceHooksStatus(world, true, {});
    expect(workspace.hooks[0].muteMessage).toBeUndefined();
    expect(JSON.stringify(workspace)).not.toContain(secret);
  });
});
