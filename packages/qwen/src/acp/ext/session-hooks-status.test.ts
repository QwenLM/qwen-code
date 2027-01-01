/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ConfigSource,
  HookEventName,
  HookType,
  type HookRegistryEntry,
  type HookSystem,
} from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import {
  handleSessionHooksStatus,
  projectSessionHooksStatus,
  type SessionHooksStatusHost,
} from './session-hooks-status.js';
import { HOOK_PUBLIC_PROJECTION } from './workspace-hooks-status.js';

const SESSION_ID = '11111111-1111-4111-8111-11111111111a';

function makeHookSystem(
  entries: HookRegistryEntry[],
  inlineSkillByEvent: Partial<Record<HookEventName, HookRegistryEntry[]>> = {},
): HookSystem {
  return {
    getAllHooks: () => entries,
    getRegistry: () => ({
      getInlineSkillSessionHooksForEvent: (eventName: HookEventName) =>
        inlineSkillByEvent[eventName] ?? [],
    }),
  } as unknown as HookSystem;
}

describe('session hooks status', () => {
  it.each([{}, { sessionId: '' }, { sessionId: 123 }])(
    'rejects invalid sessionId %j with -32602',
    (params) => {
      const host: SessionHooksStatusHost = {
        isLive: () => true,
        getWorkspaceCwd: () => '/work',
        getHookSystem: () => undefined,
      };
      expect(() =>
        handleSessionHooksStatus(
          params as Parameters<typeof handleSessionHooksStatus>[0],
          host,
        ),
      ).toThrow(expect.objectContaining({ code: -32602 }));
    },
  );

  it('rejects a non-live sessionId with -32602', () => {
    const host: SessionHooksStatusHost = {
      isLive: () => false,
      getWorkspaceCwd: () => '/work',
      getHookSystem: () => undefined,
    };
    expect(() =>
      handleSessionHooksStatus({ sessionId: SESSION_ID }, host),
    ).toThrow(expect.objectContaining({ code: -32602 }));
  });

  it('normalizes uppercase sessionId before checking liveness and returning status', () => {
    const isLive = vi.fn((id: string) => id === SESSION_ID);
    const result = handleSessionHooksStatus(
      { sessionId: SESSION_ID.toUpperCase() },
      {
        isLive,
        getWorkspaceCwd: () => '/work',
        getHookSystem: () => undefined,
        isAllHooksDisabled: () => false,
      },
    );
    expect(isLive).toHaveBeenCalledWith(SESSION_ID);
    expect(result).toEqual({
      v: 1,
      sessionId: SESSION_ID,
      workspaceCwd: '/work',
      disabled: false,
      hooks: [],
    });
  });

  it('reuses redacted hook projection for registry hooks and appends inline skill session hooks', () => {
    const hookSystem = makeHookSystem(
      [
        {
          eventName: HookEventName.PreToolUse,
          source: ConfigSource.Project,
          matcher: 'Bash',
          sequential: true,
          enabled: true,
          config: {
            type: HookType.Command,
            command: 'lint.sh',
            env: { PATH: '/custom/bin', API_KEY: 'secret-value' },
            timeout: 15,
          },
        },
        {
          eventName: HookEventName.PostToolUse,
          source: ConfigSource.Runtime,
          enabled: true,
          config: {
            type: HookType.Runtime,
            name: 'internal-guard',
            action: async () => undefined,
          },
        },
        {
          eventName: HookEventName.Stop,
          source: ConfigSource.User,
          enabled: true,
          config: {
            type: HookType.Http,
            url: 'https://user:secret@hooks.example.com/stop',
            headers: { Authorization: 'Bearer top-secret' },
          },
        },
      ],
      {
        [HookEventName.PreToolUse]: [
          {
            eventName: HookEventName.PreToolUse,
            source: ConfigSource.Runtime,
            matcher: 'Write',
            enabled: true,
            config: {
              type: HookType.Command,
              command: 'skill-check.sh',
            },
          },
          {
            eventName: HookEventName.PreToolUse,
            source: ConfigSource.Runtime,
            enabled: true,
            config: {
              type: HookType.Runtime,
              name: 'internal-skill-runtime',
              action: async () => undefined,
            },
          },
        ],
      },
    );

    const status = projectSessionHooksStatus(
      SESSION_ID,
      '/work',
      hookSystem,
      false,
    );

    expect(status).toEqual({
      v: 1,
      sessionId: SESSION_ID,
      workspaceCwd: '/work',
      disabled: false,
      hooks: [
        {
          kind: 'hook',
          eventName: 'PreToolUse',
          config: {
            type: 'command',
            command: 'lint.sh',
            hasCustomPath: true,
            timeout: 15,
          },
          source: 'project',
          publicProjection: HOOK_PUBLIC_PROJECTION,
          matcher: 'Bash',
          sequential: true,
          enabled: true,
        },
        {
          kind: 'hook',
          eventName: 'Stop',
          config: {
            type: 'http',
            url: 'https://***REDACTED***@hooks.example.com/stop',
          },
          source: 'user',
          publicProjection: HOOK_PUBLIC_PROJECTION,
          enabled: true,
        },
        {
          kind: 'hook',
          eventName: 'PreToolUse',
          config: {
            type: 'command',
            command: 'skill-check.sh',
          },
          source: 'session',
          publicProjection: HOOK_PUBLIC_PROJECTION,
          matcher: 'Write',
          enabled: true,
        },
      ],
    });
    expect(status.hooks[0]!.config).not.toHaveProperty('env');
    expect(status.hooks[1]!.config).not.toHaveProperty('headers');
  });

  it('marks all projected hooks disabled when disableAllHooks is true', () => {
    const hookSystem = makeHookSystem([
      {
        eventName: HookEventName.Stop,
        source: ConfigSource.Project,
        enabled: true,
        config: { type: HookType.Command, command: 'echo done' },
      },
    ]);
    const status = projectSessionHooksStatus(
      SESSION_ID,
      '/work',
      hookSystem,
      true,
    );
    expect(status.disabled).toBe(true);
    expect(status.hooks).toHaveLength(1);
    expect(status.hooks[0]!.enabled).toBe(false);
  });

  it('redacts templated HTTP hook credentials and suppresses credential-bearing mute messages', () => {
    const hookSystem = makeHookSystem(
      [
        {
          eventName: HookEventName.Stop,
          source: ConfigSource.Project,
          enabled: true,
          muteMessage: 'Hook failed: https://user:secret@h.invalid:9443/stop',
          config: {
            type: HookType.Http,
            url: 'https://user:secret@h.invalid:${PORT}/stop',
          },
        } as HookRegistryEntry,
        {
          eventName: HookEventName.Stop,
          source: ConfigSource.Project,
          enabled: true,
          muteMessage: 'Hook timed out',
          config: {
            type: HookType.Http,
            url: 'https://h.invalid/stop',
          },
        } as HookRegistryEntry,
      ],
      {
        [HookEventName.PreToolUse]: [
          {
            eventName: HookEventName.PreToolUse,
            source: ConfigSource.Runtime,
            enabled: true,
            muteMessage: 'Refused: https://user:tok@h.invalid/skill',
            config: {
              type: HookType.Http,
              url: 'https://user:tok@${HOST}/skill',
            },
          } as HookRegistryEntry,
        ],
      },
    );

    const status = projectSessionHooksStatus(
      SESSION_ID,
      '/work',
      hookSystem,
      false,
    );

    expect(status.hooks).toHaveLength(3);
    expect(status.hooks[0]?.config).toEqual({
      type: 'http',
      url: 'https://***REDACTED***@h.invalid:${PORT}/stop',
    });
    expect(status.hooks[0]?.muteMessage).toBeUndefined();
    expect(status.hooks[1]?.muteMessage).toBe('Hook timed out');
    expect(status.hooks[2]?.config).toEqual({
      type: 'http',
      url: 'https://***REDACTED***@${HOST}/skill',
    });
    expect(status.hooks[2]?.muteMessage).toBeUndefined();
  });

  it('returns a session_hooks error cell when reading the hook system fails', () => {
    const result = handleSessionHooksStatus(
      { sessionId: SESSION_ID },
      {
        isLive: () => true,
        getWorkspaceCwd: () => '/work',
        isAllHooksDisabled: () => true,
        getHookSystem: () => {
          throw new Error('hook registry corrupted');
        },
      },
    );
    expect(result).toEqual({
      v: 1,
      sessionId: SESSION_ID,
      workspaceCwd: '/work',
      disabled: true,
      hooks: [],
      errors: [
        {
          kind: 'session_hooks',
          status: 'error',
          error: 'hook registry corrupted',
        },
      ],
    });
  });
});
