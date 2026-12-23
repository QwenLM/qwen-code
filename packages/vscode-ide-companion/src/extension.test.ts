/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { DiffManager } from './diff-manager.js';
import { activate } from './extension.js';
import { ChatProviderRegistry } from './webview/providers/ChatProviderRegistry.js';
import { IDE_DEFINITIONS, detectIdeFromEnv } from '@qwen-code/qwen-code-core';

const getCliNodeExecutableMock = vi.hoisted(() =>
  vi.fn(() => process.execPath),
);

vi.mock('./utils/nodeRuntime.js', () => ({
  getCliNodeExecutable: getCliNodeExecutableMock,
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    detectIdeFromEnv: vi.fn(() => actual.IDE_DEFINITIONS.vscode),
  };
});

vi.mock('vscode', () => ({
  version: '1.94.0',
  window: {
    createOutputChannel: vi.fn(() => ({
      appendLine: vi.fn(),
    })),
    showInformationMessage: vi.fn(),
    createTerminal: vi.fn(() => ({
      show: vi.fn(),
      sendText: vi.fn(),
    })),
    onDidChangeActiveTextEditor: vi.fn(),
    activeTextEditor: undefined,
    tabGroups: {
      all: [],
      close: vi.fn(),
    },
    showTextDocument: vi.fn(),
    showWorkspaceFolderPick: vi.fn(),
    registerWebviewPanelSerializer: vi.fn(() => ({
      dispose: vi.fn(),
    })),
    registerWebviewViewProvider: vi.fn(() => ({
      dispose: vi.fn(),
    })),
  },
  workspace: {
    workspaceFolders: [],
    onDidCloseTextDocument: vi.fn(),
    registerTextDocumentContentProvider: vi.fn(),
    onDidChangeWorkspaceFolders: vi.fn(),
    onDidGrantWorkspaceTrust: vi.fn(),
    registerFileSystemProvider: vi.fn(() => ({
      dispose: vi.fn(),
    })),
  },
  commands: {
    registerCommand: vi.fn(),
    executeCommand: vi.fn(),
  },
  Uri: {
    joinPath: vi.fn(),
  },
  ExtensionMode: {
    Development: 1,
    Production: 2,
  },
  EventEmitter: vi.fn(() => ({
    event: vi.fn(),
    fire: vi.fn(),
    dispose: vi.fn(),
  })),
  extensions: {
    getExtension: vi.fn(),
  },
}));

/**
 * Runs the most recently registered `qwen-code.runQwenCode` command and
 * returns the command line it typed into the terminal.
 */
async function runTerminalCommand(
  context: vscode.ExtensionContext,
): Promise<string> {
  vi.mocked(context.globalState.get).mockReturnValue(true);
  (
    vscode.workspace as unknown as {
      workspaceFolders: vscode.WorkspaceFolder[];
    }
  ).workspaceFolders = [
    { name: 'only', index: 0, uri: { fsPath: '/workspace/only' } },
  ] as vscode.WorkspaceFolder[];
  vi.mocked(vscode.Uri.joinPath).mockReturnValue({
    fsPath: '/extension/dist/qwen-cli/cli.js',
  } as vscode.Uri);

  await activate(context);

  const command = vi
    .mocked(vscode.commands.registerCommand)
    .mock.calls.filter(([id]) => id === 'qwen-code.runQwenCode')
    .at(-1)?.[1] as (() => Promise<void>) | undefined;
  expect(command).toBeDefined();
  await command!();

  const terminal = vi.mocked(vscode.window.createTerminal).mock.results.at(-1)
    ?.value as { sendText: ReturnType<typeof vi.fn> };
  return terminal.sendText.mock.calls[0]?.[0] as string;
}

describe('activate', () => {
  let context: vscode.ExtensionContext;

  beforeEach(() => {
    vi.mocked(vscode.window.showInformationMessage).mockResolvedValue(
      undefined,
    );
    (
      vscode.workspace as unknown as {
        workspaceFolders: vscode.WorkspaceFolder[];
      }
    ).workspaceFolders = [];
    context = {
      subscriptions: [],
      environmentVariableCollection: {
        replace: vi.fn(),
        get: vi.fn(),
      },
      globalState: {
        get: vi.fn(),
        update: vi.fn(),
      },
      extensionUri: {
        fsPath: '/path/to/extension',
      },
      extension: {
        packageJSON: {
          version: '1.1.0',
        },
      },
      extensionMode: vscode.ExtensionMode.Production,
    } as unknown as vscode.ExtensionContext;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [vscode.ExtensionMode.Development, true],
    [vscode.ExtensionMode.Production, true],
  ] as const)(
    'sets subscription command visibility at cold activation for mode %s',
    async (extensionMode, enabled) => {
      Object.assign(context, { extensionMode });
      const execute = vi.mocked(vscode.commands.executeCommand);
      execute.mockClear();
      const createEditor = vi.spyOn(
        ChatProviderRegistry.prototype,
        'createEditorProvider',
      );
      await activate(context);
      expect(execute).toHaveBeenNthCalledWith(
        1,
        'setContext',
        'qwen-code.subscriptionEnabled',
        enabled,
      );
      expect(createEditor).not.toHaveBeenCalled();
    },
  );

  it('should show the info message on first activation', async () => {
    const showInformationMessageMock = vi
      .mocked(vscode.window.showInformationMessage)
      .mockResolvedValue(undefined as never);
    vi.mocked(context.globalState.get).mockReturnValue(undefined);
    vi.mocked(vscode.extensions.getExtension).mockReturnValue({
      packageJSON: { version: '1.1.0' },
    } as vscode.Extension<unknown>);
    await activate(context);
    expect(showInformationMessageMock).toHaveBeenCalledWith(
      'Qwen Code Companion extension successfully installed.',
    );
  });

  it('writes production logs to the Qwen Code Companion output channel', async () => {
    const appendLine = vi.fn();
    vi.mocked(vscode.window.createOutputChannel).mockReturnValue({
      appendLine,
    } as unknown as vscode.LogOutputChannel);

    await activate(context);

    expect(vscode.window.createOutputChannel).toHaveBeenCalledWith(
      'Qwen Code Companion',
    );
    expect(appendLine).toHaveBeenCalledWith('[INFO] Extension activated');
  });

  it('launches Qwen Code with the full multi-root workspace env', async () => {
    vi.mocked(context.globalState.get).mockReturnValue(true);
    const first = {
      name: 'first',
      index: 0,
      uri: { fsPath: '/workspace/first' },
    } as vscode.WorkspaceFolder;
    const second = {
      name: 'second',
      index: 1,
      uri: { fsPath: '/workspace/second' },
    } as vscode.WorkspaceFolder;
    (
      vscode.workspace as unknown as {
        workspaceFolders: vscode.WorkspaceFolder[];
      }
    ).workspaceFolders = [first, second];
    vi.mocked(vscode.window.showWorkspaceFolderPick).mockResolvedValue(second);
    vi.mocked(vscode.Uri.joinPath).mockReturnValue({
      fsPath: '/extension/dist/qwen-cli/cli.js',
    } as vscode.Uri);

    await activate(context);

    const command = vi
      .mocked(vscode.commands.registerCommand)
      .mock.calls.find(([id]) => id === 'qwen-code.runQwenCode')?.[1] as
      | (() => Promise<void>)
      | undefined;
    expect(command).toBeDefined();
    await command!();

    expect(vscode.window.createTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/workspace/second',
        env: {
          QWEN_CODE_IDE_WORKSPACE_PATH: JSON.stringify([
            '/workspace/first',
            '/workspace/second',
          ]),
        },
      }),
    );
    if (process.platform !== 'win32') {
      expect(getCliNodeExecutableMock).toHaveBeenLastCalledWith(
        '/workspace/second',
      );
    }
  });

  // The POSIX command line is built by the branch a Windows runner never
  // takes, so it is skipped there instead of asserted through a fake platform.
  it.skipIf(process.platform === 'win32')(
    'runs the terminal CLI with the resolved Node runtime',
    async () => {
      getCliNodeExecutableMock.mockReturnValueOnce('/opt/node/bin/node');

      const sent = await runTerminalCommand(context);

      expect(sent).toBe(
        "'/opt/node/bin/node' '/extension/dist/qwen-cli/cli.js'",
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'single-quotes a resolved Node path containing a space',
    async () => {
      getCliNodeExecutableMock.mockReturnValueOnce(
        '/home/My Projects/.nvm/versions/node/v24.15.0/bin/node',
      );

      const sent = await runTerminalCommand(context);

      expect(sent).toBe(
        "'/home/My Projects/.nvm/versions/node/v24.15.0/bin/node' '/extension/dist/qwen-cli/cli.js'",
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'escapes a single quote in a resolved Node path',
    async () => {
      getCliNodeExecutableMock.mockReturnValueOnce(
        "/home/user/quo'te dir/node",
      );

      const sent = await runTerminalCommand(context);

      expect(sent).toBe(
        "'/home/user/quo'\\''te dir/node' '/extension/dist/qwen-cli/cli.js'",
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps ELECTRON_RUN_AS_NODE when the host binary is the only runtime',
    async () => {
      getCliNodeExecutableMock.mockReturnValueOnce(process.execPath);

      const sent = await runTerminalCommand(context);

      expect(sent).toBe(
        `ELECTRON_RUN_AS_NODE=1 '${process.execPath}' '/extension/dist/qwen-cli/cli.js'`,
      );
    },
  );

  it('should not show the info message on subsequent activations', async () => {
    vi.mocked(context.globalState.get).mockReturnValue(true);
    vi.mocked(vscode.extensions.getExtension).mockReturnValue({
      packageJSON: { version: '1.1.0' },
    } as vscode.Extension<unknown>);
    await activate(context);
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
  });

  it('should register a handler for onDidGrantWorkspaceTrust', async () => {
    await activate(context);
    expect(vscode.workspace.onDidGrantWorkspaceTrust).toHaveBeenCalled();
  });

  it('should register the webview view provider for the sidebar position', async () => {
    await activate(context);

    const registerCalls = vi.mocked(vscode.window.registerWebviewViewProvider)
      .mock.calls;
    expect(registerCalls).toHaveLength(1);

    const viewIds = registerCalls.map((call) => call[0]);

    expect(viewIds).toContain('qwen-code.chatView.sidebar');
  });

  it('should launch the Qwen Code when the user clicks the button', async () => {
    const showInformationMessageMock = vi
      .mocked(vscode.window.showInformationMessage)
      .mockResolvedValue('Run Qwen Code' as never);
    vi.mocked(context.globalState.get).mockReturnValue(undefined);
    vi.mocked(vscode.extensions.getExtension).mockReturnValue({
      packageJSON: { version: '1.1.0' },
    } as vscode.Extension<unknown>);
    await activate(context);
    expect(showInformationMessageMock).toHaveBeenCalledWith(
      'Qwen Code Companion extension successfully installed.',
    );
  });

  describe('update notification', () => {
    beforeEach(() => {
      // Prevent the "installed" message from showing
      vi.mocked(context.globalState.get).mockReturnValue(true);
    });

    it('should show an update notification if a newer version is available', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [
            {
              extensions: [
                {
                  versions: [{ version: '1.2.0' }],
                },
              ],
            },
          ],
        }),
      } as Response);

      const showInformationMessageMock = vi.mocked(
        vscode.window.showInformationMessage,
      );

      await activate(context);

      expect(showInformationMessageMock).toHaveBeenCalledWith(
        'A new version (1.2.0) of the Qwen Code Companion extension is available.',
        'Update to latest version',
      );
    });

    it('should not show an update notification if the version is the same', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [
            {
              extensions: [
                {
                  versions: [{ version: '1.1.0' }],
                },
              ],
            },
          ],
        }),
      } as Response);

      const showInformationMessageMock = vi.mocked(
        vscode.window.showInformationMessage,
      );

      await activate(context);

      expect(showInformationMessageMock).not.toHaveBeenCalled();
    });

    it.each([
      {
        ide: IDE_DEFINITIONS.cloudshell,
      },
      { ide: IDE_DEFINITIONS.firebasestudio },
    ])('does not show the notification for $ide.name', async ({ ide }) => {
      vi.mocked(detectIdeFromEnv).mockReturnValue(ide);
      vi.mocked(context.globalState.get).mockReturnValue(undefined);
      const showInformationMessageMock = vi.mocked(
        vscode.window.showInformationMessage,
      );

      await activate(context);

      expect(showInformationMessageMock).not.toHaveBeenCalled();
    });

    it('should not show an update notification if the version is older', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [
            {
              extensions: [
                {
                  versions: [{ version: '1.0.0' }],
                },
              ],
            },
          ],
        }),
      } as Response);

      const showInformationMessageMock = vi.mocked(
        vscode.window.showInformationMessage,
      );

      await activate(context);

      expect(showInformationMessageMock).not.toHaveBeenCalled();
    });

    it('should execute the install command when the user clicks "Update"', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [
            {
              extensions: [
                {
                  versions: [{ version: '1.2.0' }],
                },
              ],
            },
          ],
        }),
      } as Response);
      vi.mocked(vscode.window.showInformationMessage).mockResolvedValue(
        'Update to latest version' as never,
      );
      const executeCommandMock = vi.mocked(vscode.commands.executeCommand);

      await activate(context);

      // Wait for the promise from showInformationMessage.then() to resolve
      await new Promise(process.nextTick);

      expect(executeCommandMock).toHaveBeenCalledWith(
        'workbench.extensions.installExtension',
        'qwenlm.qwen-code-vscode-ide-companion',
      );
    });

    it('should handle fetch errors gracefully', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: false,
        statusText: 'Internal Server Error',
      } as Response);

      const showInformationMessageMock = vi.mocked(
        vscode.window.showInformationMessage,
      );

      await activate(context);

      expect(showInformationMessageMock).not.toHaveBeenCalled();
    });
  });

  describe('diff vote command gate', () => {
    it('routes diff votes only when the managed diff has a request id', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: false,
        statusText: 'Internal Server Error',
      } as Response);

      const provider = {
        hasPendingPermission: vi.fn(() => true),
        respondToPendingPermission: vi.fn(),
        dispose: vi.fn(),
      };
      const registrySpy = vi
        .spyOn(ChatProviderRegistry.prototype, 'getPermissionAwareProviders')
        .mockReturnValue([provider] as never);

      await activate(context);

      const findHandler = (name: string) =>
        vi
          .mocked(vscode.commands.registerCommand)
          .mock.calls.find(([id]) => id === name)?.[1] as
          | ((uri?: unknown) => void)
          | undefined;
      const acceptHandler = findHandler('qwen.diff.accept');
      expect(acceptHandler).toBeDefined();

      const diffUri = {
        scheme: 'qwen-diff',
        fsPath: '/workspace/src/app.ts',
        toString: () => 'qwen-diff:///workspace/src/app.ts',
      };
      const hasDiff = vi
        .spyOn(DiffManager.prototype, 'hasDiff')
        .mockReturnValue(true);
      const getPermissionRequestId = vi
        .spyOn(DiffManager.prototype, 'getPermissionRequestId')
        .mockReturnValue('req-1');

      await acceptHandler!(diffUri);
      expect(provider.respondToPendingPermission).toHaveBeenCalledWith(
        'allow',
        { fromDiffEditor: true, permissionRequestId: 'req-1' },
      );

      provider.respondToPendingPermission.mockClear();
      const fileUri = {
        scheme: 'file',
        fsPath: '/workspace/src/app.ts',
        toString: () => 'file:///workspace/src/app.ts',
      };
      await acceptHandler!(fileUri);
      expect(provider.respondToPendingPermission).not.toHaveBeenCalled();

      getPermissionRequestId.mockReturnValue(undefined);
      await acceptHandler!(diffUri);
      expect(provider.respondToPendingPermission).not.toHaveBeenCalled();

      hasDiff.mockRestore();
      getPermissionRequestId.mockRestore();
      registrySpy.mockRestore();
    });

    // R3-7: the `!permissionRequestId` guard decides whether the diff editor
    // resolves the diff itself or hands the decision to the approval that owns
    // it. Only the provider half was pinned; without this, dropping the guard
    // would accept the diff *and* vote.
    it('leaves acceptDiff to the approval owner when the diff is request-bound', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: false,
        statusText: 'Internal Server Error',
      } as Response);

      const provider = {
        hasPendingPermission: vi.fn(() => true),
        respondToPendingPermission: vi.fn(),
        notifyPermissionDiffClosed: vi.fn(),
        dispose: vi.fn(),
      };
      const registrySpy = vi
        .spyOn(ChatProviderRegistry.prototype, 'getPermissionAwareProviders')
        .mockReturnValue([provider] as never);

      await activate(context);

      const acceptHandler = vi
        .mocked(vscode.commands.registerCommand)
        .mock.calls.find(([id]) => id === 'qwen.diff.accept')?.[1] as (
        uri?: unknown,
      ) => Promise<void>;
      const diffUri = {
        scheme: 'qwen-diff',
        fsPath: '/workspace/src/app.ts',
        toString: () => 'qwen-diff:///workspace/src/app.ts',
      };
      const hasDiff = vi
        .spyOn(DiffManager.prototype, 'hasDiff')
        .mockReturnValue(true);
      const getPermissionRequestId = vi
        .spyOn(DiffManager.prototype, 'getPermissionRequestId')
        .mockReturnValue('req-1');
      const acceptDiff = vi
        .spyOn(DiffManager.prototype, 'acceptDiff')
        .mockResolvedValue(undefined);

      await acceptHandler(diffUri);
      expect(acceptDiff).not.toHaveBeenCalled();

      getPermissionRequestId.mockReturnValue(undefined);
      await acceptHandler(diffUri);
      expect(acceptDiff).toHaveBeenCalledTimes(1);

      hasDiff.mockRestore();
      getPermissionRequestId.mockRestore();
      acceptDiff.mockRestore();
      registrySpy.mockRestore();
    });

    // R3-8: the reject half of the same gate. `qwen.diff.cancel` must resolve a
    // request-bound diff through the approval, not by cancelling the diff.
    it('routes a request-bound reject through the approval instead of cancelDiff', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: false,
        statusText: 'Internal Server Error',
      } as Response);

      const provider = {
        hasPendingPermission: vi.fn(() => true),
        respondToPendingPermission: vi.fn(),
        notifyPermissionDiffClosed: vi.fn(),
        dispose: vi.fn(),
      };
      const registrySpy = vi
        .spyOn(ChatProviderRegistry.prototype, 'getPermissionAwareProviders')
        .mockReturnValue([provider] as never);

      await activate(context);

      const cancelHandler = vi
        .mocked(vscode.commands.registerCommand)
        .mock.calls.find(([id]) => id === 'qwen.diff.cancel')?.[1] as (
        uri?: unknown,
      ) => Promise<void>;
      expect(cancelHandler).toBeDefined();

      const diffUri = {
        scheme: 'qwen-diff',
        fsPath: '/workspace/src/app.ts',
        toString: () => 'qwen-diff:///workspace/src/app.ts',
      };
      const hasDiff = vi
        .spyOn(DiffManager.prototype, 'hasDiff')
        .mockReturnValue(true);
      const getPermissionRequestId = vi
        .spyOn(DiffManager.prototype, 'getPermissionRequestId')
        .mockReturnValue('req-1');
      const cancelDiff = vi
        .spyOn(DiffManager.prototype, 'cancelDiff')
        .mockResolvedValue(undefined);

      await cancelHandler(diffUri);
      expect(cancelDiff).not.toHaveBeenCalled();
      expect(provider.respondToPendingPermission).toHaveBeenCalledWith(
        'cancel',
        { fromDiffEditor: true, permissionRequestId: 'req-1' },
      );

      provider.respondToPendingPermission.mockClear();
      getPermissionRequestId.mockReturnValue(undefined);
      await cancelHandler(diffUri);
      expect(cancelDiff).toHaveBeenCalledTimes(1);
      expect(provider.respondToPendingPermission).not.toHaveBeenCalled();

      hasDiff.mockRestore();
      getPermissionRequestId.mockRestore();
      cancelDiff.mockRestore();
      registrySpy.mockRestore();
    });
  });

  describe('permission diff dismissal fan-out', () => {
    // This subscription is the middle hop of the dismissal chain and the only
    // place the two ends connect; dropping it leaves the shell locked on a
    // diff the user already closed (#10557). Pin it by driving the listener
    // `activate` registers and asserting the fan-out reaches the provider.
    it('forwards a closed permission diff to every permission-aware provider', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: false,
        statusText: 'Internal Server Error',
      } as Response);

      const provider = {
        hasPendingPermission: vi.fn(() => false),
        respondToPendingPermission: vi.fn(),
        notifyPermissionDiffClosed: vi.fn(),
        dispose: vi.fn(),
      };
      const registrySpy = vi
        .spyOn(ChatProviderRegistry.prototype, 'getPermissionAwareProviders')
        .mockReturnValue([provider] as never);

      // `vscode.EventEmitter` is mocked as `vi.fn(() => ({ event: vi.fn(), … }))`,
      // so the handler registered on `diffManager.onDidClosePermissionDiff` lands
      // in that emitter's `event.mock.calls`. Clear prior activations, then drive
      // every listener captured by this one.
      vi.mocked(vscode.EventEmitter).mockClear();
      await activate(context);

      const emitters = vi
        .mocked(vscode.EventEmitter)
        .mock.results.map((r) => r.value) as unknown as Array<{
        event: { mock: { calls: unknown[][] } };
      }>;
      const listeners = emitters.flatMap((e) => {
        const calls = e.event.mock.calls;
        return calls.map((call) => call[0]) as Array<(arg: unknown) => void>;
      });
      expect(listeners.length).toBeGreaterThan(0);

      for (const listener of listeners) {
        try {
          listener({ permissionRequestId: 'req-1' });
        } catch {
          // Listeners on other emitters expect a different payload shape.
        }
      }

      expect(provider.notifyPermissionDiffClosed).toHaveBeenCalledWith('req-1');
      registrySpy.mockRestore();
    });
  });
});
