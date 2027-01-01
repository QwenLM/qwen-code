/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QwenDaemonExitInfo } from '../../services/qwenDaemonProcess.js';

const mocks = vi.hoisted(() => {
  class FakeQwenDaemonProcess {
    startImpl: (
      cliEntryPath: string,
      workspaceCwd: string,
    ) => Promise<{ baseUrl: string; token: string }> = async () => ({
      baseUrl: 'http://127.0.0.1:4101',
      token: 'token-1',
    });
    exitListeners = new Set<(info: QwenDaemonExitInfo) => void>();
    supersededListeners = new Set<() => void>();

    start(cliEntryPath: string, workspaceCwd: string) {
      return this.startImpl(cliEntryPath, workspaceCwd);
    }

    addExitListener(listener: (info: QwenDaemonExitInfo) => void) {
      this.exitListeners.add(listener);
      return {
        dispose: () => {
          this.exitListeners.delete(listener);
        },
      };
    }

    addSupersededListener(listener: () => void) {
      this.supersededListeners.add(listener);
      return {
        dispose: () => {
          this.supersededListeners.delete(listener);
        },
      };
    }

    dispose(): void {}
  }

  return {
    FakeQwenDaemonProcess,
    daemonInstances: [] as FakeQwenDaemonProcess[],
    agentConnect: vi.fn(),
    showWarningMessage: vi.fn<
      (message: string, ...items: string[]) => Promise<string | undefined>
    >(() => Promise.resolve(undefined)),
    loggerShow: vi.fn(),
    loggerError: vi.fn(),
    loggerLog: vi.fn(),
    loggerWarn: vi.fn(),
    loggerInfo: vi.fn(),
  };
});

vi.mock('../../services/qwenDaemonProcess.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../services/qwenDaemonProcess.js')
    >();
  return {
    ...actual,
    QwenDaemonProcess: class extends mocks.FakeQwenDaemonProcess {
      constructor() {
        super();
        mocks.daemonInstances.push(this);
      }
    },
  };
});

vi.mock('../../utils/logger.js', () => ({
  isLogLevel: () => true,
  logger: {
    debug: vi.fn(),
    error: mocks.loggerError,
    info: mocks.loggerInfo,
    log: mocks.loggerLog,
    warn: mocks.loggerWarn,
    show: mocks.loggerShow,
  },
}));

vi.mock('./preAuthHostGateProbe.js', () => ({
  probePreAuthHostGateRejection: vi.fn(() => Promise.resolve(false)),
}));

vi.mock('../../services/qwenAgentManager.js', () => ({
  QwenAgentManager: class {
    isConnected = false;
    currentSessionId = null;
    connect = mocks.agentConnect;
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
    disconnect = vi.fn();
  },
}));

vi.mock('../../services/conversationStore.js', () => ({
  ConversationStore: class {
    getCurrentConversationId = vi.fn(() => null);
    listConversations = vi.fn(async () => []);
    createConversation = vi.fn(async () => ({ id: 'conv-1', messages: [] }));
    addMessage = vi.fn(async () => undefined);
    setCurrentConversationId = vi.fn();
  },
}));

vi.mock('./MessageHandler.js', () => ({
  MessageHandler: class {
    setSubscriptionAuthHandler = vi.fn();
    setAuthInteractiveHandler = vi.fn();
    setupFileWatchers = vi.fn(() => ({ dispose: vi.fn() }));
    route = vi.fn(async () => undefined);
    getCurrentConversationId = vi.fn(() => null);
  },
}));

vi.mock('./WebViewContent.js', () => ({
  WebViewContent: {
    generate: vi.fn(() => '<html></html>'),
  },
}));

vi.mock('./PanelManager.js', () => ({
  PanelManager: class {
    getPanel = vi.fn(() => null);
  },
  getLocalResourceRoots: vi.fn(() => []),
}));

vi.mock('vscode', () => ({
  ExtensionMode: { Production: 1, Development: 2, Test: 3 },
  UIKind: { Desktop: 1, Web: 2 },
  Uri: {
    joinPath: vi.fn((base: { fsPath?: string }, ...parts: string[]) => ({
      fsPath: `${base.fsPath ?? ''}/${parts.join('/')}`.replace(/\/+/g, '/'),
    })),
    file: vi.fn((filePath: string) => ({ fsPath: filePath })),
  },
  env: {
    remoteName: undefined,
    uiKind: 1,
    openExternal: vi.fn(),
    clipboard: { writeText: vi.fn() },
  },
  window: {
    activeTextEditor: undefined,
    onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
    onDidChangeTextEditorSelection: vi.fn(() => ({ dispose: vi.fn() })),
    showWarningMessage: mocks.showWarningMessage,
    showInformationMessage: vi.fn(() => Promise.resolve(undefined)),
    state: { focused: true },
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/workspace-root' } }],
    onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
    getConfiguration: vi.fn(() => ({ get: vi.fn(), update: vi.fn() })),
  },
  commands: { executeCommand: vi.fn() },
}));

import { QwenDaemonStartupError } from '../../services/qwenDaemonProcess.js';
import { WebViewProvider } from './WebViewProvider.js';

type MessageHandlerFn = (message: {
  type: string;
  data?: unknown;
}) => Promise<void>;

async function setupProvider() {
  let messageHandler: MessageHandlerFn | undefined;
  const postMessage = vi.fn(async () => true);
  const webview = {
    options: undefined as unknown,
    html: '',
    postMessage,
    asWebviewUri: vi.fn((uri: { fsPath: string }) => uri),
    onDidReceiveMessage: vi.fn((handler: MessageHandlerFn) => {
      messageHandler = handler;
      return { dispose: vi.fn() };
    }),
  };
  const context = {
    subscriptions: [] as Array<{ dispose?: () => void }>,
    extensionMode: 1,
    workspaceState: {
      get: vi.fn(() => undefined),
      update: vi.fn(async () => undefined),
    },
  };
  const provider = new WebViewProvider(
    context as never,
    { fsPath: '/extension-root' } as never,
  );
  // Prevent attachToView's background auth restoration from interfering with
  // daemon bootstrap assertions unless explicitly tested.
  vi.spyOn(
    provider as unknown as { attemptAuthStateRestoration: () => Promise<void> },
    'attemptAuthStateRestoration',
  ).mockResolvedValue(undefined);

  await provider.attachToView(
    {
      webview,
      visible: true,
      onDidChangeVisibility: vi.fn(() => ({ dispose: vi.fn() })),
      onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
    } as never,
    'qwen-code.chatView.sidebar',
  );

  return { provider, postMessage, messageHandler: messageHandler! };
}

describe('WebViewProvider subprocess stderr and output logs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.daemonInstances.length = 0;
  });

  it('forwards stderr from QwenDaemonStartupError in webShellBootstrapError', async () => {
    const { postMessage, messageHandler } = await setupProvider();
    const daemon = mocks.daemonInstances[0]!;
    const stderrText = [
      'Settings name 0.28 tools:',
      'hooks.PreToolUse[0].matcher: `run_shell_command` is a 0.28 tool name; use `Bash` instead.',
    ].join('\n');
    daemon.startImpl = async () => {
      throw new QwenDaemonStartupError(
        'Qwen daemon exited before startup (code=1, signal=null)',
        {
          code: 1,
          signal: null,
          stderr: stderrText,
        },
      );
    };

    await messageHandler({ type: 'webShellReady' });

    expect(postMessage).toHaveBeenCalledWith({
      type: 'webShellBootstrapError',
      data: {
        message: 'Qwen daemon exited before startup (code=1, signal=null)',
        stderr: stderrText,
      },
    });
  });

  it('forwards exit code and stderr when the daemon crashes after startup', async () => {
    const { postMessage, messageHandler } = await setupProvider();
    await messageHandler({ type: 'webShellReady' });

    const daemon = mocks.daemonInstances[0]!;
    for (const listener of [...daemon.exitListeners]) {
      listener({
        code: 1,
        signal: null,
        stderr: 'Fatal: invalid hook config',
      });
    }

    expect(postMessage).toHaveBeenCalledWith({
      type: 'webShellBootstrapError',
      data: {
        message:
          'Qwen Code stopped unexpectedly (exit code 1). Reload the panel to restart it.',
        stderr: 'Fatal: invalid hook config',
      },
    });
  });

  it('includes signal in crash summary and omits stderr when daemon is killed by signal', async () => {
    const { postMessage, messageHandler } = await setupProvider();
    await messageHandler({ type: 'webShellReady' });

    const daemon = mocks.daemonInstances[0]!;
    for (const listener of [...daemon.exitListeners]) {
      listener({
        code: null,
        signal: 'SIGKILL',
        stderr: '',
      });
    }

    expect(postMessage).toHaveBeenCalledWith({
      type: 'webShellBootstrapError',
      data: {
        message:
          'Qwen Code stopped unexpectedly (signal SIGKILL). Reload the panel to restart it.',
      },
    });
  });

  it('reveals the extension output channel on webShellShowOutput', async () => {
    const { messageHandler } = await setupProvider();

    await messageHandler({ type: 'webShellShowOutput' });

    expect(mocks.loggerShow).toHaveBeenCalledTimes(1);
  });

  it('offers a View Logs action and keeps the trailing error text when clamping long ACP warning toasts', async () => {
    const { provider } = await setupProvider();
    const longStderr = `EARLY_NOISE_${'x'.repeat(1200)}\nTAIL_DIAGNOSTIC: run_shell_command rejected`;
    mocks.agentConnect.mockRejectedValueOnce(
      new Error(`Qwen ACP process failed to start\nCLI stderr: ${longStderr}`),
    );
    mocks.showWarningMessage.mockResolvedValueOnce('View Logs');

    await (
      provider as unknown as {
        doInitializeAgentConnection: () => Promise<void>;
      }
    ).doInitializeAgentConnection();
    // Flush the non-blocking showWarningMessage continuation.
    await Promise.resolve();

    expect(mocks.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('TAIL_DIAGNOSTIC: run_shell_command rejected'),
      'View Logs',
    );
    const toastMessage = mocks.showWarningMessage.mock.calls[0]?.[0] ?? '';
    expect(toastMessage.length).toBeLessThan(700);
    expect(toastMessage).toContain('...');
    expect(toastMessage).not.toContain('EARLY_NOISE_');
    expect(mocks.loggerShow).toHaveBeenCalledTimes(1);
  });
});
