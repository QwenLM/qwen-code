/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockExtensionManagerState,
} from './__tests__/acp-agent-mocks.js';
import {
  makeCoreSettings,
  bootCoreSettingsAgent,
  setupSessionMocks,
  type makeInnerConfig,
  mockConfig,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runAcpAgent } from './acpAgent.js';
import {
  ExtensionManager,
  getScopedEnvContents,
  updateSetting,
} from '@qwen-code/qwen-code-core';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import {
  MAX_PERMISSION_RULE_LENGTH,
  MAX_PERMISSION_RULES_COUNT,
} from '@qwen-code/serve/support/config/permission-settings.js';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('qwen/settings keeps if and onFailure through a hook edit', async () => {
    const settings = makeCoreSettings();
    const hooks = [
      {
        type: 'command',
        command: 'check',
        if: 'Bash(rm *)',
        onFailure: 'block',
      },
      {
        type: 'http',
        url: 'https://audit.example/hook',
        onFailure: 'continue',
      },
    ];
    (settings.user.settings as Record<string, unknown>)['hooks'] = {
      PreToolUse: [{ hooks }],
    };
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
    try {
      const result = (await agent.extMethod('qwen/settings/getCore', {})) as {
        user: {
          hooks: Array<{ hook: { hooks: Array<Record<string, unknown>> } }>;
        };
      };
      const definition = result.user.hooks[0]!.hook;
      expect(definition.hooks).toMatchObject(hooks);

      await agent.extMethod('qwen/settings/setHook', {
        scope: 'user',
        event: 'PreToolUse',
        index: 0,
        hook: definition,
      });
      const persisted = vi
        .mocked(settings.setValue)
        .mock.calls.find((call) => call[1] === 'hooks')?.[2] as {
        PreToolUse: Array<{ hooks: Array<Record<string, unknown>> }>;
      };
      expect(persisted.PreToolUse[0]!.hooks).toMatchObject(hooks);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([
    { type: 'command', command: 'pwd', requiresCheckout: 'false' },
    { type: 'http', url: 'https://example.invalid', requiresCheckout: false },
  ])('rejects invalid checkout declarations: %j', async (hook) => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
    try {
      await expect(
        agent.extMethod('qwen/settings/setHook', {
          scope: 'user',
          event: 'SessionStart',
          hook: { hooks: [hook] },
        }),
      ).rejects.toThrow(/requiresCheckout/);
      expect(settings.setValue).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('qwen/settings/setHook rejects a blank exec command', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
    try {
      await expect(
        agent.extMethod('qwen/settings/setHook', {
          scope: 'user',
          event: 'PreToolUse',
          hook: { hooks: [{ type: 'command', command: '   ', args: [] }] },
        }),
      ).rejects.toThrow(/Command hooks require a command/);
      expect(settings.setValue).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('qwen/settings/getCore reports invalid args without hiding other hooks in the group', async () => {
    const settings = makeCoreSettings();
    const valid = { type: 'command', command: 'node', args: ['check.js'] };
    (settings.user.settings as Record<string, unknown>)['hooks'] = {
      PreToolUse: [
        {
          hooks: [
            valid,
            { type: 'command', command: 'notify', args: 'malformed.js' },
          ],
        },
      ],
    };
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
    try {
      const result = (await agent.extMethod('qwen/settings/getCore', {})) as {
        user: {
          hooks: Array<{
            index: number;
            hook: { hooks: Array<Record<string, unknown>> };
          }>;
        };
      };
      expect(result.user.hooks).toMatchObject([
        {
          index: 0,
          hook: {
            hooks: [
              valid,
              {
                type: 'command',
                command: 'notify',
                args: null,
                invalidReason: 'Command hook args must be a list of strings',
              },
            ],
          },
        },
      ]);
      expect(JSON.stringify(result)).not.toContain('malformed.js');
      const definition = result.user.hooks[0]!.hook;
      await expect(
        agent.extMethod('qwen/settings/setHook', {
          scope: 'user',
          event: 'PreToolUse',
          index: 0,
          hook: definition,
        }),
      ).rejects.toThrow(/Command hook args must be a list of strings/);
      expect(settings.setValue).not.toHaveBeenCalled();

      definition.hooks[1]!['args'] = ['--once'];
      await agent.extMethod('qwen/settings/setHook', {
        scope: 'user',
        event: 'PreToolUse',
        index: 0,
        hook: definition,
      });
      expect(settings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'hooks',
        {
          PreToolUse: [
            {
              hooks: [
                valid,
                { type: 'command', command: 'notify', args: ['--once'] },
              ],
            },
          ],
        },
      );
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('qwen/settings/setMcpServer rejects a missing name and persists a valid one', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/settings/setMcpServer', {
        scope: 'user',
        name: '   ',
        server: { transport: 'stdio', command: 'node' },
      }),
    ).rejects.toThrowError(/MCP server name is required/);

    await agent.extMethod('qwen/settings/setMcpServer', {
      scope: 'user',
      name: 'local',
      server: {
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
        versionNegotiation: 'auto',
      },
    });
    expect(settings.setValue).toHaveBeenCalledWith(
      'User',
      'mcpServers',
      expect.objectContaining({
        local: expect.objectContaining({
          command: 'node',
          versionNegotiation: 'auto',
        }),
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    {
      transport: 'stdio',
      command: 'node',
      appResourceMaxBytes: 0,
      appResourceTimeoutMs: 150.9,
    },
    {
      transport: 'http',
      httpUrl: 'https://example.com/mcp',
      appResourceMaxBytes: 4_194_304,
      appResourceTimeoutMs: 30_000,
    },
    {
      transport: 'sse',
      url: 'https://example.com/sse',
      appResourceMaxBytes: -1,
      appResourceTimeoutMs: 200_000,
    },
  ])(
    'preserves App resource limits through $transport settings read and write',
    async (server) => {
      const settings = makeCoreSettings();
      (settings.user.settings as Record<string, unknown>)['mcpServers'] = {
        apps: server,
      };
      const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
      try {
        const result = (await agent.extMethod('qwen/settings/getCore', {})) as {
          user: {
            mcpServers: Array<{
              name: string;
              server: Record<string, unknown>;
            }>;
          };
        };
        const entry = result.user.mcpServers.find(
          (entry) => entry.name === 'apps',
        );
        expect(entry?.server).toMatchObject(server);
        await agent.extMethod('qwen/settings/setMcpServer', {
          scope: 'user',
          name: 'apps',
          server: entry?.server,
        });
        expect(settings.setValue).toHaveBeenCalledWith(
          'User',
          'mcpServers',
          expect.objectContaining({
            apps: expect.objectContaining({
              appResourceMaxBytes: server.appResourceMaxBytes,
              appResourceTimeoutMs: server.appResourceTimeoutMs,
            }),
          }),
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('qwen/settings/setMcpServer rejects invalid version negotiation', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/settings/setMcpServer', {
        scope: 'user',
        name: 'invalid-negotiation',
        server: {
          transport: 'stdio',
          command: 'node',
          versionNegotiation: 'modern',
        },
      }),
    ).rejects.toThrowError(/MCP versionNegotiation must be auto or legacy/);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/setMcpServer restores redacted secrets instead of persisting the sentinel', async () => {
    const settings = makeCoreSettings();
    (settings.user.settings as Record<string, unknown>)['mcpServers'] = {
      local: {
        command: 'node',
        env: { GITHUB_TOKEN: 'ghp_realsecret', PLAIN: 'keep' },
      },
    };
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    // Client read getCore (env masked to __redacted__), changed an unrelated
    // field, and wrote the whole config back.
    await agent.extMethod('qwen/settings/setMcpServer', {
      scope: 'user',
      name: 'local',
      server: {
        transport: 'stdio',
        command: 'node',
        env: { GITHUB_TOKEN: '__redacted__', PLAIN: 'changed' },
      },
    });

    const persisted = vi
      .mocked(settings.setValue)
      .mock.calls.find((call) => call[1] === 'mcpServers')?.[2] as {
      local: { env: Record<string, string> };
    };
    // The real secret is restored from the stored value; non-secret edits win.
    expect(persisted.local.env['GITHUB_TOKEN']).toBe('ghp_realsecret');
    expect(persisted.local.env['PLAIN']).toBe('changed');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/setMcpServer rejects an invalid transport', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/settings/setMcpServer', {
        scope: 'user',
        name: 'bad',
        server: { transport: 'carrier-pigeon' },
      }),
    ).rejects.toThrowError(/MCP transport must be stdio, http, or sse/);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/setMcpServer rejects malformed timeout strings', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/settings/setMcpServer', {
        scope: 'user',
        name: 'bad-timeout',
        server: { transport: 'stdio', command: 'node', timeout: '10ms' },
      }),
    ).rejects.toThrowError(/Expected a positive integer/);

    await expect(
      agent.extMethod('qwen/settings/setMcpServer', {
        scope: 'user',
        name: 'fractional-timeout',
        server: { transport: 'stdio', command: 'node', timeout: '1.5' },
      }),
    ).rejects.toThrowError(/Expected a positive integer/);

    await agent.extMethod('qwen/settings/setMcpServer', {
      scope: 'user',
      name: 'valid-timeout',
      server: { transport: 'stdio', command: 'node', timeout: '1500' },
    });

    const persisted = vi
      .mocked(settings.setValue)
      .mock.calls.find((call) => call[1] === 'mcpServers')?.[2] as {
      'valid-timeout': { timeout: number };
    };
    expect(persisted['valid-timeout'].timeout).toBe(1500);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/removeMcpServer drops the named server and rejects a missing name', async () => {
    const settings = makeCoreSettings();
    (settings.user.settings as Record<string, unknown>)['mcpServers'] = {
      local: { transport: 'stdio', command: 'node' },
      other: { transport: 'stdio', command: 'python' },
    };
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/settings/removeMcpServer', { scope: 'user' }),
    ).rejects.toThrowError(/MCP server name is required/);

    await agent.extMethod('qwen/settings/removeMcpServer', {
      scope: 'user',
      name: 'local',
    });
    expect(settings.setValue).toHaveBeenCalledWith('User', 'mcpServers', {
      other: { transport: 'stdio', command: 'python' },
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/setHook rejects an invalid event and appends a valid hook', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/settings/setHook', {
        scope: 'user',
        event: 'NotARealEvent',
        hook: { hooks: [{ type: 'command', command: 'echo hi' }] },
      }),
    ).rejects.toThrowError(/Invalid hook event/);

    await agent.extMethod('qwen/settings/setHook', {
      scope: 'user',
      event: 'PreToolUse',
      hook: { hooks: [{ type: 'command', command: 'echo hi' }] },
    });
    expect(settings.setValue).toHaveBeenCalledWith(
      'User',
      'hooks',
      expect.objectContaining({
        PreToolUse: expect.arrayContaining([
          expect.objectContaining({
            hooks: expect.arrayContaining([
              expect.objectContaining({ type: 'command', command: 'echo hi' }),
            ]),
          }),
        ]),
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings hook methods include all core hook events', async () => {
    const settings = makeCoreSettings();
    (settings.user.settings as Record<string, unknown>)['hooks'] = {
      PostToolBatch: [{ hooks: [{ type: 'command', command: 'echo batch' }] }],
      UserPromptExpansion: [
        { hooks: [{ type: 'command', command: 'echo expansion' }] },
      ],
    };
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const result = (await agent.extMethod('qwen/settings/getCore', {})) as {
      user: { hooks: Array<{ event: string }> };
    };
    expect(result.user.hooks.map((entry) => entry.event).sort()).toEqual([
      'PostToolBatch',
      'UserPromptExpansion',
    ]);

    await agent.extMethod('qwen/settings/setHook', {
      scope: 'user',
      event: 'PostToolBatch',
      hook: { hooks: [{ type: 'command', command: 'echo more' }] },
    });
    await agent.extMethod('qwen/settings/setHook', {
      scope: 'user',
      event: 'UserPromptExpansion',
      hook: { hooks: [{ type: 'command', command: 'echo more' }] },
    });

    const hookWrites = vi
      .mocked(settings.setValue)
      .mock.calls.filter((call) => call[1] === 'hooks');
    expect(hookWrites.at(-2)?.[2]).toHaveProperty('PostToolBatch');
    expect(hookWrites.at(-1)?.[2]).toHaveProperty('UserPromptExpansion');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/setHook rejects malformed timeout strings', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/settings/setHook', {
        scope: 'user',
        event: 'PreToolUse',
        hook: {
          hooks: [{ type: 'command', command: 'echo hi', timeout: '10ms' }],
        },
      }),
    ).rejects.toThrowError(/Expected a positive integer/);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/setHook replaces in place at a valid index and appends for out-of-range', async () => {
    const settings = makeCoreSettings();
    (settings.user.settings as Record<string, unknown>)['hooks'] = {
      PreToolUse: [{ hooks: [{ type: 'command', command: 'original' }] }],
    };
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    // In-place replace at index 0.
    await agent.extMethod('qwen/settings/setHook', {
      scope: 'user',
      event: 'PreToolUse',
      index: 0,
      hook: { hooks: [{ type: 'command', command: 'replaced' }] },
    });
    let persisted = vi
      .mocked(settings.setValue)
      .mock.calls.filter((call) => call[1] === 'hooks')
      .at(-1)?.[2] as {
      PreToolUse: Array<{ hooks: Array<{ command: string }> }>;
    };
    expect(persisted.PreToolUse).toHaveLength(1);
    expect(persisted.PreToolUse[0]!.hooks[0]!.command).toBe('replaced');

    // Out-of-range index appends instead of creating a sparse hole.
    await agent.extMethod('qwen/settings/setHook', {
      scope: 'user',
      event: 'PreToolUse',
      index: 99,
      hook: { hooks: [{ type: 'command', command: 'appended' }] },
    });
    persisted = vi
      .mocked(settings.setValue)
      .mock.calls.filter((call) => call[1] === 'hooks')
      .at(-1)?.[2] as {
      PreToolUse: Array<{ hooks: Array<{ command: string }> }>;
    };
    expect(persisted.PreToolUse).toHaveLength(2);
    expect(persisted.PreToolUse[1]!.hooks[0]!.command).toBe('appended');
    // No null holes from a sparse assignment.
    expect(persisted.PreToolUse.every((entry) => entry != null)).toBe(true);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/removeHook rejects a negative index and an out-of-range index', async () => {
    const settings = makeCoreSettings();
    (settings.user.settings as Record<string, unknown>)['hooks'] = {
      PreToolUse: [{ hooks: [{ type: 'command', command: 'echo hi' }] }],
    };
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/settings/removeHook', {
        scope: 'user',
        event: 'PreToolUse',
        index: -1,
      }),
    ).rejects.toThrowError(/Invalid hook index/);

    await expect(
      agent.extMethod('qwen/settings/removeHook', {
        scope: 'user',
        event: 'PreToolUse',
        index: 5,
      }),
    ).rejects.toThrowError(/out of range/);

    // Non-integer index must be rejected (a float would corrupt array ops).
    await expect(
      agent.extMethod('qwen/settings/removeHook', {
        scope: 'user',
        event: 'PreToolUse',
        index: 1.5,
      }),
    ).rejects.toThrowError(/Invalid hook index/);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    { scope: 'workspace', explicit: true },
    { scope: 'workspace', explicit: false },
    { scope: 'user', explicit: true },
  ])(
    'qwen/settings/setExtensionSetting targets $scope storage and readback (explicit cwd: $explicit)',
    async ({ scope, explicit }) => {
      const target = explicit ? '/selected-workspace' : '/bootstrap-workspace';
      vi.mocked(mockConfig.getTargetDir).mockReturnValue(
        '/bootstrap-workspace',
      );
      const definitions = [
        {
          name: 'Token',
          envVar: 'TARGET_TOKEN',
          description: 'Test',
          sensitive: true,
        },
        { name: 'Label', envVar: 'TARGET_LABEL', description: 'Test' },
      ];
      const config = {
        name: 'target-ext',
        version: '1.0.0',
        settings: definitions,
      };
      mockExtensionManagerState.extensions = [
        {
          id: 'target-ext-id',
          name: config.name,
          version: config.version,
          isActive: true,
          path: '/extensions/target-ext',
          commands: [],
          skills: [],
          config,
          settings: definitions,
        },
      ];
      const pathOptions = {
        workspaceDir: target,
        extensionDir: '/extensions/target-ext',
      };
      mockExtensionManagerState.getExtensionSettingsPathOptions.mockReturnValue(
        pathOptions,
      );
      const values = new Map<string, Record<string, string>>();
      vi.mocked(updateSetting).mockImplementation(
        async (_config, _id, key, request, writtenScope, workspace) => {
          const setting = definitions.find((item) => item.envVar === key)!;
          const storageKey = `${workspace?.workspaceDir}:${writtenScope}`;
          values.set(storageKey, {
            ...values.get(storageKey),
            [key]: await request(setting),
          });
        },
      );
      vi.mocked(getScopedEnvContents).mockImplementation(
        async (_config, _id, readScope, workspace) =>
          values.get(`${workspace?.workspaceDir}:${readScope}`) ?? {},
      );
      const { agent, agentPromise } =
        await bootCoreSettingsAgent(makeCoreSettings());
      try {
        for (const [key, value] of [
          ['TARGET_TOKEN', 'synthetic-target-secret'],
          ['TARGET_LABEL', 'target-label'],
        ]) {
          const result = await agent.extMethod(
            'qwen/settings/setExtensionSetting',
            {
              ...(explicit ? { cwd: target } : {}),
              extensionId: 'target-ext-id',
              settingKey: key,
              value,
              scope,
            },
          );
          expect(updateSetting).toHaveBeenLastCalledWith(
            config,
            'target-ext-id',
            key,
            expect.any(Function),
            scope,
            pathOptions,
          );
          expect(getScopedEnvContents).toHaveBeenCalledWith(
            config,
            'target-ext-id',
            'user',
            pathOptions,
          );
          expect(getScopedEnvContents).toHaveBeenCalledWith(
            config,
            'target-ext-id',
            'workspace',
            pathOptions,
          );
          expect(ExtensionManager).toHaveBeenLastCalledWith(
            expect.objectContaining({ workspaceDir: target }),
          );
          expect(result).toMatchObject({
            extensions: [
              {
                settings: expect.arrayContaining([
                  expect.objectContaining({
                    envVar: key,
                    effectiveScope: scope,
                    hasUserValue: scope === 'user',
                    hasWorkspaceValue: scope === 'workspace',
                    ...(key === 'TARGET_LABEL'
                      ? { effectiveValue: value }
                      : {}),
                  }),
                ]),
              },
            ],
          });
          expect(JSON.stringify(result)).not.toContain(
            'synthetic-target-secret',
          );
        }
        expect(values.size).toBe(1);
        expect(values.get(`${target}:${scope}`)).toEqual({
          TARGET_TOKEN: 'synthetic-target-secret',
          TARGET_LABEL: 'target-label',
        });
      } finally {
        vi.mocked(updateSetting).mockReset().mockResolvedValue(undefined);
        vi.mocked(getScopedEnvContents).mockReset().mockResolvedValue({});
        mockExtensionManagerState.getExtensionSettingsPathOptions.mockReset();
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('qwen/settings/setExtensionSetting validates required params before touching extensions', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/settings/setExtensionSetting', {
        settingKey: 'k',
        value: 'v',
      }),
    ).rejects.toThrowError(/extensionId is required/);
    await expect(
      agent.extMethod('qwen/settings/setExtensionSetting', {
        extensionId: 'ext',
        value: 'v',
      }),
    ).rejects.toThrowError(/settingKey is required/);
    await expect(
      agent.extMethod('qwen/settings/setExtensionSetting', {
        extensionId: 'ext',
        settingKey: 'k',
        value: 42,
      }),
    ).rejects.toThrowError(/value must be a string/);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/setExtensionSetting persists workspace settings in the selected version slot', async () => {
    const actual = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core')
    >('@qwen-code/qwen-code-core');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-extension-env-'));
    const pathOptions = {
      userSettingsDir: path.join(root, 'user-settings', 'demo'),
      workspaceEnvFilePath: path.join(root, 'workspace-env', 'slot', 'ws.env'),
    };
    const setting = { name: 'Mode', description: 'Mode', envVar: 'MODE' };
    const config = {
      name: path.basename(root),
      version: '2.0.0',
      settings: [setting],
    };
    mockExtensionManagerState.extensions = [
      {
        id: 'slot',
        name: config.name,
        versionSlot: 'v2',
        config,
        settings: [setting],
      },
    ];
    mockExtensionManagerState.getExtensionSettingsPathOptions
      .mockReturnValueOnce(pathOptions)
      .mockReturnValueOnce(pathOptions);
    vi.mocked(updateSetting).mockImplementationOnce(actual.updateSetting);
    vi.mocked(getScopedEnvContents)
      .mockImplementationOnce(actual.getScopedEnvContents)
      .mockImplementationOnce(actual.getScopedEnvContents);

    const { agent, agentPromise } =
      await bootCoreSettingsAgent(makeCoreSettings());
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    try {
      await fs.mkdir(pathOptions.userSettingsDir, { recursive: true });
      await fs.writeFile(
        path.join(pathOptions.userSettingsDir, '.env'),
        'MODE=user\n',
      );
      await expect(
        agent.extMethod('qwen/settings/setExtensionSetting', {
          extensionId: 'slot',
          settingKey: 'MODE',
          value: 'workspace',
          scope: 'workspace',
          cwd: root,
        }),
      ).resolves.toMatchObject({
        extensions: [
          {
            id: 'slot',
            settings: [{ userValue: 'user', workspaceValue: 'workspace' }],
          },
        ],
      });
      await expect(
        actual.getScopedEnvContents(
          config,
          'slot',
          actual.ExtensionSettingScope.WORKSPACE,
          pathOptions,
        ),
      ).resolves.toEqual({ MODE: 'workspace' });
      await expect(fs.stat(path.join(root, '.env'))).rejects.toHaveProperty(
        'code',
        'ENOENT',
      );
    } finally {
      cwd.mockRestore();
      mockConnectionState.resolve();
      await agentPromise;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('qwen/settings/getCore resolves non-sensitive declared defaults between user and workspace overrides while ignoring sensitive defaults', async () => {
    const baseUrlSetting = {
      name: 'Base URL',
      description: 'API base',
      envVar: 'API_BASE_URL',
      sensitive: false,
    };
    const modeSetting = {
      name: 'Mode',
      description: 'Mode',
      envVar: 'MODE',
      sensitive: false,
    };
    const secretSetting = {
      name: 'Secret',
      description: 'Secret',
      envVar: 'API_TOKEN',
      sensitive: true,
    };
    mockExtensionManagerState.extensions = [
      {
        id: 'declared-slot',
        name: 'declared-ext',
        config: {
          name: 'declared-ext',
          version: '1.0.0',
          settings: [baseUrlSetting, modeSetting, secretSetting],
        },
        settings: [baseUrlSetting, modeSetting, secretSetting],
      },
    ];
    mockExtensionManagerState.getExtensionSettingsPathOptions.mockReturnValueOnce(
      {
        workspaceDir: process.cwd(),
        extensionDir: '/extensions/declared-ext',
        projectDefaults: {
          API_BASE_URL: 'https://declared.example.com',
          MODE: 'declared-mode',
          API_TOKEN: 'leaked-in-repo',
        },
      },
    );
    vi.mocked(getScopedEnvContents)
      .mockResolvedValueOnce({ API_BASE_URL: 'https://user.example.com' })
      .mockResolvedValueOnce({ MODE: 'host-workspace' });

    const { agent, agentPromise } =
      await bootCoreSettingsAgent(makeCoreSettings());
    try {
      await expect(
        agent.extMethod('qwen/settings/getCore', {}),
      ).resolves.toMatchObject({
        extensions: [
          {
            id: 'declared-slot',
            settings: [
              {
                envVar: 'API_BASE_URL',
                userValue: 'https://user.example.com',
                workspaceValue: undefined,
                effectiveValue: 'https://declared.example.com',
                effectiveScope: 'workspace',
                hasUserValue: true,
                hasWorkspaceValue: false,
              },
              {
                envVar: 'MODE',
                workspaceValue: 'host-workspace',
                effectiveValue: 'host-workspace',
                effectiveScope: 'workspace',
                hasWorkspaceValue: true,
              },
              {
                envVar: 'API_TOKEN',
                effectiveValue: undefined,
                effectiveScope: undefined,
                hasUserValue: false,
                hasWorkspaceValue: false,
              },
            ],
          },
        ],
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('qwen/settings/setExtensionSetting uses request-workspace trust and rejects untrusted workspace writes', async () => {
    const untrustedSettings = makeCoreSettings();
    (untrustedSettings as unknown as { isTrusted: boolean }).isTrusted = false;
    mockExtensionManagerState.extensions = [
      {
        id: 'primary-ext',
        name: 'primary-ext',
        config: {
          name: 'primary-ext',
          version: '1.0.0',
          settings: [{ name: 'Mode', description: 'Mode', envVar: 'MODE' }],
        },
        settings: [{ name: 'Mode', description: 'Mode', envVar: 'MODE' }],
      },
    ];
    const { agent, agentPromise } =
      await bootCoreSettingsAgent(untrustedSettings);
    try {
      vi.mocked(ExtensionManager).mockClear();
      vi.mocked(updateSetting).mockClear();

      await expect(
        agent.extMethod('qwen/settings/setExtensionSetting', {
          extensionId: 'primary-ext',
          settingKey: 'MODE',
          value: 'workspace-val',
          scope: 'workspace',
          cwd: '/ws-untrusted',
        }),
      ).rejects.toThrow(/not trusted/i);

      expect(ExtensionManager).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceDir: '/ws-untrusted',
          isWorkspaceTrusted: false,
        }),
      );
      expect(updateSetting).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('qwen/settings/setExtensionSetting passes path options for primary extensions too', async () => {
    const primaryOpts = {
      workspaceDir: '/ws-b',
      extensionDir: '/ext/primary',
    };
    mockExtensionManagerState.extensions = [
      {
        id: 'primary-ext',
        name: 'primary-ext',
        config: {
          name: 'primary-ext',
          version: '1.0.0',
          settings: [{ name: 'Mode', description: 'Mode', envVar: 'MODE' }],
        },
        settings: [{ name: 'Mode', description: 'Mode', envVar: 'MODE' }],
      },
    ];
    mockExtensionManagerState.getExtensionSettingsPathOptions
      .mockReturnValueOnce(primaryOpts)
      .mockReturnValueOnce(primaryOpts);
    const { agent, agentPromise } =
      await bootCoreSettingsAgent(makeCoreSettings());
    try {
      vi.mocked(updateSetting).mockClear();

      await agent.extMethod('qwen/settings/setExtensionSetting', {
        extensionId: 'primary-ext',
        settingKey: 'MODE',
        value: 'val',
        scope: 'workspace',
        cwd: '/ws-b',
      });

      expect(updateSetting).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'primary-ext' }),
        'primary-ext',
        'MODE',
        expect.any(Function),
        'workspace',
        primaryOpts,
      );
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('qwen/permissions/setRules validates scope and ruleType', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/permissions/setRules', {
        scope: 'global',
        ruleType: 'allow',
        rules: [],
      }),
    ).rejects.toThrowError(/scope must be/);
    await expect(
      agent.extMethod('qwen/permissions/setRules', {
        scope: 'user',
        ruleType: 'maybe',
        rules: [],
      }),
    ).rejects.toThrowError(/ruleType must be/);
    await expect(
      agent.extMethod('qwen/permissions/setRules', {
        scope: 'user',
        ruleType: 'allow',
      }),
    ).rejects.toThrowError(/rules must be an array/);
    await expect(
      agent.extMethod('qwen/permissions/setRules', {
        scope: 'user',
        ruleType: 'allow',
        rules: 'ShellTool(git status)',
      }),
    ).rejects.toThrowError(/rules must be an array/);
    await expect(
      agent.extMethod('qwen/permissions/setRules', {
        scope: 'user',
        ruleType: 'allow',
        rules: [''],
      }),
    ).rejects.toThrowError(/non-empty strings/);
    expect(settings.setValue).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/permissions/setRules rejects new malformed permission rules', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/permissions/setRules', {
        scope: 'user',
        ruleType: 'allow',
        rules: ['ShellTool(git status'],
      }),
    ).rejects.toThrowError(/Malformed permission rule/);
    expect(settings.setValue).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/permissions/setRules rejects oversized permission rule lists', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/permissions/setRules', {
        scope: 'user',
        ruleType: 'allow',
        rules: Array.from(
          { length: MAX_PERMISSION_RULES_COUNT + 1 },
          (_, index) => `ShellTool(echo ${index})`,
        ),
      }),
    ).rejects.toThrowError(
      `rules array exceeds ${MAX_PERMISSION_RULES_COUNT} entries`,
    );
    expect(settings.setValue).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/permissions/setRules rejects oversized permission rule strings', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/permissions/setRules', {
        scope: 'user',
        ruleType: 'allow',
        rules: [`ShellTool(${'x'.repeat(MAX_PERMISSION_RULE_LENGTH + 1)})`],
      }),
    ).rejects.toThrowError(
      `rule exceeds ${MAX_PERMISSION_RULE_LENGTH}-character limit`,
    );
    expect(settings.setValue).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/permissions/setRules preserves already-stored malformed permission rules', async () => {
    const settings = makeCoreSettings();
    settings.setValue(SettingScope.User, 'permissions.allow', [
      'ShellTool(git status',
    ]);
    vi.mocked(settings.setValue).mockClear();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await agent.extMethod('qwen/permissions/setRules', {
      scope: 'user',
      ruleType: 'allow',
      rules: ['ShellTool(git status', 'ShellTool(npm test)'],
    });

    expect(settings.setValue).toHaveBeenCalledWith(
      'User',
      'permissions.allow',
      ['ShellTool(git status', 'ShellTool(npm test)'],
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/permissions/setRules persists normalized rules for the requested scope', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const result = await agent.extMethod('qwen/permissions/setRules', {
      scope: 'user',
      ruleType: 'allow',
      rules: ['ShellTool(git status)'],
    });

    expect(settings.setValue).toHaveBeenCalledWith(
      'User',
      'permissions.allow',
      ['ShellTool(git status)'],
    );
    expect(result).toMatchObject({
      user: expect.anything(),
      workspace: expect.anything(),
      merged: expect.anything(),
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/permissions/setRules syncs live permission managers after replacement', async () => {
    const settings = makeCoreSettings();
    settings.setValue(SettingScope.User, 'permissions.allow', [
      'ShellTool(git status)',
      'ShellTool(git diff)',
    ]);
    vi.mocked(settings.setValue).mockClear();
    const addPersistentRule = vi.fn();
    const removePersistentRule = vi.fn();
    const permissionManager = {
      addPersistentRule,
      removePersistentRule,
    };
    const innerConfig = await setupSessionMocks('test-session-id');
    (
      innerConfig as ReturnType<typeof makeInnerConfig> & {
        getPermissionManager: () => typeof permissionManager;
      }
    ).getPermissionManager = vi.fn(() => permissionManager);
    vi.mocked(loadSettings).mockReturnValue(settings);
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await agent.extMethod('qwen/permissions/setRules', {
      scope: 'user',
      ruleType: 'allow',
      rules: ['ShellTool(git diff)', 'ShellTool(npm test)'],
    });

    expect(removePersistentRule).toHaveBeenCalledWith(
      'ShellTool(git status)',
      'allow',
    );
    expect(removePersistentRule).not.toHaveBeenCalledWith(
      'ShellTool(git diff)',
      'allow',
    );
    expect(addPersistentRule).toHaveBeenCalledWith(
      'ShellTool(npm test)',
      'allow',
    );
    expect(addPersistentRule).not.toHaveBeenCalledWith(
      'ShellTool(git diff)',
      'allow',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });
});
