/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import { IDEServer } from './ide-server.js';
import semver from 'semver';
import { DiffContentProvider, DiffManager } from './diff-manager.js';
import { createLogger, logger, resetLoggerSink } from './utils/logger.js';
import {
  detectIdeFromEnv,
  IDE_DEFINITIONS,
  type IdeInfo,
} from '@qwen-code/qwen-code-core';
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import { WebViewProvider } from './webview/providers/WebViewProvider.js';
import { ChatProviderRegistry } from './webview/providers/ChatProviderRegistry.js';
import { registerChatViewProviders } from './webview/providers/chatViewRegistration.js';
import { registerNewCommands } from './commands/index.js';
import { ReadonlyFileSystemProvider } from './services/readonlyFileSystemProvider.js';
import { isWindows } from './utils/platform.js';
import { getCliNodeExecutable } from './utils/nodeRuntime.js';

// Keep the dormant daemon IDE adapter on the VSIX bundle path without wiring it
// into the active extension flow yet.
export { createSdkDaemonSessionFactory as __daemonIdeSessionFactoryForBundle } from './services/daemonIdeConnection.js';

const CLI_IDE_COMPANION_IDENTIFIER = 'qwenlm.qwen-code-vscode-ide-companion';
const INFO_MESSAGE_SHOWN_KEY = 'qwenCodeInfoMessageShown';
const IDE_WORKSPACE_PATH_ENV_VAR = 'QWEN_CODE_IDE_WORKSPACE_PATH';
export const DIFF_SCHEME = 'qwen-diff';

/**
 * IDE environments where the installation greeting is hidden.  In these
 * environments we either are pre-installed and the installation message is
 * confusing or we just want to be quiet.
 */
const HIDE_INSTALLATION_GREETING_IDES: ReadonlySet<IdeInfo['name']> = new Set([
  IDE_DEFINITIONS.firebasestudio.name,
  IDE_DEFINITIONS.cloudshell.name,
]);

let ideServer: IDEServer;
let outputChannel: vscode.OutputChannel;
let chatProviderRegistry: ChatProviderRegistry<WebViewProvider> | null = null;

async function checkForUpdates(
  context: vscode.ExtensionContext,
  log: (message: string) => void,
) {
  try {
    const currentVersion = context.extension.packageJSON.version;

    // Fetch extension details from the VSCode Marketplace.
    const response = await fetch(
      'https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json;api-version=7.1-preview.1',
        },
        body: JSON.stringify({
          filters: [
            {
              criteria: [
                {
                  filterType: 7, // Corresponds to ExtensionName
                  value: CLI_IDE_COMPANION_IDENTIFIER,
                },
              ],
            },
          ],
          // See: https://learn.microsoft.com/en-us/azure/devops/extend/gallery/apis/hyper-linking?view=azure-devops
          // 946 = IncludeVersions | IncludeFiles | IncludeCategoryAndTags |
          //       IncludeShortDescription | IncludePublisher | IncludeStatistics
          flags: 946,
        }),
      },
    );

    if (!response.ok) {
      log(
        `Failed to fetch latest version info from marketplace: ${response.statusText}`,
      );
      return;
    }

    const data = await response.json();
    const extension = data?.results?.[0]?.extensions?.[0];
    // The versions are sorted by date, so the first one is the latest.
    const latestVersion = extension?.versions?.[0]?.version;

    if (latestVersion && semver.gt(latestVersion, currentVersion)) {
      const selection = await vscode.window.showInformationMessage(
        `A new version (${latestVersion}) of the Qwen Code Companion extension is available.`,
        'Update to latest version',
      );
      if (selection === 'Update to latest version') {
        // The install command will update the extension if a newer version is found.
        await vscode.commands.executeCommand(
          'workbench.extensions.installExtension',
          CLI_IDE_COMPANION_IDENTIFIER,
        );
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`Error checking for extension updates: ${message}`);
  }
}

export async function activate(context: vscode.ExtensionContext) {
  await vscode.commands.executeCommand(
    'setContext',
    'qwen-code.subscriptionEnabled',
    true,
  );
  outputChannel = vscode.window.createOutputChannel('Qwen Code Companion');
  createLogger(outputChannel, redactLogCredentials);
  logger.info('Extension activated');

  checkForUpdates(context, logger.info);

  // Create and register readonly file system provider
  // The provider registers itself as a singleton in the constructor
  const readonlyProvider = new ReadonlyFileSystemProvider();
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(
      ReadonlyFileSystemProvider.getScheme(),
      readonlyProvider,
      { isCaseSensitive: true, isReadonly: true },
    ),
    readonlyProvider,
  );
  logger.info('Readonly file system provider registered');

  chatProviderRegistry = new ChatProviderRegistry(
    () => new WebViewProvider(context, context.extensionUri),
  );

  const diffContentProvider = new DiffContentProvider();
  const diffManager = new DiffManager(
    logger.info,
    diffContentProvider,
    // Delay when any chat surface has a pending permission drawer
    () =>
      chatProviderRegistry
        ?.getPermissionAwareProviders()
        .some((p) => p.hasPendingPermission()) ?? false,
    // Suppress diffs when active mode is auto or yolo in any chat surface
    () => {
      const providers =
        chatProviderRegistry
          ?.getPermissionAwareProviders()
          .filter((p) => typeof p.shouldSuppressDiff === 'function') ?? [];
      if (providers.length === 0) {
        return false;
      }
      return providers.every((p) => p.shouldSuppressDiff());
    },
  );

  // Helper function to create a new WebView provider instance
  const createWebViewProvider = (): WebViewProvider =>
    chatProviderRegistry!.createEditorProvider();

  const createViewProvider = (): WebViewProvider =>
    chatProviderRegistry!.createViewProvider();

  registerChatViewProviders({
    context,
    createViewProvider,
  });

  // Register WebView panel serializer for persistence across reloads
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer('qwenCode.chat', {
      async deserializeWebviewPanel(
        webviewPanel: vscode.WebviewPanel,
        state: unknown,
      ) {
        logger.log(
          '[Extension] Deserializing WebView panel with state:',
          state,
        );

        // Create a new provider for the restored panel
        const provider = createWebViewProvider();
        logger.log('[Extension] Provider created for deserialization');

        // Restore state if available BEFORE restoring the panel
        if (state && typeof state === 'object') {
          logger.log('[Extension] Restoring state:', state);
          provider.restoreState(
            state as {
              conversationId: string | null;
              agentInitialized: boolean;
            },
          );
        } else {
          logger.log('[Extension] No state to restore or invalid state');
        }

        await provider.restorePanel(webviewPanel);
        logger.log('[Extension] Panel restore completed');

        logger.info('WebView panel restored from serialization');
      },
    }),
  );

  // Register newly added commands via commands module
  registerNewCommands(
    context,
    logger.info,
    diffManager,
    () => chatProviderRegistry?.getEditorProviders() ?? [],
    createWebViewProvider,
    outputChannel,
  );

  // Register copy commands for webview context menu
  // Only send to the first provider with an active webview (the one the user right-clicked)
  const sendCopyToActive = (action: string) => {
    for (const provider of chatProviderRegistry?.getPermissionAwareProviders() ??
      []) {
      if (provider.sendCopyCommand(action)) {
        break;
      }
    }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('qwen-code.copyMessage', () =>
      sendCopyToActive('copyMessage'),
    ),
    vscode.commands.registerCommand('qwen-code.copyAllMessages', () =>
      sendCopyToActive('copyAllMessages'),
    ),
    vscode.commands.registerCommand('qwen-code.copyLastReply', () =>
      sendCopyToActive('copyLastReply'),
    ),
  );

  context.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.uri.scheme === DIFF_SCHEME) {
        diffManager.cancelDiff(doc.uri);
      }
    }),
    // Closing a permission diff by hand is not a vote. Tell every chat surface
    // so the one holding that request can show the edit again instead of
    // leaving the user to approve or reject something they can no longer look
    // at (#10557).
    diffManager.onDidClosePermissionDiff(({ permissionRequestId }) => {
      try {
        const providers =
          chatProviderRegistry?.getPermissionAwareProviders() ?? [];
        if (providers.length === 0) {
          // The only silent drop on the dismissal chain with nothing below it:
          // no chat surface is listening, so the request's owner never learns
          // the diff is gone. Log it the way the open direction does (#10557).
          logger.log(
            '[Extension] Permission diff closed, no permission-aware provider to notify',
          );
          return;
        }
        for (const provider of providers) {
          provider.notifyPermissionDiffClosed(permissionRequestId);
        }
      } catch (err) {
        // A disposed or half-torn-down surface must not take down the emitter
        // and with it every other surface's notification, the same way the
        // vote commands above guard their fan-out.
        logger.warn('[Extension] Permission diff close fan-out failed:', err);
      }
    }),
    vscode.workspace.registerTextDocumentContentProvider(
      DIFF_SCHEME,
      diffContentProvider,
    ),
    vscode.commands.registerCommand(
      'qwen.diff.accept',
      async (uri?: vscode.Uri) => {
        const docUri = uri ?? vscode.window.activeTextEditor?.document.uri;
        const isManagedDiff =
          docUri?.scheme === DIFF_SCHEME && diffManager.hasDiff(docUri);
        const permissionRequestId = isManagedDiff
          ? diffManager.getPermissionRequestId(docUri)
          : undefined;
        if (docUri && isManagedDiff && !permissionRequestId) {
          await diffManager.acceptDiff(docUri);
        }
        // If any chat surface is requesting permission, actively select allow (prefer once)
        try {
          if (permissionRequestId) {
            for (const provider of chatProviderRegistry?.getPermissionAwareProviders() ??
              []) {
              provider.respondToPendingPermission('allow', {
                fromDiffEditor: true,
                permissionRequestId,
              });
            }
          }
        } catch (err) {
          logger.warn('[Extension] Auto-allow on diff.accept failed:', err);
        }
        logger.log('[Extension] Diff accepted');
      },
    ),
    vscode.commands.registerCommand(
      'qwen.diff.cancel',
      async (uri?: vscode.Uri) => {
        const docUri = uri ?? vscode.window.activeTextEditor?.document.uri;
        const isManagedDiff =
          docUri?.scheme === DIFF_SCHEME && diffManager.hasDiff(docUri);
        const permissionRequestId = isManagedDiff
          ? diffManager.getPermissionRequestId(docUri)
          : undefined;
        if (docUri && isManagedDiff && !permissionRequestId) {
          await diffManager.cancelDiff(docUri);
        }
        // If any chat surface is requesting permission, actively select reject/cancel
        try {
          if (permissionRequestId) {
            for (const provider of chatProviderRegistry?.getPermissionAwareProviders() ??
              []) {
              provider.respondToPendingPermission('cancel', {
                fromDiffEditor: true,
                permissionRequestId,
              });
            }
          }
        } catch (err) {
          logger.warn('[Extension] Auto-reject on diff.cancel failed:', err);
        }
        logger.log('[Extension] Diff cancelled');
      },
    ),
    vscode.commands.registerCommand('qwen.diff.closeAll', async () => {
      try {
        await diffManager.closeAll();
      } catch (err) {
        logger.warn('[Extension] qwen.diff.closeAll failed:', err);
      }
    }),
    vscode.commands.registerCommand('qwen.diff.suppressBriefly', async () => {
      try {
        diffManager.suppressFor(1200);
      } catch (err) {
        logger.warn('[Extension] qwen.diff.suppressBriefly failed:', err);
      }
    }),
  );

  ideServer = new IDEServer(logger.info, diffManager);
  try {
    await ideServer.start(context);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(`Failed to start IDE server: ${message}`);
  }

  const infoMessageEnabled = !HIDE_INSTALLATION_GREETING_IDES.has(
    detectIdeFromEnv().name,
  );

  if (!context.globalState.get(INFO_MESSAGE_SHOWN_KEY) && infoMessageEnabled) {
    void vscode.window.showInformationMessage(
      'Qwen Code Companion extension successfully installed.',
    );
    context.globalState.update(INFO_MESSAGE_SHOWN_KEY, true);
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      ideServer.syncEnvVars();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      ideServer.syncEnvVars();
    }),
    vscode.commands.registerCommand(
      'qwen-code.runQwenCode',
      async (
        location?:
          | vscode.TerminalLocation
          | vscode.TerminalEditorLocationOptions,
      ) => {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
          vscode.window.showInformationMessage(
            'No folder open. Please open a folder to run Qwen Code.',
          );
          return;
        }

        let selectedFolder: vscode.WorkspaceFolder | undefined;
        if (workspaceFolders.length === 1) {
          selectedFolder = workspaceFolders[0];
        } else {
          selectedFolder = await vscode.window.showWorkspaceFolderPick({
            placeHolder: 'Select a folder to run Qwen Code in',
          });
        }

        if (selectedFolder) {
          const cliEntry = vscode.Uri.joinPath(
            context.extensionUri,
            'dist',
            'qwen-cli',
            'cli.js',
          ).fsPath;

          const terminalOptions: vscode.TerminalOptions = {
            name: `Qwen Code (${selectedFolder.name})`,
            cwd: selectedFolder.uri.fsPath,
            env: {
              [IDE_WORKSPACE_PATH_ENV_VAR]: JSON.stringify(
                workspaceFolders.map((folder) => folder.uri.fsPath),
              ),
            },
            location,
          };

          let qwenCmd: string;

          if (isWindows) {
            // On Windows, try multiple strategies to find a Node.js runtime:
            // 1. Check if VSCode ships a standalone node.exe alongside Code.exe
            // 2. Check VSCode's internal Node.js in resources directory
            // 3. Fall back to using Code.exe with ELECTRON_RUN_AS_NODE=1
            const quoteCmd = (s: string) => `"${s.replace(/"/g, '""')}"`;
            const cliQuoted = quoteCmd(cliEntry);
            // TODO: @yiliang114, temporarily run through node, and later hope to decouple from the local node
            qwenCmd = `node ${cliQuoted}`;
            terminalOptions.shellPath = process.env.ComSpec;
          } else {
            // macOS/Linux: All VSCode-like IDEs (VSCode, Cursor, Windsurf, etc.)
            // are Electron-based, so running a Node.js script through the IDE's
            // own binary needs ELECTRON_RUN_AS_NODE=1. On Linux a system Node
            // is preferred instead (#19263), and then that variable is noise.
            const nodeExecutable = getCliNodeExecutable(
              selectedFolder.uri.fsPath,
            );
            // Single quotes stop $, backtick and backslash expansion that
            // double quotes leave active; a Node under a space-containing
            // path (common with nvm) would otherwise word-split.
            const quotePosix = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
            const baseCmd = `${quotePosix(nodeExecutable)} ${quotePosix(cliEntry)}`;
            qwenCmd =
              nodeExecutable === process.execPath
                ? `ELECTRON_RUN_AS_NODE=1 ${baseCmd}`
                : baseCmd;
          }

          const terminal = vscode.window.createTerminal(terminalOptions);
          terminal.show();
          terminal.sendText(qwenCmd);
        }
      },
    ),
    vscode.commands.registerCommand('qwen-code.showNotices', async () => {
      const noticePath = vscode.Uri.joinPath(
        context.extensionUri,
        'NOTICES.txt',
      );
      await vscode.window.showTextDocument(noticePath);
    }),
  );
}

export async function deactivate(): Promise<void> {
  logger.info('Extension deactivated');
  try {
    if (ideServer) {
      await ideServer.stop();
    }
    chatProviderRegistry?.disposeAll();
    chatProviderRegistry = null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(`Failed to stop IDE server during deactivation: ${message}`);
  } finally {
    if (outputChannel) {
      resetLoggerSink();
      outputChannel.dispose();
    }
  }
}
