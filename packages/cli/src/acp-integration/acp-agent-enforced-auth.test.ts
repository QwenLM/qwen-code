/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent, AgentSideConnection } from '@agentclientprotocol/sdk';
import lockfile from 'proper-lockfile';
import {
  cacheQwenCredentials,
  clearQwenCredentials,
} from '@qwen-code/qwen-code-core/qwen/qwenOAuth2.js';
import {
  ApprovalMode,
  AuthType,
  Config,
  ModelsConfig,
  type ModelProvidersConfig,
} from '@qwen-code/qwen-code-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliArgs } from '../config/config.js';
import {
  SettingScope,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';

const clearCachedCredentialFileMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);

const transport = vi.hoisted(() => {
  const state = {
    agent: undefined as Agent | undefined,
    close: () => {},
    closed: Promise.resolve(),
    sessionUpdate: vi.fn().mockResolvedValue(undefined),
    extNotification: vi.fn().mockResolvedValue(undefined),
    reset() {
      state.agent = undefined;
      state.closed = new Promise<void>((resolve) => {
        state.close = resolve;
      });
    },
  };
  state.reset();
  return state;
});

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  clearCachedCredentialFile: clearCachedCredentialFileMock,
}));

vi.mock('@agentclientprotocol/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agentclientprotocol/sdk')>()),
  AgentSideConnection: class {
    closed = transport.closed;
    sessionUpdate = transport.sessionUpdate;
    extNotification = transport.extNotification;

    constructor(factory: (connection: AgentSideConnection) => Agent) {
      transport.agent = factory(this as unknown as AgentSideConnection);
    }
  },
}));

vi.mock('./acp-output.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./acp-output.js')>()),
  createAcpOutput: () => ({
    stream: new WritableStream<Uint8Array>(),
    close: () => Promise.resolve(),
  }),
}));

vi.mock('@qwen-code/acp-bridge/ndJsonStream', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/acp-bridge/ndJsonStream')
  >()),
  ndJsonStream: vi.fn(),
}));

vi.mock('../utils/cleanup.js', () => ({
  runExitCleanup: vi.fn().mockResolvedValue(undefined),
  registerCleanup: vi.fn(),
}));

vi.mock('../peerMessaging/peer-messaging.js', () => ({
  PeerMessaging: { start: vi.fn() },
}));

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/settings/config/settings.js')
  >()),
  loadSettings: vi.fn(),
  isAllowedBaseUrlsWorkspaceOnly: vi.fn(() => false),
}));

vi.mock('../config/settings-cache.js', async () => {
  const settings = await import('@qwen-code/settings/config/settings.js');
  return {
    loadSettingsCached: (cwd: string) => settings.loadSettings(cwd),
  };
});

vi.mock(
  '@qwen-code/serve/support/config/config.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/config/config.js')
    >()),
    loadCliConfig: vi.fn(),
  }),
);

vi.mock('./session/Session.js', () => ({
  Session: vi.fn(),
  registerCreateSubSessionTool: vi.fn().mockResolvedValue(undefined),
}));

import { runAcpAgent } from './acpAgent.js';
import { loadCliConfig } from '../config/config.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';

describe('QwenAgent security.auth.enforcedType policy', () => {
  const originalConsole = {
    log: console.log,
    info: console.info,
    debug: console.debug,
  };
  let workDir: string;
  let bootstrapConfig: Config;
  let agentPromise: Promise<void> | undefined;

  function makeSettings(options: {
    enforcedType?: AuthType;
    userSelectedType?: AuthType;
    modelProviders?: ModelProvidersConfig;
  }): LoadedSettings {
    return {
      isTrusted: true,
      merged: {
        mcpServers: {},
        agents: { crossSessionMessaging: false },
        ...(options.modelProviders
          ? { modelProviders: options.modelProviders }
          : {}),
        ...(options.enforcedType
          ? { security: { auth: { enforcedType: options.enforcedType } } }
          : {}),
      },
      user: {
        path: join(workDir, 'settings.json'),
        settings: {
          ...(options.userSelectedType
            ? {
                security: {
                  auth: { selectedType: options.userSelectedType },
                },
              }
            : {}),
        },
      },
      forScope: vi.fn((scope: SettingScope) => ({
        settings:
          scope === SettingScope.User && options.userSelectedType
            ? {
                security: {
                  auth: { selectedType: options.userSelectedType },
                },
              }
            : {},
      })),
      setValue: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
  }

  function makeInnerConfig(options: {
    currentAuthType: AuthType | undefined;
    refreshAuth?: ReturnType<typeof vi.fn>;
  }): Config {
    return {
      setArtifactSnapshotsEnabled: vi.fn(),
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue(options.currentAuthType),
      }),
      refreshAuth: options.refreshAuth ?? vi.fn().mockResolvedValue(undefined),
      getModel: vi.fn().mockReturnValue('gpt-4o'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getSessionId: vi.fn().mockReturnValue('session-1'),
      getTargetDir: vi.fn().mockReturnValue(workDir),
      getAuthType: vi.fn().mockReturnValue(options.currentAuthType),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      setImageModel: vi.fn().mockResolvedValue(undefined),
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        initialize: vi.fn().mockResolvedValue(undefined),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      }),
      getFileSystemService: vi.fn().mockReturnValue(undefined),
      setFileSystemService: vi.fn(),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDisableAllHooks: vi.fn().mockReturnValue(true),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getWorkspaceContext: vi.fn().mockReturnValue({
        getDirectories: vi.fn().mockReturnValue([]),
        addDirectory: vi.fn(),
      }),
      getDebugMode: vi.fn().mockReturnValue(false),
      storage: { getProjectRoot: vi.fn().mockReturnValue(workDir) },
      getMcpServers: vi.fn().mockReturnValue({}),
      setMcpBudgetEventCallback: vi.fn(),
      shutdown: vi.fn().mockResolvedValue(undefined),
    } as unknown as Config;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    transport.reset();
    workDir = await mkdtemp(join(tmpdir(), 'acp-enforced-auth-'));
    vi.stubEnv('QWEN_HOME', workDir);
    vi.stubEnv('QWEN_RUNTIME_DIR', workDir);
    vi.stubEnv('QWEN_SERVE_NO_MCP_POOL', '1');
    vi.spyOn(process, 'exit').mockImplementation(
      (() => undefined) as unknown as typeof process.exit,
    );
    vi.spyOn(process.stdin, 'destroy').mockImplementation(() => process.stdin);
    vi.spyOn(process.stdout, 'destroy').mockImplementation(
      () => process.stdout,
    );

    bootstrapConfig = new Config({
      sessionId: 'acp-bootstrap',
      cwd: workDir,
      targetDir: workDir,
      debugMode: false,
      model: 'gpt-4o',
      trustedFolder: true,
      approvalMode: ApprovalMode.DEFAULT,
      chatRecording: false,
      usageStatisticsEnabled: false,
      telemetry: { enabled: false },
      overrideExtensions: [],
    });
    vi.spyOn(bootstrapConfig, 'initialize').mockResolvedValue(undefined);
  });

  afterEach(async () => {
    transport.close();
    if (agentPromise) {
      await agentPromise;
      agentPromise = undefined;
    }
    await bootstrapConfig.shutdown({ shutdownTelemetry: false });
    Object.assign(console, originalConsole);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(workDir, { recursive: true, force: true });
  });

  async function bootAgent(config: Config, settings: LoadedSettings) {
    vi.mocked(loadSettings).mockReturnValue(settings);
    agentPromise = runAcpAgent(config, settings, {} as CliArgs);
    await vi.waitFor(() => expect(transport.agent).toBeDefined());
    return transport.agent!;
  }

  it('initialize omits disallowed authMethods and authenticate rejects disallowed methods without side effects', async () => {
    const refreshAuth = vi
      .spyOn(bootstrapConfig, 'refreshAuth')
      .mockResolvedValue(undefined);
    const settings = makeSettings({ enforcedType: AuthType.QWEN_OAUTH });
    const agent = await bootAgent(bootstrapConfig, settings);

    const init = await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
    });
    expect(init.authMethods).toEqual([]);

    await expect(
      agent.authenticate({ methodId: AuthType.USE_OPENAI }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'auth_type_enforced' },
    });
    expect(clearCachedCredentialFileMock).not.toHaveBeenCalled();
    expect(refreshAuth).not.toHaveBeenCalled();
    expect(settings.setValue).not.toHaveBeenCalled();
  });

  it('authenticate does not broaden enforced openai auth to openai-responses', async () => {
    const baseUrl = 'https://api.example/v1';
    const modelProviders: ModelProvidersConfig = {
      openai: [
        { id: 'responses-only', baseUrl, wireApi: 'responses' as const },
      ],
    };
    const models = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI_RESPONSES,
      generationConfig: { model: 'responses-only', baseUrl },
      modelProvidersConfig: modelProviders,
    });
    vi.spyOn(bootstrapConfig, 'getModel').mockReturnValue(models.getModel());
    vi.spyOn(bootstrapConfig, 'getAuthType').mockReturnValue(undefined);
    vi.spyOn(bootstrapConfig, 'getCurrentAuthType').mockReturnValue(
      models.getCurrentAuthType(),
    );
    vi.spyOn(bootstrapConfig, 'getCurrentModelRegistryBaseUrl').mockReturnValue(
      models.getCurrentRegistryBaseUrl(),
    );
    const refreshAuth = vi
      .spyOn(bootstrapConfig, 'refreshAuth')
      .mockResolvedValue(undefined);
    const settings = makeSettings({
      enforcedType: AuthType.USE_OPENAI,
      modelProviders,
    });
    const agent = await bootAgent(bootstrapConfig, settings);

    await expect(
      agent.authenticate({ methodId: AuthType.USE_OPENAI }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'auth_type_enforced' },
    });
    expect(clearCachedCredentialFileMock).not.toHaveBeenCalled();
    expect(refreshAuth).not.toHaveBeenCalled();
    expect(settings.setValue).not.toHaveBeenCalled();
  });

  it('initialize advertises and authenticate allows the matching enforced auth type', async () => {
    const refreshAuth = vi
      .spyOn(bootstrapConfig, 'refreshAuth')
      .mockResolvedValue(undefined);
    const settings = makeSettings({
      enforcedType: AuthType.USE_OPENAI,
      userSelectedType: AuthType.USE_OPENAI_RESPONSES,
    });
    const agent = await bootAgent(bootstrapConfig, settings);

    const init = await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
    });
    expect(init.authMethods).toEqual([
      expect.objectContaining({ id: AuthType.USE_OPENAI }),
    ]);

    await agent.authenticate({ methodId: AuthType.USE_OPENAI });
    expect(clearCachedCredentialFileMock).toHaveBeenCalledOnce();
    expect(refreshAuth).toHaveBeenCalledWith(AuthType.USE_OPENAI, undefined);
    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'security.auth.selectedType',
      AuthType.USE_OPENAI,
    );
  });

  it('starts explicit Qwen OAuth login without a previous credential file', async () => {
    clearCachedCredentialFileMock.mockImplementationOnce(clearQwenCredentials);
    const refreshAuth = vi
      .spyOn(bootstrapConfig, 'refreshAuth')
      .mockResolvedValue(undefined);
    const settings = makeSettings({ enforcedType: AuthType.QWEN_OAUTH });
    const agent = await bootAgent(bootstrapConfig, settings);

    await agent.authenticate({ methodId: AuthType.QWEN_OAUTH });
    expect(refreshAuth).toHaveBeenCalledWith(
      AuthType.QWEN_OAUTH,
      'qwen-oauth-login',
    );
  });

  it('rejects Qwen OAuth reauthentication when the previous login is locked', async () => {
    const refreshAuth = vi
      .spyOn(bootstrapConfig, 'refreshAuth')
      .mockResolvedValue(undefined);
    const settings = makeSettings({ enforcedType: AuthType.QWEN_OAUTH });
    const agent = await bootAgent(bootstrapConfig, settings);
    const previous = {
      access_token: 'A',
      refresh_token: 'A-refresh',
      token_type: 'Bearer',
      expiry_date: Date.now() + 3_600_000,
    };
    await cacheQwenCredentials(previous);
    const file = join(workDir, 'oauth_creds.json');
    const release = await lockfile.lock(file, { realpath: false });
    try {
      clearCachedCredentialFileMock.mockImplementationOnce(
        clearQwenCredentials,
      );
      await expect(
        agent.authenticate({ methodId: AuthType.QWEN_OAUTH }),
      ).rejects.toThrow('Could not clear the previous Qwen OAuth login');
      expect(refreshAuth).not.toHaveBeenCalled();
      expect(settings.setValue).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(previous);
    } finally {
      await release();
    }
  });

  it('authenticate recovers onto enforced openai auth when previous runtime auth was openai-responses', async () => {
    vi.spyOn(bootstrapConfig, 'getAuthType').mockReturnValue(undefined);
    vi.spyOn(bootstrapConfig, 'getCurrentAuthType').mockReturnValue(
      AuthType.USE_OPENAI_RESPONSES,
    );
    const refreshAuth = vi
      .spyOn(bootstrapConfig, 'refreshAuth')
      .mockResolvedValue(undefined);
    const settings = makeSettings({
      enforcedType: AuthType.USE_OPENAI,
      userSelectedType: AuthType.USE_OPENAI_RESPONSES,
    });
    const agent = await bootAgent(bootstrapConfig, settings);

    await agent.authenticate({ methodId: AuthType.USE_OPENAI });
    expect(clearCachedCredentialFileMock).toHaveBeenCalledOnce();
    expect(refreshAuth).toHaveBeenCalledWith(AuthType.USE_OPENAI, undefined);
    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'security.auth.selectedType',
      AuthType.USE_OPENAI,
    );
  });

  it.each([
    {
      label: 'missing selected auth type',
      currentAuthType: undefined,
      refreshError: undefined,
    },
    {
      label: 'failed auth refresh',
      currentAuthType: AuthType.QWEN_OAUTH,
      refreshError: new Error('qwen-oauth token expired'),
    },
  ])(
    'ensureAuthenticated filters authRequired authMethods by enforcedType on $label',
    async ({ currentAuthType, refreshError }) => {
      const settings = makeSettings({ enforcedType: AuthType.QWEN_OAUTH });
      const innerConfig = makeInnerConfig({
        currentAuthType,
        refreshAuth: refreshError
          ? vi.fn().mockRejectedValue(refreshError)
          : vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(loadCliConfig).mockResolvedValue(innerConfig);
      const agent = await bootAgent(bootstrapConfig, settings);

      await expect(
        agent.newSession({ cwd: workDir, mcpServers: [] }),
      ).rejects.toMatchObject({
        code: -32000,
        data: { authMethods: [] },
      });
    },
  );
});
