/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '@qwen-code/sdk/daemon';
import type { AccountInfoResult } from '../handlers/AuthMessageHandler.js';

const {
  mockSnapshotSettingsForRollback,
  mockQwenAgentManagerInstances,
  accountInfoHandlerRef,
} = vi.hoisted(() => ({
  mockSnapshotSettingsForRollback: vi.fn<() => Record<string, unknown> | null>(
    () => null,
  ),
  mockQwenAgentManagerInstances: [] as Array<{
    getAccountInfo: ReturnType<typeof vi.fn>;
  }>,
  accountInfoHandlerRef: {
    current: undefined as (() => Promise<AccountInfoResult>) | undefined,
  },
}));

vi.mock('@qwen-code/qwen-code-core', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/qwen-code-core')
  >('@qwen-code/qwen-code-core');
  return {
    ...actual,
    Storage: {
      getGlobalTempDir: vi.fn(() => '/global-temp'),
    },
  };
});

vi.mock('../../services/qwenDaemonProcess.js', () => ({
  QwenDaemonProcess: class {
    async start() {
      return { baseUrl: 'http://127.0.0.1:4101', token: 'token-1' };
    }
    addExitListener() {
      return { dispose: vi.fn() };
    }
    addSupersededListener() {
      return { dispose: vi.fn() };
    }
    dispose = vi.fn();
  },
}));

vi.mock('vscode', () => ({
  Uri: {
    file: (fsPath: string) => ({ fsPath }),
    joinPath: (base: { fsPath: string }, ...segments: string[]) => ({
      fsPath: [base.fsPath, ...segments].join('/'),
    }),
  },
  ConfigurationTarget: { Global: 1 },
  ExtensionMode: { Production: 1, Development: 2, Test: 3 },
  UIKind: { Desktop: 1, Web: 2 },
  env: {
    openExternal: vi.fn(),
    clipboard: { writeText: vi.fn() },
    remoteName: undefined,
    uiKind: 1,
    asExternalUri: vi.fn(),
  },
  window: {
    activeTextEditor: undefined,
    state: { focused: true },
    onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
    onDidChangeTextEditorSelection: vi.fn(() => ({ dispose: vi.fn() })),
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/workspace-a' } }],
    getWorkspaceFolder: vi.fn(() => undefined),
    getConfiguration: vi.fn(() => ({
      get: vi.fn((_key: string, defaultValue: unknown) => defaultValue),
      update: vi.fn(),
    })),
    onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
  },
  commands: { executeCommand: vi.fn() },
}));

vi.mock('../../services/settingsWriter.js', async (importOriginal) => ({
  resolveProviderSettings: (
    await importOriginal<typeof import('../../services/settingsWriter.js')>()
  ).resolveProviderSettings,
  writeCodingPlanConfig: vi.fn(() => ({})),
  readQwenSettingsForVSCode: vi.fn(() => null),
  clearPersistedAuth: vi.fn(),
  applyProviderInstallPlanToFile: vi.fn().mockResolvedValue(undefined),
  snapshotSettingsForRollback: mockSnapshotSettingsForRollback,
  restoreSettingsSnapshot: vi.fn(),
}));

vi.mock('../../services/qwenAgentManager.js', () => ({
  QwenAgentManager: class {
    isConnected = false;
    currentSessionId = null;
    connect = vi.fn();
    disconnect = vi.fn();
    getAccountInfo = vi.fn();
    createNewSession = vi.fn();
    setModelFromUi = vi.fn();
    onMessage = vi.fn();
    onStreamChunk = vi.fn();
    onThoughtChunk = vi.fn();
    onModeInfo = vi.fn();
    onModeChanged = vi.fn();
    onUsageUpdate = vi.fn();
    onModelInfo = vi.fn();
    onModelChanged = vi.fn();
    onAvailableCommands = vi.fn();
    onAvailableSkills = vi.fn();
    onAvailableModels = vi.fn();
    onSlashCommandNotification = vi.fn();
    onEndTurn = vi.fn();
    onToolCall = vi.fn();
    onPlan = vi.fn();
    onTranscriptUpdate = vi.fn();
    onDisconnected = vi.fn();
    constructor() {
      mockQwenAgentManagerInstances.push(this);
    }
  },
}));

vi.mock('../../services/conversationStore.js', () => ({
  ConversationStore: class {
    createConversation = vi.fn().mockResolvedValue({ id: 'c1', messages: [] });
    addMessage = vi.fn().mockResolvedValue(undefined);
    getCurrentConversationId = vi.fn(() => null);
    getAllConversations = vi.fn().mockResolvedValue([]);
  },
}));

vi.mock('./PanelManager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PanelManager.js')>();
  return {
    ...actual,
    PanelManager: class {
      getPanel() {
        return null;
      }
      setPanel = vi.fn();
      dispose = vi.fn();
    },
  };
});

vi.mock('./MessageHandler.js', () => ({
  MessageHandler: class {
    setAuthInteractiveHandler = vi.fn();
    setSubscriptionAuthHandler = vi.fn();
    setAccountInfoHandler = vi.fn(
      (handler: () => Promise<AccountInfoResult>) => {
        accountInfoHandlerRef.current = handler;
      },
    );
    setCurrentConversationId = vi.fn();
    getCurrentConversationId = vi.fn(() => null);
    setupFileWatchers = vi.fn(() => ({ dispose: vi.fn() }));
    appendStreamContent = vi.fn();
    route = vi.fn();
  },
}));

vi.mock('./WebViewContent.js', () => ({
  WebViewContent: { generate: vi.fn(() => '<html />') },
}));

vi.mock('../../utils/errorMessage.js', () => ({
  getErrorMessage: vi.fn((error: unknown) =>
    error instanceof Error ? error.message : String(error),
  ),
}));

import { WebViewProvider } from './WebViewProvider.js';

function makeProvidersStatus(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: 1,
    workspaceCwd: '/workspace-a',
    initialized: true,
    providers: [],
    ...overrides,
  };
}

async function attachSidebar() {
  let onMessage:
    | ((message: { type: string; data?: unknown }) => Promise<void>)
    | undefined;
  const webview = {
    options: undefined as unknown,
    html: '',
    postMessage: vi.fn().mockResolvedValue(true),
    asWebviewUri: vi.fn((uri: { fsPath: string }) => ({
      toString: () => `webview:${uri.fsPath}`,
    })),
    onDidReceiveMessage: vi.fn(
      (
        handler: (message: { type: string; data?: unknown }) => Promise<void>,
      ) => {
        onMessage = handler;
        return { dispose: vi.fn() };
      },
    ),
  };
  const provider = new WebViewProvider(
    {
      subscriptions: [],
      workspaceState: {
        get: vi.fn(() => undefined),
        update: vi.fn(() => Promise.resolve()),
      },
    } as never,
    { fsPath: '/extension-root' } as never,
  );
  await provider.attachToView(
    {
      webview,
      visible: true,
      onDidChangeVisibility: vi.fn(() => ({ dispose: vi.fn() })),
      onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
    } as never,
    'qwen-code.chatView.sidebar',
  );
  return {
    provider,
    send: async (message: { type: string; data?: unknown }) => {
      await onMessage?.(message);
    },
  };
}

describe('WebViewProvider /account via DaemonClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQwenAgentManagerInstances.length = 0;
    accountInfoHandlerRef.current = undefined;
    mockSnapshotSettingsForRollback.mockReturnValue(null);
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('OPENAI_BASE_URL', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('resolves authType, baseUrl, envKey, and modelId from DaemonClient without touching agentManager', async () => {
    vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
      workspaceProviders: vi.fn().mockResolvedValue(
        makeProvidersStatus({
          current: {
            authType: 'openai',
            modelId: 'deepseek-v4-flash(openai)',
            baseUrl: 'https://api.deepseek.com',
          },
          providers: [
            {
              kind: 'model_provider',
              status: 'ok',
              authType: 'openai',
              current: true,
              models: [
                {
                  modelId: 'deepseek-v4-flash(openai)',
                  baseModelId: 'deepseek-v4-flash',
                  name: 'DeepSeek V4 Flash',
                  baseUrl: 'https://api.deepseek.com',
                  envKey: 'DEEPSEEK_API_KEY',
                  isCurrent: true,
                  isRuntime: false,
                },
              ],
            },
          ],
        }),
      ),
    } as never);
    vi.spyOn(DaemonClient.prototype, 'sessionContext').mockResolvedValue({
      v: 1,
      sessionId: 'session-1',
      workspaceCwd: '/workspace-a',
      state: {
        _meta: { authType: 'openai' },
        models: { currentModelId: 'deepseek-v4-flash(openai)' },
      },
    });

    const { send } = await attachSidebar();
    await send({ type: 'webShellReady' });
    await send({
      type: 'webShellSessionChanged',
      data: { sessionId: 'session-1', workspaceCwd: '/workspace-a' },
    });

    const result = await accountInfoHandlerRef.current?.();
    expect(result).toEqual({
      authType: 'openai',
      baseUrl: 'https://api.deepseek.com',
      envKey: 'DEEPSEEK_API_KEY',
      modelId: 'deepseek-v4-flash',
    });
    expect(
      mockQwenAgentManagerInstances[0]?.getAccountInfo,
    ).not.toHaveBeenCalled();
  });

  it('falls back to sanitized local settings when daemon omits fields for the same authType', async () => {
    mockSnapshotSettingsForRollback.mockReturnValue({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'custom-model' },
      modelProviders: {
        openai: [
          {
            id: 'custom-model',
            baseUrl: 'https://user:secret@proxy.example.com/v1?token=abc',
            envKey: 'CUSTOM_API_KEY',
          },
        ],
      },
    });
    vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
      workspaceProviders: vi
        .fn()
        .mockResolvedValue(
          makeProvidersStatus({ current: { authType: 'openai' } }),
        ),
    } as never);

    const { send } = await attachSidebar();
    await send({ type: 'webShellReady' });

    expect(await accountInfoHandlerRef.current?.()).toEqual({
      authType: 'openai',
      baseUrl: 'https://proxy.example.com/v1',
      envKey: 'CUSTOM_API_KEY',
      modelId: 'custom-model',
    });
  });

  it.each([
    {
      label: 'literal folded scheme with userinfo',
      url: 'https://gw/v1/https://user:sk@other/v1',
    },
    {
      label: 'percent-encoded folded scheme with userinfo',
      url: 'https://gw/v1/%68ttps%3A%2F%2Fuser%3Ask%40other/v1',
    },
    {
      label: 'literal protocol-relative authority with userinfo',
      url: 'https://api.deepseek.com/v1//user:pw@evil.com',
    },
  ])(
    'rejects $label and does not substitute OPENAI_BASE_URL',
    async ({ url }) => {
      vi.stubEnv('OPENAI_BASE_URL', 'https://env-proxy.example.com/v1');
      vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
        workspaceProviders: vi.fn().mockResolvedValue(
          makeProvidersStatus({
            current: {
              authType: 'openai',
              modelId: 'deepseek-v4-flash(openai)',
              baseUrl: url,
            },
            providers: [
              {
                kind: 'model_provider',
                status: 'ok',
                authType: 'openai',
                current: true,
                models: [
                  {
                    modelId: 'deepseek-v4-flash(openai)',
                    baseModelId: 'deepseek-v4-flash',
                    name: 'DeepSeek',
                    baseUrl: url,
                    isCurrent: true,
                    isRuntime: false,
                  },
                ],
              },
            ],
          }),
        ),
      } as never);

      const { send } = await attachSidebar();
      await send({ type: 'webShellReady' });

      expect(await accountInfoHandlerRef.current?.()).toEqual({
        authType: 'openai',
        baseUrl: null,
        envKey: null,
        modelId: 'deepseek-v4-flash',
      });
    },
  );

  it.each([
    'https://gw.example.com/api/arn:aws:bedrock:us-east-1::model@latest',
    'https://gw.example.com/v1/models/team:analytics@v2',
    'https://gw.example.com/api/100%',
  ])(
    'preserves legitimate configured baseUrl (%s) instead of substituting OPENAI_BASE_URL',
    async (configuredUrl) => {
      vi.stubEnv('OPENAI_BASE_URL', 'https://env-proxy.example.com/v1');
      mockSnapshotSettingsForRollback.mockReturnValue({
        security: { auth: { selectedType: 'openai', baseUrl: configuredUrl } },
        model: { name: 'bedrock-model' },
      });
      await attachSidebar();

      expect(await accountInfoHandlerRef.current?.()).toEqual({
        authType: 'openai',
        baseUrl: configuredUrl,
        envKey: null,
        modelId: 'bedrock-model',
      });
    },
  );

  it('ignores Object.prototype keys in selectedType instead of throwing', async () => {
    mockSnapshotSettingsForRollback.mockReturnValue({
      security: { auth: { selectedType: 'constructor' } },
    });
    await attachSidebar();

    expect(await accountInfoHandlerRef.current?.()).toEqual({
      authType: 'constructor',
      baseUrl: null,
      envKey: null,
      modelId: null,
    });
  });

  it('selects the responses entry when openai-responses fallback shares an id with a chat entry', async () => {
    mockSnapshotSettingsForRollback.mockReturnValue({
      security: { auth: { selectedType: 'openai-responses' } },
      model: { name: 'gpt-5' },
      modelProviders: {
        openai: [
          {
            id: 'gpt-5',
            wireApi: 'chat-completions',
            baseUrl: 'https://chat.example.com/v1',
            envKey: 'CHAT_KEY',
          },
          {
            id: 'gpt-5',
            wireApi: 'responses',
            baseUrl: 'https://responses.example.com/v1',
            envKey: 'RESPONSES_KEY',
          },
        ],
      },
    });
    await attachSidebar();

    expect(await accountInfoHandlerRef.current?.()).toEqual({
      authType: 'openai-responses',
      baseUrl: 'https://responses.example.com/v1',
      envKey: 'RESPONSES_KEY',
      modelId: 'gpt-5',
    });
  });

  it('queries workspaceByCwd with the runtime workspaceCwd instead of workspaceFolders[0]', async () => {
    const vscode = await import('vscode');
    const workspaceByCwdSpy = vi
      .spyOn(DaemonClient.prototype, 'workspaceByCwd')
      .mockReturnValue({
        workspaceProviders: vi.fn().mockResolvedValue(
          makeProvidersStatus({
            current: { authType: 'openai', modelId: 'gpt-4o(openai)' },
          }),
        ),
      } as never);
    const getWorkspaceFolderSpy = vi
      .spyOn(vscode.workspace, 'getWorkspaceFolder')
      .mockReturnValue({
        uri: { fsPath: '/workspace-override' },
      } as never);
    const previousEditor = vscode.window.activeTextEditor;
    (
      vscode.window as unknown as { activeTextEditor: unknown }
    ).activeTextEditor = {
      document: { uri: { fsPath: '/workspace-override/file.ts' } },
      selection: { isEmpty: true },
    };

    try {
      const { send } = await attachSidebar();
      await send({ type: 'webShellReady' });
      workspaceByCwdSpy.mockClear();

      await accountInfoHandlerRef.current?.();

      expect(workspaceByCwdSpy).toHaveBeenCalledWith('/workspace-override');
    } finally {
      (
        vscode.window as unknown as { activeTextEditor: unknown }
      ).activeTextEditor = previousEditor;
      getWorkspaceFolderSpy.mockRestore();
    }
  });

  it('falls back to provider info when sessionContext rejects with the runtime unchanged', async () => {
    vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
      workspaceProviders: vi.fn().mockResolvedValue(
        makeProvidersStatus({
          current: {
            authType: 'openai',
            modelId: 'deepseek-v4-flash(openai)',
            baseUrl: 'https://api.deepseek.com',
          },
        }),
      ),
    } as never);
    vi.spyOn(DaemonClient.prototype, 'sessionContext').mockRejectedValue(
      new Error('temporary session context error'),
    );

    const { send } = await attachSidebar();
    await send({ type: 'webShellReady' });
    await send({
      type: 'webShellSessionChanged',
      data: { sessionId: 'session-err', workspaceCwd: '/workspace-a' },
    });

    expect(await accountInfoHandlerRef.current?.()).toEqual({
      authType: 'openai',
      baseUrl: 'https://api.deepseek.com',
      envKey: null,
      modelId: 'deepseek-v4-flash',
    });
  });

  it('re-throws sessionContext failure if the runtime changed before rejection', async () => {
    let rejectContext!: (err: Error) => void;
    vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
      workspaceProviders: vi.fn().mockResolvedValue(makeProvidersStatus()),
    } as never);
    vi.spyOn(DaemonClient.prototype, 'sessionContext').mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectContext = reject;
        }),
    );

    const { provider, send } = await attachSidebar();
    await send({ type: 'webShellReady' });
    await send({
      type: 'webShellSessionChanged',
      data: { sessionId: 'session-err-2', workspaceCwd: '/workspace-a' },
    });

    const pending = accountInfoHandlerRef.current?.();
    await vi.waitFor(() => expect(rejectContext).toBeTypeOf('function'));
    provider.dispose();
    rejectContext(new Error('session context aborted'));

    await expect(pending).rejects.toThrow('session context aborted');
  });

  it('falls back to AUTH_ENV_MAPPINGS envKey and baseUrl when auth is configured via env without modelProviders', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-env-test');
    vi.stubEnv('OPENAI_BASE_URL', 'https://env-proxy.example.com/v1');
    vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
      workspaceProviders: vi.fn().mockResolvedValue(
        makeProvidersStatus({
          current: {
            authType: 'openai',
            modelId: 'deepseek-v4.1-flash(openai)',
          },
          providers: [],
        }),
      ),
    } as never);

    const { send } = await attachSidebar();
    await send({ type: 'webShellReady' });

    expect(await accountInfoHandlerRef.current?.()).toEqual({
      authType: 'openai',
      baseUrl: 'https://env-proxy.example.com/v1',
      envKey: 'OPENAI_API_KEY',
      modelId: 'deepseek-v4.1-flash',
    });
  });

  it('does not mix fallback fields from a different authType even when modelId matches', async () => {
    mockSnapshotSettingsForRollback.mockReturnValue({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'shared-model' },
      modelProviders: {
        openai: [
          {
            id: 'shared-model',
            baseUrl: 'https://api.deepseek.com',
            envKey: 'DEEPSEEK_API_KEY',
          },
        ],
      },
    });
    vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
      workspaceProviders: vi.fn().mockResolvedValue(
        makeProvidersStatus({
          current: {
            authType: 'qwen-subscription',
            modelId: 'shared-model(qwen-subscription)',
          },
        }),
      ),
    } as never);

    const { send } = await attachSidebar();
    await send({ type: 'webShellReady' });

    expect(await accountInfoHandlerRef.current?.()).toEqual({
      authType: 'qwen-subscription',
      baseUrl: null,
      envKey: null,
      modelId: 'shared-model',
    });
  });

  it('prefers session authType when multiple providers expose the same baseModelId', async () => {
    vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
      workspaceProviders: vi.fn().mockResolvedValue(
        makeProvidersStatus({
          current: {
            authType: 'openai',
            modelId: 'claude-sonnet(openai)',
            baseUrl: 'https://proxy.example.com/v1',
          },
          providers: [
            {
              kind: 'model_provider',
              status: 'ok',
              authType: 'openai',
              current: true,
              models: [
                {
                  modelId: 'claude-sonnet(openai)',
                  baseModelId: 'claude-sonnet',
                  name: 'Proxy Claude',
                  baseUrl: 'https://proxy.example.com/v1',
                  envKey: 'OPENAI_API_KEY',
                  isCurrent: true,
                  isRuntime: false,
                },
              ],
            },
            {
              kind: 'model_provider',
              status: 'ok',
              authType: 'anthropic',
              current: false,
              models: [
                {
                  modelId: 'claude-sonnet(anthropic)',
                  baseModelId: 'claude-sonnet',
                  name: 'Anthropic Claude',
                  baseUrl: 'https://api.anthropic.com/v1',
                  envKey: 'ANTHROPIC_API_KEY',
                  isCurrent: false,
                  isRuntime: false,
                },
              ],
            },
          ],
        }),
      ),
    } as never);
    vi.spyOn(DaemonClient.prototype, 'sessionContext').mockResolvedValue({
      v: 1,
      sessionId: 'session-2',
      workspaceCwd: '/workspace-a',
      state: {
        _meta: { authType: 'anthropic' },
        models: { currentModelId: 'claude-sonnet' },
      },
    });

    const { send } = await attachSidebar();
    await send({ type: 'webShellReady' });
    await send({
      type: 'webShellSessionChanged',
      data: { sessionId: 'session-2', workspaceCwd: '/workspace-a' },
    });

    expect(await accountInfoHandlerRef.current?.()).toEqual({
      authType: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      envKey: 'ANTHROPIC_API_KEY',
      modelId: 'claude-sonnet',
    });
  });

  it('does not leak workspace current.baseUrl or another model fallback when session switches providers/models', async () => {
    mockSnapshotSettingsForRollback.mockReturnValue({
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'gpt-4o' },
      modelProviders: {
        openai: [
          {
            id: 'gpt-4o',
            baseUrl: 'https://api.openai.com/v1',
            envKey: 'OPENAI_API_KEY',
          },
        ],
      },
    });
    vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
      workspaceProviders: vi.fn().mockResolvedValue(
        makeProvidersStatus({
          current: {
            authType: 'openai',
            modelId: 'gpt-4o(openai)',
            baseUrl: 'https://api.openai.com/v1',
          },
          providers: [],
        }),
      ),
    } as never);
    vi.spyOn(DaemonClient.prototype, 'sessionContext').mockResolvedValue({
      v: 1,
      sessionId: 'session-3',
      workspaceCwd: '/workspace-a',
      state: {
        _meta: { authType: 'openai' },
        models: { currentModelId: 'deepseek-v4-flash(openai)' },
      },
    });

    const { send } = await attachSidebar();
    await send({ type: 'webShellReady' });
    await send({
      type: 'webShellSessionChanged',
      data: { sessionId: 'session-3', workspaceCwd: '/workspace-a' },
    });

    expect(await accountInfoHandlerRef.current?.()).toEqual({
      authType: 'openai',
      baseUrl: null,
      envKey: null,
      modelId: 'deepseek-v4-flash',
    });
  });

  it('rejects stale /account responses if runtime changes mid-lookup', async () => {
    let resolveProviders!: (value: unknown) => void;
    const workspaceProviders = vi
      .fn()
      .mockResolvedValueOnce(makeProvidersStatus())
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveProviders = resolve;
          }),
      );
    vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
      workspaceProviders,
    } as never);
    const { provider, send } = await attachSidebar();
    await send({ type: 'webShellReady' });

    const pending = accountInfoHandlerRef.current?.();
    await vi.waitFor(() => expect(resolveProviders).toBeTypeOf('function'));
    provider.dispose();
    resolveProviders(makeProvidersStatus());

    await expect(pending).rejects.toThrow('Workspace changed');
  });

  it('rejects stale /account responses if a fresh client bootstraps for the same workspace mid-lookup', async () => {
    let resolveProviders!: (value: unknown) => void;
    const workspaceProviders = vi
      .fn()
      .mockResolvedValueOnce(makeProvidersStatus())
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveProviders = resolve;
          }),
      )
      .mockResolvedValueOnce(makeProvidersStatus());
    vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
      workspaceProviders,
    } as never);
    const { send } = await attachSidebar();
    await send({ type: 'webShellReady' });

    const pending = accountInfoHandlerRef.current?.();
    await vi.waitFor(() => expect(resolveProviders).toBeTypeOf('function'));
    await send({ type: 'webShellReady' });
    resolveProviders(makeProvidersStatus());

    await expect(pending).rejects.toThrow('Workspace changed');
  });
});
