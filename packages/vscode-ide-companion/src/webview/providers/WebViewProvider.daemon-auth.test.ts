/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '@qwen-code/sdk/daemon';
import type { AccountInfoResult } from '../handlers/AuthMessageHandler.js';

const {
  mockConfigChangeHandlers,
  mockConfigGet,
  mockConfigUpdate,
  mockGetPanel,
  mockCreatePanel,
  mockSetPanel,
  mockReadQwenSettingsForVSCode,
  mockWriteCodingPlanConfig,
  mockClearPersistedAuth,
  mockApplyProviderInstallPlanToFile,
  mockSnapshotSettingsForRollback,
  mockRestoreSettingsSnapshot,
  mockShowInformationMessage,
  mockQwenAgentManagerInstances,
  accountInfoHandlerRef,
} = vi.hoisted(() => ({
  mockConfigChangeHandlers: [] as Array<
    (event: { affectsConfiguration: (section: string) => boolean }) => unknown
  >,
  mockConfigGet: vi.fn(),
  mockConfigUpdate: vi.fn(),
  mockGetPanel: vi.fn<() => unknown>(() => null),
  mockCreatePanel: vi.fn(async () => true),
  mockSetPanel: vi.fn(),
  mockReadQwenSettingsForVSCode: vi.fn<
    () => {
      provider: 'coding-plan' | 'api-key';
      apiKey: string;
      codingPlanRegion: 'china' | 'global';
    } | null
  >(() => null),
  mockWriteCodingPlanConfig: vi.fn(() => ({})),
  mockClearPersistedAuth: vi.fn(),
  mockApplyProviderInstallPlanToFile: vi.fn().mockResolvedValue(undefined),
  mockSnapshotSettingsForRollback: vi.fn<() => Record<string, unknown> | null>(
    () => null,
  ),
  mockRestoreSettingsSnapshot: vi.fn(),
  mockShowInformationMessage: vi.fn(() => Promise.resolve(undefined)),
  mockQwenAgentManagerInstances: [] as Array<{
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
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
      return {
        baseUrl: 'http://127.0.0.1:4101',
        token: 'token-1',
      };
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
    showInformationMessage: mockShowInformationMessage,
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/workspace-a' } }],
    getWorkspaceFolder: vi.fn(() => undefined),
    getConfiguration: vi.fn(() => ({
      get: mockConfigGet,
      update: mockConfigUpdate,
    })),
    onDidChangeConfiguration: vi.fn(
      (
        handler: (event: {
          affectsConfiguration: (section: string) => boolean;
        }) => unknown,
      ) => {
        mockConfigChangeHandlers.push(handler);
        return { dispose: vi.fn() };
      },
    ),
  },
  commands: { executeCommand: vi.fn() },
}));

vi.mock('../../services/settingsWriter.js', async (importOriginal) => ({
  resolveProviderSettings: (
    await importOriginal<typeof import('../../services/settingsWriter.js')>()
  ).resolveProviderSettings,
  writeCodingPlanConfig: mockWriteCodingPlanConfig,
  readQwenSettingsForVSCode: mockReadQwenSettingsForVSCode,
  clearPersistedAuth: mockClearPersistedAuth,
  applyProviderInstallPlanToFile: mockApplyProviderInstallPlanToFile,
  snapshotSettingsForRollback: mockSnapshotSettingsForRollback,
  restoreSettingsSnapshot: mockRestoreSettingsSnapshot,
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
        return mockGetPanel();
      }
      createPanel = mockCreatePanel;
      revealPanel = vi.fn();
      captureTab = vi.fn();
      autoLockEditorGroup = vi.fn().mockResolvedValue(undefined);
      registerViewStateChangeHandler = vi.fn();
      registerDisposeHandler = vi.fn();
      setPanel = mockSetPanel;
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

const createConfigChangeEvent = (...sections: string[]) => ({
  affectsConfiguration: (section: string) => sections.includes(section),
});

function createContext() {
  return {
    subscriptions: [],
    workspaceState: {
      get: vi.fn(() => undefined),
      update: vi.fn(() => Promise.resolve()),
    },
  };
}

function createFakeWebview() {
  let onMessage:
    | ((message: { type: string; data?: unknown }) => Promise<void>)
    | undefined;
  const postMessage = vi.fn().mockResolvedValue(true);
  const webview = {
    options: undefined as unknown,
    html: '',
    postMessage,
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
  return {
    webview,
    postMessage,
    send: async (message: { type: string; data?: unknown }) => {
      await onMessage?.(message);
    },
  };
}

async function attachSidebar() {
  const { webview, postMessage, send } = createFakeWebview();
  const provider = new WebViewProvider(
    createContext() as never,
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
  return { provider, webview, postMessage, send };
}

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

describe('WebViewProvider daemon-backed auth and account flows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfigChangeHandlers.length = 0;
    mockQwenAgentManagerInstances.length = 0;
    accountInfoHandlerRef.current = undefined;
    mockGetPanel.mockReturnValue(null);
    mockCreatePanel.mockResolvedValue(true);
    mockReadQwenSettingsForVSCode.mockReturnValue(null);
    mockSnapshotSettingsForRollback.mockReturnValue(null);
    mockConfigGet.mockImplementation(
      (_key: string, defaultValue: unknown) => defaultValue,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('no automatic direct ACP process on view lifecycle', () => {
    it('syncs VS Code settings on attachToView and visibility restore without calling agentManager.connect', async () => {
      let visibilityListener: (() => void) | undefined;
      const { webview } = createFakeWebview();
      const provider = new WebViewProvider(
        createContext() as never,
        { fsPath: '/extension-root' } as never,
      );

      await provider.attachToView(
        {
          webview,
          visible: true,
          onDidChangeVisibility: vi.fn((listener: () => void) => {
            visibilityListener = listener;
            return { dispose: vi.fn() };
          }),
          onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
        } as never,
        'qwen-code.chatView.sidebar',
      );

      expect(mockReadQwenSettingsForVSCode).toHaveBeenCalledTimes(1);
      expect(mockQwenAgentManagerInstances[0]?.connect).not.toHaveBeenCalled();

      visibilityListener?.();
      await Promise.resolve();

      expect(mockReadQwenSettingsForVSCode).toHaveBeenCalledTimes(2);
      expect(mockQwenAgentManagerInstances[0]?.connect).not.toHaveBeenCalled();
    });

    it('syncs VS Code settings on show() and restorePanel() without calling agentManager.connect', async () => {
      const { webview } = createFakeWebview();
      const panel = {
        webview,
        visible: true,
        title: 'Qwen Code',
        iconPath: undefined as unknown,
        onDidChangeViewState: vi.fn(() => ({ dispose: vi.fn() })),
      };
      mockGetPanel.mockReturnValueOnce(null).mockReturnValue(panel);

      const provider = new WebViewProvider(
        createContext() as never,
        { fsPath: '/extension-root' } as never,
      );
      await provider.show();

      expect(mockReadQwenSettingsForVSCode).toHaveBeenCalledTimes(1);
      expect(mockQwenAgentManagerInstances[0]?.connect).not.toHaveBeenCalled();

      await provider.restorePanel(panel as never);

      expect(mockReadQwenSettingsForVSCode).toHaveBeenCalledTimes(2);
      expect(mockQwenAgentManagerInstances[0]?.connect).not.toHaveBeenCalled();
    });
  });

  describe('webShellReady authState detection via DaemonClient', () => {
    it.each([
      {
        label: 'authenticated API key provider',
        status: makeProvidersStatus({
          current: { authType: 'openai', modelId: 'qwen3.5-plus(openai)' },
        }),
        expected: true,
      },
      {
        label: 'unauthenticated workspace (no current authType)',
        status: makeProvidersStatus(),
        expected: false,
      },
      {
        label: 'uninitialized provider status',
        status: makeProvidersStatus({ initialized: false }),
        expected: false,
      },
    ])(
      'pushes authState=$expected on webShellReady for $label',
      async ({ status, expected }) => {
        vi.spyOn(
          DaemonClient.prototype,
          'requestWorkspaceProviders',
        ).mockResolvedValue(status as never);
        const { postMessage, send } = await attachSidebar();

        await send({ type: 'webShellReady' });

        expect(postMessage).toHaveBeenCalledWith({
          type: 'authState',
          data: { authenticated: expected },
        });
        expect(
          mockQwenAgentManagerInstances[0]?.connect,
        ).not.toHaveBeenCalled();
      },
    );

    it.each([true, false])(
      'checks getSubscriptionConfig() when current authType is qwen-subscription (signedIn=%s)',
      async (signedIn) => {
        vi.spyOn(
          DaemonClient.prototype,
          'requestWorkspaceProviders',
        ).mockResolvedValue(
          makeProvidersStatus({
            current: {
              authType: 'qwen-subscription',
              modelId: 'qwen3.8-max(qwen-subscription)',
            },
          }) as never,
        );
        const subSpy = vi
          .spyOn(DaemonClient.prototype, 'getSubscriptionConfig')
          .mockResolvedValue({ enabled: true, signedIn });
        const { postMessage, send } = await attachSidebar();

        await send({ type: 'webShellReady' });

        expect(subSpy).toHaveBeenCalledOnce();
        expect(postMessage).toHaveBeenCalledWith({
          type: 'authState',
          data: { authenticated: signedIn },
        });
      },
    );

    it('still publishes authState when webShellSessionChanged clones subscriptionRuntime mid-probe', async () => {
      let resolveProviders!: (value: unknown) => void;
      vi.spyOn(
        DaemonClient.prototype,
        'requestWorkspaceProviders',
      ).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveProviders = resolve;
          }) as never,
      );
      const { postMessage, send } = await attachSidebar();

      const readyPromise = send({ type: 'webShellReady' });
      await vi.waitFor(() => expect(resolveProviders).toBeTypeOf('function'));
      await send({
        type: 'webShellSessionChanged',
        data: { sessionId: 'session-late', workspaceCwd: '/workspace-a' },
      });
      resolveProviders(makeProvidersStatus());
      await readyPromise;

      expect(postMessage).toHaveBeenCalledWith({
        type: 'authState',
        data: { authenticated: false },
      });
    });
  });

  describe('handleAuthInteractive via DaemonClient.reload + workspaceProviders', () => {
    const providerConfig = {
      id: 'deepseek',
      label: 'DeepSeek',
      protocol: 'openai',
      baseUrl: 'https://api.deepseek.com',
      envKey: 'DEEPSEEK_API_KEY',
      models: [{ id: 'deepseek-v4-flash' }],
      modelNamePrefix: 'DeepSeek',
    } as never;
    const inputs = {
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-valid',
      modelIds: ['deepseek-v4-flash'],
    } as never;

    it('reloads daemon, verifies auth, emits authState + authSuccess, and ignores ACP child not running', async () => {
      const reloadSpy = vi.fn().mockResolvedValue({
        env: { updatedKeys: ['DEEPSEEK_API_KEY'], removedKeys: [] },
        changedKeys: ['modelProviders'],
        childReloaded: false,
        childError: 'ACP child not running',
        runtimeEnvironmentApplied: true,
      });
      const providersSpy = vi.fn().mockResolvedValue(
        makeProvidersStatus({
          current: {
            authType: 'openai',
            modelId: 'deepseek-v4-flash(openai)',
          },
        }),
      );
      vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
        reload: reloadSpy,
        workspaceProviders: providersSpy,
      } as never);

      const { provider, postMessage, send } = await attachSidebar();
      await send({ type: 'webShellReady' });
      postMessage.mockClear();

      await (
        provider as unknown as {
          handleAuthInteractive: (c: unknown, i: unknown) => Promise<void>;
        }
      ).handleAuthInteractive(providerConfig, inputs);

      expect(mockApplyProviderInstallPlanToFile).toHaveBeenCalledOnce();
      expect(reloadSpy).toHaveBeenCalledOnce();
      expect(mockRestoreSettingsSnapshot).not.toHaveBeenCalled();
      expect(postMessage).toHaveBeenCalledWith({
        type: 'authState',
        data: { authenticated: true },
      });
      expect(postMessage).toHaveBeenCalledWith({
        type: 'authSuccess',
        data: expect.objectContaining({ chatProviderConfigured: true }),
      });
      expect(mockQwenAgentManagerInstances[0]?.connect).not.toHaveBeenCalled();
    });

    it('rolls back settings and reloads daemon when runtimeEnvironmentApplied is false', async () => {
      const snapshot = { env: { OPENAI_API_KEY: 'sk-old' } };
      mockSnapshotSettingsForRollback.mockReturnValue(snapshot);
      const reloadSpy = vi
        .fn()
        .mockResolvedValueOnce({
          env: { updatedKeys: [], removedKeys: [] },
          changedKeys: [],
          childReloaded: false,
          runtimeEnvironmentApplied: false,
        })
        .mockResolvedValueOnce({
          env: { updatedKeys: [], removedKeys: [] },
          changedKeys: [],
          childReloaded: false,
          runtimeEnvironmentApplied: true,
        });
      const providersSpy = vi.fn().mockResolvedValue(makeProvidersStatus());
      vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
        reload: reloadSpy,
        workspaceProviders: providersSpy,
      } as never);

      const { provider, postMessage, send } = await attachSidebar();
      await send({ type: 'webShellReady' });
      postMessage.mockClear();

      await (
        provider as unknown as {
          handleAuthInteractive: (c: unknown, i: unknown) => Promise<void>;
        }
      ).handleAuthInteractive(providerConfig, inputs);

      expect(mockRestoreSettingsSnapshot).toHaveBeenCalledWith(snapshot);
      expect(reloadSpy).toHaveBeenCalledTimes(2);
      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'authError' }),
      );
    });

    it('preserves prior authState=true on host after rolling back a failed provider change', async () => {
      mockSnapshotSettingsForRollback.mockReturnValue({
        env: { OPENAI_API_KEY: 'sk-old' },
      });
      const reloadSpy = vi
        .fn()
        .mockRejectedValueOnce(new Error('reload failed'))
        .mockResolvedValueOnce({
          env: { updatedKeys: [], removedKeys: [] },
          changedKeys: [],
          childReloaded: false,
          runtimeEnvironmentApplied: true,
        });
      const providersSpy = vi.fn().mockResolvedValue(
        makeProvidersStatus({
          current: { authType: 'openai', modelId: 'gpt-4o(openai)' },
        }),
      );
      vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
        reload: reloadSpy,
        workspaceProviders: providersSpy,
      } as never);

      const { provider, postMessage, send } = await attachSidebar();
      await send({ type: 'webShellReady' });
      postMessage.mockClear();

      await (
        provider as unknown as {
          handleAuthInteractive: (c: unknown, i: unknown) => Promise<void>;
        }
      ).handleAuthInteractive(providerConfig, inputs);

      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'authError' }),
      );
      expect((provider as unknown as { authState: boolean }).authState).toBe(
        true,
      );
    });

    it('fails without writing or rolling back settings when daemon is unavailable', async () => {
      mockSnapshotSettingsForRollback.mockReturnValue({
        env: { OPENAI_API_KEY: 'sk-old' },
      });
      const provider = new WebViewProvider(
        createContext() as never,
        { fsPath: '/extension-root' } as never,
      );
      const sendToWebView = vi.fn();
      (
        provider as unknown as { sendMessageToWebView: unknown }
      ).sendMessageToWebView = sendToWebView;

      await (
        provider as unknown as {
          handleAuthInteractive: (c: unknown, i: unknown) => Promise<void>;
        }
      ).handleAuthInteractive(providerConfig, inputs);

      expect(mockApplyProviderInstallPlanToFile).not.toHaveBeenCalled();
      expect(mockRestoreSettingsSnapshot).not.toHaveBeenCalled();
      expect(sendToWebView).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'authError' }),
      );
    });
  });

  describe('onDidChangeConfiguration reloads daemon instead of agentManager', () => {
    it('syncs Coding Plan settings, reloads daemon, and pushes updated authState', async () => {
      mockConfigGet.mockImplementation((key: string, defaultValue: unknown) => {
        if (key === 'apiKey') return 'sk-sp-new';
        if (key === 'provider') return 'coding-plan';
        if (key === 'codingPlanRegion') return 'china';
        return defaultValue;
      });
      const reloadSpy = vi.fn().mockResolvedValue({
        env: { updatedKeys: ['DASHSCOPE_API_KEY'], removedKeys: [] },
        changedKeys: ['modelProviders'],
        childReloaded: false,
        childError: 'ACP child not running',
        runtimeEnvironmentApplied: true,
      });
      const providersSpy = vi
        .fn()
        .mockResolvedValueOnce(makeProvidersStatus())
        .mockResolvedValueOnce(
          makeProvidersStatus({
            current: { authType: 'openai', modelId: 'qwen3.5-plus(openai)' },
          }),
        );
      vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
        reload: reloadSpy,
        workspaceProviders: providersSpy,
      } as never);

      const { postMessage, send } = await attachSidebar();
      await send({ type: 'webShellReady' });
      postMessage.mockClear();

      const configHandler = mockConfigChangeHandlers.at(-1);
      await configHandler?.(createConfigChangeEvent('qwen-code.apiKey'));

      expect(mockWriteCodingPlanConfig).toHaveBeenCalledWith(
        'china',
        'sk-sp-new',
      );
      expect(reloadSpy).toHaveBeenCalledOnce();
      expect(postMessage).toHaveBeenCalledWith({
        type: 'authState',
        data: { authenticated: true },
      });
      expect(mockQwenAgentManagerInstances[0]?.connect).not.toHaveBeenCalled();
      expect(
        mockQwenAgentManagerInstances[0]?.disconnect,
      ).not.toHaveBeenCalled();
    });
  });

  describe('/account via DaemonClient workspaceProviders + sessionContext + fallback', () => {
    it('resolves authType, baseUrl, envKey, and modelId from DaemonClient without touching agentManager', async () => {
      const providersSpy = vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/workspace-a',
        initialized: true,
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
      });
      vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
        workspaceProviders: providersSpy,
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

      const result = await accountInfoHandlerRef.current?.();
      expect(result).toEqual({
        authType: 'openai',
        baseUrl: 'https://proxy.example.com/v1',
        envKey: 'CUSTOM_API_KEY',
        modelId: 'custom-model',
      });
    });

    it('does not mix fallback fields from a different authType when session switched to qwen-subscription', async () => {
      mockSnapshotSettingsForRollback.mockReturnValue({
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'deepseek-v4-flash' },
        modelProviders: {
          openai: [
            {
              id: 'deepseek-v4-flash',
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
              modelId: 'qwen3.8-max(qwen-subscription)',
            },
          }),
        ),
      } as never);

      const { send } = await attachSidebar();
      await send({ type: 'webShellReady' });

      const result = await accountInfoHandlerRef.current?.();
      expect(result).toEqual({
        authType: 'qwen-subscription',
        baseUrl: null,
        envKey: null,
        modelId: 'qwen3.8-max',
      });
    });

    it('prefers session authType when multiple providers expose the same baseModelId', async () => {
      vi.spyOn(DaemonClient.prototype, 'workspaceByCwd').mockReturnValue({
        workspaceProviders: vi.fn().mockResolvedValue({
          v: 1,
          workspaceCwd: '/workspace-a',
          initialized: true,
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

      const result = await accountInfoHandlerRef.current?.();
      expect(result).toEqual({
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
        workspaceProviders: vi.fn().mockResolvedValue({
          v: 1,
          workspaceCwd: '/workspace-a',
          initialized: true,
          current: {
            authType: 'openai',
            modelId: 'gpt-4o(openai)',
            baseUrl: 'https://api.openai.com/v1',
          },
          providers: [],
        }),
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

      const result = await accountInfoHandlerRef.current?.();
      expect(result).toEqual({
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
  });
});
