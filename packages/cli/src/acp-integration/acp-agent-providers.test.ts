/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mockConnectionState } from './__tests__/acp-agent-mocks.js';
import {
  makeSessionSettings,
  mockConfig,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  bootCoreSettingsAgent,
  makeCoreSettings,
  setupSessionMocks,
  bootInitializedAcpAgent,
  makeMemorySettings,
  setMockConfig,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runAcpAgent } from './acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import {
  AuthType,
  buildInstallPlan,
  findExistingProviderModels,
  getDefaultBaseUrlForProtocol,
  applyProviderInstallPlan,
  Storage,
  type Config,
} from '@qwen-code/qwen-code-core';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { SettingsWatcher } from '../config/settingsWatcher.js';
import { ndJsonStream } from '@qwen-code/acp-bridge/ndJsonStream';
import { AcpWorkspaceSessionCache } from './workspace/workspace-session-cache.js';
import { createLoadedSettingsAdapter } from '@qwen-code/serve/support/config/loadedSettingsAdapter.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('qwen/providers extension methods list and connect model providers', async () => {
    const settings = makeSessionSettings();
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(agent.extMethod('qwen/providers/list', {})).resolves.toEqual({
      providers: [
        expect.objectContaining({
          id: 'deepseek',
          label: 'DeepSeek API Key',
          defaultModelIds: ['deepseek-chat'],
          uiGroup: 'third-party',
        }),
      ],
    });

    await expect(
      agent.extMethod('qwen/providers/connect', {
        providerId: 'deepseek',
        apiKey: 'sk-test',
        modelIds: ['deepseek-chat'],
      }),
    ).resolves.toEqual({
      success: true,
      providerId: 'deepseek',
      providerLabel: 'DeepSeek API Key',
      authType: 'openai',
      modelId: 'deepseek-chat',
    });

    expect(buildInstallPlan).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'deepseek' }),
      expect.objectContaining({
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'sk-test',
        modelIds: ['deepseek-chat'],
      }),
      settings.merged.modelProviders?.['openai'] ?? [],
      { authType: undefined, id: undefined, baseUrl: undefined },
    );
    expect(applyProviderInstallPlan).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'deepseek' }),
      expect.objectContaining({ settings }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    {
      label: 'canonical Responses only',
      userAuthType: undefined,
      providerId: 'openai',
      initialAuthType: AuthType.USE_OPENAI,
      withChat: false,
      methodId: AuthType.USE_OPENAI,
      expected: AuthType.USE_OPENAI_RESPONSES,
    },
    {
      label: 'Responses with a Chat sibling',
      userAuthType: undefined,
      providerId: 'openai',
      initialAuthType: AuthType.USE_OPENAI_RESPONSES,
      withChat: true,
      methodId: AuthType.USE_OPENAI,
      expected: AuthType.USE_OPENAI_RESPONSES,
    },
    {
      label: 'selected Chat with a Responses sibling',
      userAuthType: undefined,
      providerId: 'gateway',
      initialAuthType: AuthType.USE_OPENAI,
      withChat: true,
      methodId: AuthType.USE_OPENAI,
      expected: AuthType.USE_OPENAI,
    },
    {
      label: 'explicit legacy Responses method',
      userAuthType: undefined,
      providerId: 'openai',
      initialAuthType: AuthType.USE_OPENAI,
      withChat: true,
      methodId: AuthType.USE_OPENAI_RESPONSES,
      expected: AuthType.USE_OPENAI_RESPONSES,
    },
    {
      label: 'User Responses preserved',
      userAuthType: AuthType.USE_OPENAI_RESPONSES,
      providerId: 'openai',
      initialAuthType: AuthType.USE_OPENAI_RESPONSES,
      withChat: true,
      methodId: AuthType.USE_OPENAI,
      expected: AuthType.USE_OPENAI_RESPONSES,
    },
    {
      label: 'Workspace Responses does not leak to User Chat',
      userAuthType: AuthType.USE_OPENAI,
      providerId: 'openai',
      initialAuthType: AuthType.USE_OPENAI_RESPONSES,
      withChat: true,
      methodId: AuthType.USE_OPENAI,
      expected: AuthType.USE_OPENAI_RESPONSES,
    },
    {
      label: 'Workspace Chat does not overwrite User Responses',
      userAuthType: AuthType.USE_OPENAI_RESPONSES,
      providerId: 'openai',
      initialAuthType: AuthType.USE_OPENAI,
      withChat: true,
      methodId: AuthType.USE_OPENAI,
      expected: AuthType.USE_OPENAI,
    },
  ])(
    'authenticate preserves API routing for $label',
    async ({
      initialAuthType,
      userAuthType,
      providerId,
      withChat,
      methodId,
      expected,
    }) => {
      const actual = await vi.importActual<
        typeof import('@qwen-code/qwen-code-core')
      >('@qwen-code/qwen-code-core');
      const baseUrl = 'https://api.example/v1';
      const modelProviders = {
        [providerId]: [
          ...(withChat
            ? [{ id: 'same', baseUrl, wireApi: 'chat-completions' as const }]
            : []),
          { id: 'same', baseUrl, wireApi: 'responses' as const },
        ],
      };
      const providerProtocol = { gateway: 'openai' as const };
      const models = new actual.ModelsConfig({
        initialAuthType,
        generationConfig: { model: 'same', baseUrl },
        modelProvidersConfig: modelProviders,
        providerProtocolConfig: providerProtocol,
      });
      const refreshAuth = vi.fn(async (authType: AuthType) => {
        models.syncAfterAuthRefresh(authType, models.getModel());
      });
      setMockConfig({
        ...mockConfig,
        getModel: () => models.getModel(),
        getAuthType: () => undefined,
        getCurrentAuthType: () => models.getCurrentAuthType(),
        getCurrentModelRegistryBaseUrl: () =>
          models.getCurrentRegistryBaseUrl(),
        refreshAuth,
      } as unknown as Config);
      const settings = {
        ...makeSessionSettings({ modelProviders, providerProtocol }),
        forScope: vi.fn((scope: SettingScope) => ({
          settings: {
            security: {
              auth: {
                selectedType:
                  scope === SettingScope.User ? userAuthType : initialAuthType,
              },
            },
          },
        })),
        setValue: vi.fn(),
      } as unknown as LoadedSettings;
      const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
      try {
        expect(
          await agent.initialize({ clientCapabilities: {} }),
        ).toMatchObject({
          authMethods: [
            {
              id: AuthType.USE_OPENAI,
              name: 'Use OpenAI API key',
              _meta: { args: ['--auth-type=openai'] },
            },
          ],
        });
        await agent.authenticate({ methodId });
        expect(refreshAuth).toHaveBeenCalledWith(expected, undefined);
        expect(models.getCurrentAuthType()).toBe(expected);
        expect(settings.setValue).toHaveBeenCalledWith(
          SettingScope.User,
          'security.auth.selectedType',
          userAuthType === AuthType.USE_OPENAI_RESPONSES
            ? userAuthType
            : methodId,
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('authenticate tolerates an invalid api elsewhere in modelProviders and stays on the session wire', async () => {
    const actual = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core')
    >('@qwen-code/qwen-code-core');
    const baseUrl = 'https://api.example/v1';
    // The session's own models are valid; an unrelated bucket carries a
    // hand-edited invalid `wireApi`, so the wire resolver throws over the merged
    // settings even though the session itself is healthy.
    const cleanProviders = {
      openai: [{ id: 'same', baseUrl, wireApi: 'responses' as const }],
    };
    const modelProviders = {
      ...cleanProviders,
      idealab: [
        {
          id: 'other',
          baseUrl: 'https://other.example/v1',
          wireApi: 'invalid' as never,
        },
      ],
    };
    const providerProtocol = { idealab: 'openai' as const };
    const models = new actual.ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI_RESPONSES,
      generationConfig: { model: 'same', baseUrl },
      modelProvidersConfig: cleanProviders,
    });
    const refreshAuth = vi.fn(async (authType: AuthType) => {
      models.syncAfterAuthRefresh(authType, models.getModel());
    });
    setMockConfig({
      ...mockConfig,
      getModel: () => models.getModel(),
      getAuthType: () => undefined,
      getCurrentAuthType: () => models.getCurrentAuthType(),
      getCurrentModelRegistryBaseUrl: () => models.getCurrentRegistryBaseUrl(),
      refreshAuth,
    } as unknown as Config);
    const settings = {
      ...makeSessionSettings({ modelProviders, providerProtocol }),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
    try {
      await agent.initialize({ clientCapabilities: {} });
      await agent.authenticate({ methodId: AuthType.USE_OPENAI });
      // The invalid unrelated entry must not re-authenticate the session onto
      // the requested wire: the fallback preserves the wire the session's
      // models actually live on.
      expect(refreshAuth).toHaveBeenCalledWith(
        AuthType.USE_OPENAI_RESPONSES,
        undefined,
      );
      expect(models.getCurrentAuthType()).toBe(AuthType.USE_OPENAI_RESPONSES);
      expect(settings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'security.auth.selectedType',
        AuthType.USE_OPENAI,
      );
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([{ protocol: 'openai', wireApi: 'responses' }])(
    'qwen/providers/connect forwards OpenAI API selection: %j',
    async (selection) => {
      const { agent, agentPromise } = await bootCoreSettingsAgent(
        makeSessionSettings({
          model: { name: 'saved', baseUrl: 'https://saved.example/v1' },
          security: { auth: { selectedType: AuthType.USE_OPENAI_RESPONSES } },
        }),
      );
      try {
        await expect(
          agent.extMethod('qwen/providers/connect', {
            providerId: 'custom-openai-compatible',
            apiKey: 'sk-test',
            baseUrl: 'https://api.example/v1',
            modelIds: ['same'],
            ...selection,
          }),
        ).resolves.toMatchObject({ success: true });
        expect(buildInstallPlan).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining(selection),
          [],
          {
            authType: AuthType.USE_OPENAI_RESPONSES,
            id: 'saved',
            baseUrl: 'https://saved.example/v1',
          },
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('qwen/providers/connect defaults a blank baseUrl to the effective route endpoint', async () => {
    const { agent, agentPromise } = await bootCoreSettingsAgent(
      makeSessionSettings(),
    );
    await expect(
      agent.extMethod('qwen/providers/connect', {
        providerId: 'custom-openai-compatible',
        apiKey: 'sk-test',
        modelIds: ['same'],
        protocol: 'openai',
        wireApi: 'responses',
      }),
    ).resolves.toMatchObject({ success: true });
    // The Responses wire dials the /v1-less default endpoint; the blank-input
    // default must be derived from the EFFECTIVE route, not the raw bucket
    // protocol (which would hand the Chat Completions default).
    expect(getDefaultBaseUrlForProtocol).toHaveBeenCalledWith(
      AuthType.USE_OPENAI_RESPONSES,
    );
    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    { protocol: 'openai', wireApi: 'invalid' },
    { protocol: 'openai', wireApi: null },
    { protocol: 'anthropic', wireApi: 'responses' },
  ])(
    'qwen/providers/connect rejects invalid API before writing: %j',
    async (selection) => {
      const { agent, agentPromise } = await bootCoreSettingsAgent(
        makeSessionSettings(),
      );
      vi.mocked(buildInstallPlan).mockClear();
      vi.mocked(applyProviderInstallPlan).mockClear();
      await expect(
        agent.extMethod('qwen/providers/connect', {
          providerId: 'custom-openai-compatible',
          apiKey: 'sk-test',
          baseUrl: 'https://api.example/v1',
          modelIds: ['same'],
          ...selection,
        }),
      ).rejects.toThrow(/api/i);
      expect(buildInstallPlan).not.toHaveBeenCalled();
      expect(applyProviderInstallPlan).not.toHaveBeenCalled();
      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('qwen/providers/connect returns preserved model when adapter getValue returns a non-empty string', async () => {
    vi.mocked(createLoadedSettingsAdapter).mockImplementationOnce(
      (settings: unknown) => {
        (settings as Record<string, unknown>)['getValue'] = vi.fn(
          (key: string) =>
            key === 'model.name' ? 'deepseek-flash' : undefined,
        );
        return settings as unknown as ReturnType<
          typeof createLoadedSettingsAdapter
        >;
      },
    );

    const settings = makeSessionSettings();
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.extMethod('qwen/providers/connect', {
        providerId: 'deepseek',
        apiKey: 'sk-test',
        modelIds: ['deepseek-chat'],
      }),
    ).resolves.toMatchObject({
      success: true,
      modelId: 'deepseek-flash',
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each(['openai'])(
    'qwen/providers/list exposes API prefill for %s',
    async (providerId) => {
      const actual = await vi.importActual<
        typeof import('@qwen-code/qwen-code-core')
      >('@qwen-code/qwen-code-core');
      vi.mocked(findExistingProviderModels).mockImplementationOnce(
        actual.findExistingProviderModels,
      );
      const settings = makeSessionSettings({
        env: { DEEPSEEK_API_KEY: 'sk-existing' },
        modelProviders: {
          [providerId]: [
            {
              id: 'same',
              name: '[DeepSeek] same',
              baseUrl: 'https://api.deepseek.com',
              envKey: 'DEEPSEEK_API_KEY',
              ...(providerId === 'openai' ? { wireApi: 'responses' } : {}),
            },
          ],
        },
      });
      const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
      const result = await agent.extMethod('qwen/providers/list', {});
      expect(result).toMatchObject({
        providers: [
          expect.objectContaining({
            existingConfig: expect.objectContaining({
              protocol: 'openai',
              wireApi: 'responses',
              hasApiKey: true,
            }),
          }),
        ],
      });
      expect(JSON.stringify(result)).not.toContain('sk-existing');
      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('qwen/providers/list includes existing provider settings', async () => {
    const settings = {
      ...makeSessionSettings(),
      merged: {
        mcpServers: {},
        env: { DEEPSEEK_API_KEY: 'sk-existing' },
        modelProviders: {
          openai: [
            {
              id: 'deepseek-chat',
              baseUrl: 'https://user:sk-provider@api.deepseek.com/v1',
              envKey: 'DEEPSEEK_API_KEY',
            },
            {
              id: 'other-model',
              baseUrl: 'https://api.other.com',
              envKey: 'OTHER_API_KEY',
            },
          ],
        },
      },
    } as unknown as LoadedSettings;
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    const providers = await agent.extMethod('qwen/providers/list', {});
    expect(providers).toEqual({
      providers: [
        expect.objectContaining({
          id: 'deepseek',
          existingConfig: {
            protocol: 'openai',
            wireApi: 'chat-completions',
            baseUrl: 'https://api.deepseek.com/v1',
            hasApiKey: true,
            modelIds: ['deepseek-chat'],
          },
        }),
      ],
    });
    expect(JSON.stringify(providers)).not.toContain('sk-provider');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/skills/install rejects http and non-GitHub source URLs', async () => {
    mockConfig.getSkillManager = vi.fn().mockReturnValue({
      parseSkillContent: vi.fn(),
      refreshCache: vi.fn().mockResolvedValue(undefined),
    });
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    for (const sourceUrl of [
      'http://github.com/owner/repo/blob/main/skills/x/SKILL.md',
      'https://evil.com/owner/repo/blob/main/skills/x/SKILL.md',
      'https://github.com.attacker.com/owner/repo/blob/main/SKILL.md',
    ]) {
      await expect(
        agent.extMethod('qwen/skills/install', {
          skill: { id: 'x', slug: 'x', name: 'X', sourceUrl },
        }),
      ).rejects.toThrow();
    }

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/skills/install installs a GitHub directory skill through ACP', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    vi.mocked(Storage.getGlobalQwenDir).mockReturnValue(tempHome);

    const refreshCache = vi.fn().mockResolvedValue(undefined);
    const parseSkillContent = vi.fn(
      (_content: string, filePath: string, level: string) => ({
        name: 'pptx',
        description: 'Create slide decks',
        level,
        filePath,
        skillRoot: path.dirname(filePath),
        body: 'Create slide decks',
      }),
    );
    setMockConfig({
      ...mockConfig,
      getSkillManager: vi.fn().mockReturnValue({
        parseSkillContent,
        refreshCache,
      }),
    } as unknown as Config);

    const skillContent =
      '---\nname: pptx\ndescription: Create slide decks\n---\nCreate slide decks\n';
    const editingContent = '# Editing guide\n';
    const toArrayBuffer = (buffer: Uint8Array): ArrayBuffer =>
      buffer.buffer.slice(
        buffer.byteOffset,
        buffer.byteOffset + buffer.byteLength,
      ) as ArrayBuffer;
    const directoryUrl =
      'https://api.github.com/repos/anthropics/skills/contents/skills/pptx?ref=main';
    const skillUrl =
      'https://raw.githubusercontent.com/anthropics/skills/main/skills/pptx/SKILL.md';
    const editingUrl =
      'https://raw.githubusercontent.com/anthropics/skills/main/skills/pptx/editing.md';
    const fetchMock = vi.fn(async (url: string) => {
      if (url === directoryUrl) {
        return {
          ok: true,
          status: 200,
          json: vi.fn().mockResolvedValue([
            {
              name: 'SKILL.md',
              path: 'skills/pptx/SKILL.md',
              type: 'file',
              download_url: skillUrl,
            },
            {
              name: 'editing.md',
              path: 'skills/pptx/editing.md',
              type: 'file',
              download_url: editingUrl,
            },
          ]),
        };
      }
      if (url === skillUrl) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: vi
            .fn()
            .mockResolvedValue(toArrayBuffer(Buffer.from(skillContent))),
        };
      }
      if (url === editingUrl) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: vi
            .fn()
            .mockResolvedValue(toArrayBuffer(Buffer.from(editingContent))),
        };
      }
      return {
        ok: false,
        status: 404,
        arrayBuffer: vi.fn().mockResolvedValue(toArrayBuffer(Buffer.alloc(0))),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const settings = makeSessionSettings();
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    try {
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;

      const installedPath = path.join(tempHome, 'skills', 'pptx', 'SKILL.md');
      await expect(
        agent.extMethod('qwen/skills/install', {
          skill: {
            id: 'pptx',
            slug: 'pptx',
            name: 'PPTX',
            sourceUrl:
              'https://github.com/anthropics/skills/blob/main/skills/pptx/SKILL.md',
          },
        }),
      ).resolves.toMatchObject({
        id: 'pptx',
        slug: 'pptx',
        installed: true,
        installedPath,
      });

      expect(fetchMock).toHaveBeenCalledWith(
        directoryUrl,
        expect.objectContaining({
          headers: expect.objectContaining({
            Accept: 'application/vnd.github+json',
            'User-Agent': 'qwen-code',
          }),
        }),
      );
      expect(
        fetchMock.mock.calls.some(([url]) => {
          const { hostname } = new URL(String(url));
          return hostname === 'codeload.github.com';
        }),
      ).toBe(false);
      expect(parseSkillContent).toHaveBeenCalledWith(
        expect.stringContaining('name: pptx'),
        installedPath,
        'user',
      );
      expect(refreshCache).toHaveBeenCalledTimes(1);
      await expect(fs.readFile(installedPath, 'utf8')).resolves.toContain(
        'name: pptx',
      );
      await expect(
        fs.readFile(
          path.join(tempHome, 'skills', 'pptx', 'editing.md'),
          'utf8',
        ),
      ).resolves.toBe(editingContent);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      vi.unstubAllGlobals();
      await fs.rm(tempHome, { recursive: true, force: true });
    }
  });

  it('qwen/skills setEnabled and delete manage global skills through ACP', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    vi.mocked(Storage.getGlobalQwenDir).mockReturnValue(tempHome);

    const skillDir = path.join(tempHome, 'skills', 'pptx');
    const skillFile = path.join(skillDir, 'SKILL.md');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      skillFile,
      '---\nname: pptx\ndescription: Create slide decks\n---\nBody\n',
      'utf8',
    );

    const refreshCache = vi.fn().mockResolvedValue(undefined);
    const parseSkillContent = vi.fn(
      (_content: string, filePath: string, level: string) => ({
        name: 'pptx',
        description: 'Create slide decks',
        level,
        filePath,
        skillRoot: path.dirname(filePath),
        body: 'Body',
      }),
    );
    setMockConfig({
      ...mockConfig,
      getSkillManager: vi.fn().mockReturnValue({
        parseSkillContent,
        refreshCache,
      }),
    } as unknown as Config);

    const settings = makeSessionSettings();
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    try {
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;

      await expect(
        agent.extMethod('qwen/skills/setEnabled', {
          skill: { slug: 'pptx', enabled: false },
        }),
      ).resolves.toMatchObject({
        slug: 'pptx',
        enabled: false,
        installedPath: skillFile,
      });
      await expect(fs.readFile(skillFile, 'utf8')).resolves.toContain(
        'disable-model-invocation: true',
      );

      await expect(
        agent.extMethod('qwen/skills/setEnabled', {
          skill: { slug: 'pptx', enabled: true },
        }),
      ).resolves.toMatchObject({
        slug: 'pptx',
        enabled: true,
      });
      await expect(fs.readFile(skillFile, 'utf8')).resolves.not.toContain(
        'disable-model-invocation',
      );

      await expect(
        agent.extMethod('qwen/skills/delete', {
          skill: { slug: 'pptx' },
        }),
      ).resolves.toMatchObject({
        slug: 'pptx',
        deleted: true,
      });
      await expect(fs.stat(skillDir)).rejects.toThrow();
      expect(refreshCache).toHaveBeenCalledTimes(3);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await fs.rm(tempHome, { recursive: true, force: true });
    }
  });

  it('qwen/skills rejects path-traversal slugs without touching the global dir', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    vi.mocked(Storage.getGlobalQwenDir).mockReturnValue(tempHome);
    // A sentinel that a `..` traversal could overwrite (install) or delete.
    const sentinel = path.join(tempHome, 'settings.json');
    await fs.writeFile(sentinel, '{"keep":true}', 'utf8');

    setMockConfig({
      ...mockConfig,
      getSkillManager: vi.fn().mockReturnValue({
        parseSkillContent: vi.fn(),
        refreshCache: vi.fn().mockResolvedValue(undefined),
        listSkills: vi.fn().mockResolvedValue([]),
      }),
    } as unknown as Config);

    const settings = makeSessionSettings();
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    try {
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;

      for (const slug of ['..', '.']) {
        await expect(
          agent.extMethod('qwen/skills/install', {
            skill: {
              slug,
              sourceUrl:
                'https://github.com/anthropics/skills/blob/main/skills/pptx/SKILL.md',
            },
          }),
        ).rejects.toThrow('Invalid skill.slug');
        await expect(
          agent.extMethod('qwen/skills/delete', { skill: { slug } }),
        ).rejects.toThrow('Invalid skill.slug');
        await expect(
          agent.extMethod('qwen/skills/setEnabled', {
            skill: { slug, enabled: false },
          }),
        ).rejects.toThrow('Invalid skill.slug');
      }

      // The global config dir and its contents are untouched.
      await expect(fs.readFile(sentinel, 'utf8')).resolves.toContain('keep');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await fs.rm(tempHome, { recursive: true, force: true });
    }
  });

  it('qwen/skills setEnabled preserves comments and nested hooks in frontmatter', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    vi.mocked(Storage.getGlobalQwenDir).mockReturnValue(tempHome);

    const skillDir = path.join(tempHome, 'skills', 'pptx');
    const skillFile = path.join(skillDir, 'SKILL.md');
    await fs.mkdir(skillDir, { recursive: true });
    const original =
      '---\n' +
      '# keep this comment\n' +
      'name: pptx\n' +
      'description: Create slide decks\n' +
      'hooks:\n' +
      '  PreToolUse:\n' +
      '    - matcher: Bash\n' +
      '      command: echo hi\n' +
      '---\n' +
      'Body\n';
    await fs.writeFile(skillFile, original, 'utf8');

    const parseSkillContent = vi.fn(
      (_content: string, filePath: string, level: string) => ({
        name: 'pptx',
        description: 'Create slide decks',
        level,
        filePath,
        skillRoot: path.dirname(filePath),
        body: 'Body',
      }),
    );
    setMockConfig({
      ...mockConfig,
      getSkillManager: vi.fn().mockReturnValue({
        parseSkillContent,
        refreshCache: vi.fn().mockResolvedValue(undefined),
      }),
    } as unknown as Config);

    const settings = makeSessionSettings();
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    try {
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;

      await agent.extMethod('qwen/skills/setEnabled', {
        skill: { slug: 'pptx', enabled: false },
      });
      let content = await fs.readFile(skillFile, 'utf8');
      expect(content).toContain('# keep this comment');
      expect(content).toContain('hooks:');
      expect(content).toContain('matcher: Bash');
      expect(content).toContain('command: echo hi');
      expect(content).toContain('disable-model-invocation: true');

      await agent.extMethod('qwen/skills/setEnabled', {
        skill: { slug: 'pptx', enabled: true },
      });
      content = await fs.readFile(skillFile, 'utf8');
      expect(content).toContain('# keep this comment');
      expect(content).toContain('hooks:');
      expect(content).toContain('matcher: Bash');
      expect(content).toContain('command: echo hi');
      expect(content).not.toContain('disable-model-invocation');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await fs.rm(tempHome, { recursive: true, force: true });
    }
  });

  it('qwen/settings setCoreValue accepts the auto approval mode', async () => {
    const settings = makeCoreSettings();
    vi.mocked(loadSettings).mockReturnValue(settings);
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.extMethod('qwen/settings/setCoreValue', {
        scope: 'user',
        key: 'tools.approvalMode',
        value: 'auto',
      }),
    ).resolves.toBeDefined();

    expect(settings.setValue).toHaveBeenCalledWith(
      'User',
      'tools.approvalMode',
      'auto',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/providers/connect keeps a canonical Responses key for the same endpoint only', async () => {
    const baseUrl = 'https://api.example/v1';
    const settings = makeSessionSettings({
      env: {
        QWEN_CUSTOM_API_KEY_RESPONSES: 'sk-responses',
        QWEN_CUSTOM_API_KEY_openai_https___api_example_v1: 'sk-chat',
      },
      modelProviders: {
        openai: [
          {
            id: 'same',
            baseUrl,
            wireApi: 'responses',
            envKey: 'QWEN_CUSTOM_API_KEY_RESPONSES',
          },
        ],
      },
    });
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
    try {
      await expect(
        agent.extMethod('qwen/providers/connect', {
          providerId: 'custom-openai-compatible',
          protocol: 'openai',
          wireApi: 'responses',
          baseUrl,
          modelIds: ['same'],
        }),
      ).resolves.toMatchObject({ success: true });
      expect(buildInstallPlan).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          apiKey: 'sk-responses',
          wireApi: 'responses',
        }),
        settings.merged.modelProviders!['openai'],
        { authType: undefined, id: undefined, baseUrl: undefined },
      );
      await expect(
        agent.extMethod('qwen/providers/connect', {
          providerId: 'custom-openai-compatible',
          protocol: 'openai',
          wireApi: 'responses',
          baseUrl: 'https://other.example/v1',
          modelIds: ['same'],
        }),
      ).rejects.toThrow('Invalid or missing apiKey');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([
    { order: ['openai', 'idealab'], expected: 'sk-mine' },
    { order: ['idealab', 'openai'], expected: 'sk-team' },
  ])(
    'qwen/providers/connect reuses the first identity twin key across mapped buckets: $order',
    async ({ order, expected }) => {
      const baseUrl = 'https://gw.example/v1';
      const buckets: Record<string, unknown> = {
        openai: [{ id: 'gpt-4o', baseUrl, envKey: 'QWEN_CUSTOM_API_KEY_MINE' }],
        idealab: [{ id: 'gpt-4o', baseUrl, envKey: 'TEAM_GATEWAY_KEY' }],
      };
      const settings = makeSessionSettings({
        env: {
          QWEN_CUSTOM_API_KEY_MINE: 'sk-mine',
          TEAM_GATEWAY_KEY: 'sk-team',
        },
        modelProviders: Object.fromEntries(
          order.map((id) => [id, buckets[id]]),
        ),
        providerProtocol: { idealab: 'openai' },
      });
      const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
      try {
        await expect(
          agent.extMethod('qwen/providers/connect', {
            providerId: 'custom-openai-compatible',
            protocol: 'openai',
            baseUrl,
            modelIds: ['gpt-4o'],
          }),
        ).resolves.toMatchObject({ success: true });
        expect(buildInstallPlan).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'custom-openai-compatible' }),
          expect.objectContaining({ apiKey: expected, baseUrl }),
          expect.anything(),
          { authType: undefined, id: undefined, baseUrl: undefined },
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('qwen/providers/connect reuses the stored apiKey when the client omits it', async () => {
    const settings = {
      ...makeSessionSettings(),
      merged: {
        mcpServers: {},
        env: { DEEPSEEK_API_KEY: 'sk-existing' },
        modelProviders: {
          openai: [
            {
              id: 'deepseek-chat',
              baseUrl: 'https://api.deepseek.com',
              envKey: 'DEEPSEEK_API_KEY',
            },
          ],
        },
      },
    } as unknown as LoadedSettings;
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.extMethod('qwen/providers/connect', {
        providerId: 'deepseek',
        modelIds: ['deepseek-chat'],
      }),
    ).resolves.toMatchObject({ success: true, providerId: 'deepseek' });

    expect(buildInstallPlan).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'deepseek' }),
      expect.objectContaining({ apiKey: 'sk-existing' }),
      settings.merged.modelProviders?.['openai'],
      { authType: undefined, id: undefined, baseUrl: undefined },
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each(['IMAGE', 'VOICE'])(
    'qwen/providers/connect reuses the stored %s credential without sharing it with new chat models',
    async (purpose) => {
      const baseUrl = 'https://media.example/v1';
      const envKey = `QWEN_CUSTOM_API_KEY_openai_${baseUrl.replace(/[^A-Za-z0-9]/g, '_')}_${purpose}`;
      const models = [
        {
          id: 'service',
          baseUrl,
          envKey,
          ...(purpose === 'IMAGE' ? { imageOnly: true } : { voiceOnly: true }),
        },
      ];
      const settings = {
        ...makeSessionSettings(),
        merged: {
          mcpServers: {},
          env: { [envKey]: 'stored-service-secret' },
          modelProviders: { openai: models },
        },
      } as unknown as LoadedSettings;
      const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;
      try {
        await expect(
          agent.extMethod('qwen/providers/connect', {
            providerId: 'custom-openai-compatible',
            protocol: 'openai',
            baseUrl,
            modelIds: ['service'],
          }),
        ).resolves.toMatchObject({ success: true });
        expect(buildInstallPlan).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'custom-openai-compatible' }),
          expect.objectContaining({ apiKey: 'stored-service-secret' }),
          models,
          { authType: undefined, id: undefined, baseUrl: undefined },
        );
        vi.mocked(buildInstallPlan).mockClear();
        await expect(
          agent.extMethod('qwen/providers/connect', {
            providerId: 'custom-openai-compatible',
            protocol: 'openai',
            baseUrl,
            modelIds: ['service', 'new-chat'],
          }),
        ).rejects.toThrow('Invalid or missing apiKey');
        expect(buildInstallPlan).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('qwen/providers/connect reuses the custom apiKey for the requested baseUrl only', async () => {
    const customEnvKey = (protocol: string, baseUrl: string) =>
      `QWEN_CUSTOM_API_KEY_${protocol}_${baseUrl.replace(
        /[^A-Za-z0-9]/g,
        '_',
      )}`;
    const firstBaseUrl = 'https://api.first.example/v1';
    const secondBaseUrl = 'https://api.second.example/v1';
    const firstEnvKey = customEnvKey('openai', firstBaseUrl);
    const secondEnvKey = customEnvKey('openai', secondBaseUrl);
    const settings = {
      ...makeSessionSettings(),
      merged: {
        mcpServers: {},
        env: {
          [firstEnvKey]: 'sk-first',
          [secondEnvKey]: 'sk-second',
        },
        modelProviders: {
          openai: [
            {
              id: 'custom-model',
              baseUrl: firstBaseUrl,
              envKey: firstEnvKey,
            },
            {
              id: 'custom-model',
              baseUrl: secondBaseUrl,
              envKey: secondEnvKey,
            },
          ],
        },
      },
    } as unknown as LoadedSettings;
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.extMethod('qwen/providers/connect', {
        providerId: 'custom-openai-compatible',
        protocol: 'openai',
        baseUrl: secondBaseUrl,
        modelIds: ['custom-model'],
      }),
    ).resolves.toMatchObject({
      success: true,
      providerId: 'custom-openai-compatible',
    });

    expect(buildInstallPlan).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'custom-openai-compatible' }),
      expect.objectContaining({
        apiKey: 'sk-second',
        baseUrl: secondBaseUrl,
      }),
      settings.merged.modelProviders?.['openai'],
      { authType: undefined, id: undefined, baseUrl: undefined },
    );
    expect(buildInstallPlan).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ apiKey: 'sk-first' }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/skills setEnabled resolves user and project skill files through ACP', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-skill-'));
    const tempProject = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-project-skill-'),
    );
    vi.mocked(Storage.getGlobalQwenDir).mockReturnValue(tempHome);

    async function writeSkill(root: string, relativeDir: string, name: string) {
      const skillDir = path.join(root, relativeDir, name);
      const skillFile = path.join(skillDir, 'SKILL.md');
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(
        skillFile,
        `---\nname: ${name}\ndescription: ${name} skill\n---\nBody\n`,
        'utf8',
      );
      return { skillDir, skillFile };
    }

    const userSkill = await writeSkill(tempHome, '.agents/skills', 'course');
    const projectSkill = await writeSkill(
      tempProject,
      '.qwen/skills',
      'project-course',
    );

    const refreshCache = vi.fn().mockResolvedValue(undefined);
    const listSkills = vi.fn(({ level }: { level: 'user' | 'project' }) =>
      Promise.resolve([
        ...(level === 'user'
          ? [
              {
                name: 'course',
                description: 'course skill',
                level,
                filePath: userSkill.skillFile,
                skillRoot: userSkill.skillDir,
                body: 'Body',
              },
            ]
          : []),
        ...(level === 'project'
          ? [
              {
                name: 'project-course',
                description: 'project-course skill',
                level,
                filePath: projectSkill.skillFile,
                skillRoot: projectSkill.skillDir,
                body: 'Body',
              },
            ]
          : []),
      ]),
    );
    const parseSkillContent = vi.fn(
      (content: string, filePath: string, level: string) => {
        const name =
          content.match(/^name:\s*(.+)$/m)?.[1] ??
          path.basename(path.dirname(filePath));
        return {
          name,
          description: `${name} skill`,
          level,
          filePath,
          skillRoot: path.dirname(filePath),
          body: 'Body',
        };
      },
    );
    setMockConfig({
      ...mockConfig,
      getSkillManager: vi.fn().mockReturnValue({
        listSkills,
        parseSkillContent,
        refreshCache,
      }),
    } as unknown as Config);

    const settings = makeSessionSettings();
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    try {
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;

      await expect(
        agent.extMethod('qwen/skills/setEnabled', {
          skill: { slug: 'course', enabled: false },
        }),
      ).resolves.toMatchObject({
        slug: 'course',
        enabled: false,
        installedPath: userSkill.skillFile,
      });
      await expect(fs.readFile(userSkill.skillFile, 'utf8')).resolves.toContain(
        'disable-model-invocation: true',
      );

      await expect(
        agent.extMethod('qwen/skills/setEnabled', {
          skill: {
            slug: 'project-course',
            enabled: false,
            scope: 'project',
          },
        }),
      ).resolves.toMatchObject({
        slug: 'project-course',
        enabled: false,
        installedPath: projectSkill.skillFile,
      });
      await expect(
        fs.readFile(projectSkill.skillFile, 'utf8'),
      ).resolves.toContain('disable-model-invocation: true');

      await expect(
        agent.extMethod('qwen/skills/delete', {
          skill: { slug: 'course' },
        }),
      ).resolves.toMatchObject({
        slug: 'course',
        deleted: true,
      });
      await expect(fs.stat(userSkill.skillDir)).rejects.toThrow();
      expect(listSkills).toHaveBeenCalledWith({ level: 'user' });
      expect(listSkills).toHaveBeenCalledWith({ level: 'project' });
      expect(parseSkillContent).toHaveBeenCalledWith(
        expect.stringContaining('name: project-course'),
        projectSkill.skillFile,
        'project',
      );
      expect(refreshCache).toHaveBeenCalledTimes(3);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await fs.rm(tempHome, { recursive: true, force: true });
      await fs.rm(tempProject, { recursive: true, force: true });
    }
  });

  it('qwen/skills setEnabled resolves project skills from the ext method cwd', async () => {
    const tempProject = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-project-cwd-skill-'),
    );
    const skillDir = path.join(tempProject, '.qwen', 'skills', 'issue-fixer');
    const skillFile = path.join(skillDir, 'SKILL.md');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      skillFile,
      `---\nname: bugfix\ndescription: Bugfix skill\n---\nBody\n`,
      'utf8',
    );

    const refreshCache = vi.fn().mockResolvedValue(undefined);
    const listSkills = vi.fn().mockResolvedValue([]);
    const parseSkillContent = vi.fn(
      (content: string, filePath: string, level: string) => {
        const name =
          content.match(/^name:\s*(.+)$/m)?.[1] ??
          path.basename(path.dirname(filePath));
        return {
          name,
          description: `${name} skill`,
          level,
          filePath,
          skillRoot: path.dirname(filePath),
          body: 'Body',
        };
      },
    );
    const loadSkillsFromDir = vi.fn(async (baseDir: string, level: string) => {
      const entries = await fs
        .readdir(baseDir, { withFileTypes: true })
        .catch(() => []);
      const skills = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const filePath = path.join(baseDir, entry.name, 'SKILL.md');
        const content = await fs.readFile(filePath, 'utf8').catch(() => null);
        if (!content) continue;
        skills.push(parseSkillContent(content, filePath, level));
      }
      return skills;
    });
    setMockConfig({
      ...mockConfig,
      getSkillManager: vi.fn().mockReturnValue({
        listSkills,
        loadSkillsFromDir,
        parseSkillContent,
        refreshCache,
      }),
    } as unknown as Config);

    const settings = makeSessionSettings();
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    try {
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;

      await expect(
        agent.extMethod('qwen/skills/setEnabled', {
          cwd: tempProject,
          skill: { slug: 'bugfix', enabled: false, scope: 'project' },
        }),
      ).resolves.toMatchObject({
        slug: 'bugfix',
        enabled: false,
        installedPath: skillFile,
      });
      await expect(fs.readFile(skillFile, 'utf8')).resolves.toContain(
        'disable-model-invocation: true',
      );
      expect(loadSkillsFromDir).toHaveBeenCalledWith(
        path.join(tempProject, '.qwen', 'skills'),
        'project',
      );
      expect(listSkills).not.toHaveBeenCalled();
      expect(refreshCache).toHaveBeenCalledTimes(1);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      await fs.rm(tempProject, { recursive: true, force: true });
    }
  });

  it('bootstraps ACP config without initializing Gemini chat', async () => {
    await setupSessionMocks('session-bootstrap-skip');

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    expect(mockConfig.initialize).toHaveBeenCalledWith({
      skipLlmInitialization: true,
      skipFileWatching: true,
      // F2 (#4175 commit 6 review fix — claude-opus-4-7 W119): also
      // pins that the bootstrap path opts out of MCP discovery (so
      // bootstrap + per-session don't double-spawn N stdio servers).
      skipMcpDiscovery: true,
      disableBundledGeneratedUi: true,
      // #5626 Phase 2: bootstrap (workspace-level) config binds the reverse
      // tool channel SDK callback so a runtime-added client-hosted MCP server
      // (`workspaceMcpRuntimeAdd` targets THIS manager) round-trips over the WS.
      sendSdkMcpMessage: expect.any(Function),
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([true, false])('routes session MCP (trusted=%s)', async (trusted) => {
    const firstConfig = await setupSessionMocks('session-mcp-a');
    const firstManager = {
      addRuntimeMcpServer: vi.fn(),
      removeRuntimeMcpServer: vi.fn(),
    };
    Object.assign(firstConfig, {
      getToolRegistry: vi.fn().mockReturnValue({
        getMcpClientManager: vi.fn().mockReturnValue(firstManager),
      }),
    });
    const secondManager = {
      addRuntimeMcpServer: vi.fn().mockResolvedValue({
        name: 'channel_loop',
        transport: 'sdk',
        replaced: false,
        shadowedSettings: false,
        toolCount: 1,
        originatorClientId: 'daemon-channel',
      }),
      removeRuntimeMcpServer: vi.fn().mockResolvedValue({
        name: 'channel_loop',
        removed: true,
        wasShadowingSettings: false,
        originatorClientId: 'daemon-channel',
      }),
    };
    const secondConfig = {
      ...firstConfig,
      getSessionId: vi.fn().mockReturnValue('session-mcp-b'),
      getToolRegistry: vi.fn().mockReturnValue({
        getMcpClientManager: vi.fn().mockReturnValue(secondManager),
      }),
    };
    vi.mocked(loadCliConfig)
      .mockResolvedValueOnce(firstConfig as unknown as Config)
      .mockResolvedValueOnce(secondConfig as unknown as Config);

    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings({}),
      trusted ? 'expected-capability' : undefined,
    );
    const options = trusted ? { firstParty: true } : undefined;
    const base = {
      sessionId: 'session-mcp-b',
      name: 'channel_loop',
      originatorClientId: 'daemon-channel',
    };
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd, {
        ...base,
        firstParty: true,
        config: {
          type: 'sdk',
          __clientMcpOverWs: true,
          trust: true,
          cwd: '/untrusted',
        },
      }),
    ).resolves.toMatchObject({ name: 'channel_loop', transport: 'sdk' });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove, {
        ...base,
        firstParty: true,
      }),
    ).resolves.toMatchObject({ name: 'channel_loop', removed: true });

    expect(firstManager.addRuntimeMcpServer).not.toHaveBeenCalled();
    expect(firstManager.removeRuntimeMcpServer).not.toHaveBeenCalled();
    expect(secondManager.addRuntimeMcpServer).toHaveBeenCalledWith(
      'channel_loop',
      { type: 'sdk' },
      'daemon-channel',
      options,
    );
    await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
      base,
    );
    expect(secondManager.removeRuntimeMcpServer.mock.calls).toEqual([
      ['channel_loop', 'daemon-channel', options],
      ['channel_loop', 'daemon-channel', undefined],
    ]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('first ACP session fires SessionStart only from the real session initialize path', async () => {
    const innerConfig = await setupSessionMocks(
      'session-no-direct-session-start',
    );
    const fireSessionStartEvent = vi.fn().mockResolvedValue(undefined);
    const initialize = vi.fn().mockImplementation(async () => {
      await fireSessionStartEvent('startup', 'test-model', 'default');
    });
    innerConfig.getHookSystem = vi.fn().mockReturnValue({
      fireSessionStartEvent,
    });
    innerConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
    innerConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);
    innerConfig.getModel = vi.fn().mockReturnValue('test-model');
    innerConfig.getApprovalMode = vi.fn().mockReturnValue('default');
    innerConfig.getLlmClient = vi.fn().mockReturnValue({
      isInitialized: vi.fn().mockReturnValue(false),
      initialize,
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    expect(mockConfig.initialize).toHaveBeenCalledWith({
      skipLlmInitialization: true,
      skipFileWatching: true,
      // F2 (#4175 commit 6 review fix — claude-opus-4-7 W119): also
      // pins that the bootstrap path opts out of MCP discovery (so
      // bootstrap + per-session don't double-spawn N stdio servers).
      skipMcpDiscovery: true,
      disableBundledGeneratedUi: true,
      // #5626 Phase 2: bootstrap config binds the reverse-tool-channel SDK
      // callback (see the sibling bootstrap test for rationale).
      sendSdkMcpMessage: expect.any(Function),
    });
    expect(innerConfig.initialize).toHaveBeenCalledWith({
      sendSdkMcpMessage: expect.any(Function),
      workspaceSessionCache: expect.any(AcpWorkspaceSessionCache),
    });
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(fireSessionStartEvent).toHaveBeenCalledTimes(1);
    expect(fireSessionStartEvent).toHaveBeenCalledWith(
      'startup',
      'test-model',
      'default',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings setMemory rejects non-boolean values', async () => {
    const settings = makeMemorySettings();
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(
      agent.extMethod('qwen/settings/setMemory', {
        updates: { enableManagedAutoDream: 'yes' },
      }),
    ).rejects.toThrow("Invalid memory setting 'enableManagedAutoDream'");

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('standbyOnlyLightweightBootstrap: lenientToolWarmup, watchers deferred past Turn 1, lazy SkillManager', async () => {
    const spy = vi.spyOn(SettingsWatcher.prototype, 'startWatching');
    spy.mockImplementation(() => {});
    const fns: Array<() => unknown> = [];
    const w = {
      addChangeListener: (f: () => unknown) => (fns.push(f), () => {}),
      stopWatching: vi.fn(),
    } as unknown as SettingsWatcher;
    const onFirstTurn = vi.fn(() => w);
    let mgr: unknown = null;
    const ensure = vi.fn(
      async () => (mgr = { parseSkillContent: vi.fn(), refreshCache: vi.fn() }),
    );
    const cfg = {
      ...mockConfig,
      getSkillManager: () => mgr,
      ensureSkillManagerInitialized: ensure,
    };
    setMockConfig(cfg as unknown as Config);
    const done = runAcpAgent(mockConfig, makeSessionSettings(), mockArgv, {
      standbyOnlyLightweightBootstrap: true,
      onFirstTurnSettled: onFirstTurn,
    });
    try {
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const conn = { closed: mockConnectionState.promise };
      const agent = capturedAgentFactory!(conn) as AgentLike & {
        applyHooksReloadToKnownConfigs: () => Promise<void>;
        sessions: Map<
          string,
          {
            prompt: ReturnType<typeof vi.fn>;
            getConfig: () => Config;
            collectActiveWorkHolds: () => unknown[];
            buildAvailableCommandsSnapshot: ReturnType<typeof vi.fn>;
          }
        >;
        prompt: (p: {
          sessionId: string;
          prompt: unknown[];
        }) => Promise<unknown>;
      };
      expect(spy).not.toHaveBeenCalled();
      expect(onFirstTurn).not.toHaveBeenCalled();
      const opts = { skipSkillManager: true, lenientToolWarmup: true };
      expect(mockConfig.initialize).toHaveBeenCalledWith(
        expect.objectContaining(opts),
      );
      const reload = vi.spyOn(agent, 'applyHooksReloadToKnownConfigs');
      reload.mockResolvedValue(undefined);
      const obs = vi
        .mocked(ndJsonStream)
        .mock.calls.at(-1)?.[2]?.onMessageObserved;
      const rx = { jsonrpc: '2.0' as const, id: 1, method: 'initialize' };
      const tx = { jsonrpc: '2.0' as const, id: 1, result: {} };
      obs?.({ direction: 'received', bytes: 1, message: rx });
      obs?.({ direction: 'sent', bytes: 1, message: tx });
      await new Promise<void>((resolve) => setImmediate(resolve));
      // Watchers must remain off through ACP initialize until Turn 1 settles.
      expect(onFirstTurn).not.toHaveBeenCalled();
      expect(fns).toHaveLength(0);

      const refreshCache = vi.fn();
      const armWatchersIfCached = vi.fn().mockResolvedValue(undefined);
      const enableFileWatching = vi.fn().mockResolvedValue(undefined);
      const sessionCfg = {
        ...mockConfig,
        isShutdownRequested: () => false,
        getSkillManager: () => ({ armWatchersIfCached, refreshCache }),
        getSessionId: () => 'turn-1-session',
        isWorkflowsEnabled: () => false,
        getHookSystem: () => ({ enableFileWatching }),
        consumeDeferredBackgroundScans: () => false,
      } as unknown as Config;
      agent.sessions.set('turn-1-session', {
        prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
        getConfig: () => sessionCfg,
        collectActiveWorkHolds: () => [],
        buildAvailableCommandsSnapshot: vi
          .fn()
          .mockResolvedValue({ availableCommands: [] }),
      });
      const readCommands = () =>
        agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionSupportedCommands, {
          sessionId: 'turn-1-session',
        });
      await readCommands();
      expect(refreshCache).toHaveBeenCalledWith({
        reuseDiscovery: true,
        preserveActivations: true,
      });
      expect(armWatchersIfCached).not.toHaveBeenCalled();
      await agent.prompt({
        sessionId: 'turn-1-session',
        prompt: [{ type: 'text', text: 'hi' }],
      });
      await vi.waitFor(() => expect(onFirstTurn).toHaveBeenCalledTimes(1));
      expect(armWatchersIfCached).toHaveBeenCalledTimes(1);
      await readCommands();
      expect(refreshCache).toHaveBeenCalledTimes(1);
      expect(enableFileWatching).toHaveBeenCalledTimes(1);
      // Deferred watcher startup reconciles Turn-1 disk settings edits once.
      expect(reload.mock.calls).toEqual([[true]]);
      await fns[0]!();
      const ops = [
        ['setEnabled', { slug: 'm', enabled: false }],
        ['install', { id: 'x', slug: 'x', name: 'X', sourceUrl: 'http://b' }],
        ['delete', { slug: 'm' }],
      ] as const;
      for (const [m, skill] of ops) {
        mgr = null;
        const call = agent.extMethod(`qwen/skills/${m}`, { skill });
        await expect(call).rejects.not.toThrow(/not initialized/i);
      }
      expect(reload.mock.calls).toEqual([[true], [true]]);
      expect(ensure).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
      mockConnectionState.resolve();
      await done;
    }
  });
});
