/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import { DaemonClient } from '@qwen-code/sdk/daemon';
import { runNativeSubscriptionAction } from '../handlers/native-subscription-auth.js';
import { execFile } from 'child_process';
import { existsSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { QwenAgentManager } from '../../services/qwenAgentManager.js';
import { ConversationStore } from '../../services/conversationStore.js';
import type { AvailableCommand, ModelInfo } from '@agentclientprotocol/sdk';
import { PanelManager, getLocalResourceRoots } from './PanelManager.js';
import { MessageHandler } from './MessageHandler.js';
import type { AccountInfoResult } from '../handlers/AuthMessageHandler.js';
import { WebViewContent } from './WebViewContent.js';
import { getFileName } from '../utils/webviewUtils.js';
import { truncatePanelTitle } from '../utils/panelTitleUtils.js';
import { createImagePathResolver } from '../utils/imageHandler.js';
import { isDiscontinuedModel } from '../utils/discontinuedModel.js';
import { type ApprovalModeValue } from '../../types/approvalModeValueTypes.js';
import { isAuthenticationRequiredError } from '../../utils/authErrors.js';
import { getErrorMessage } from '../../utils/errorMessage.js';
import {
  applyProviderInstallPlanToFile,
  snapshotSettingsForRollback,
  resolveProviderSettings,
  restoreSettingsSnapshot,
  writeCodingPlanConfig,
  readQwenSettingsForVSCode,
  clearPersistedAuth,
} from '../../services/settingsWriter.js';
import {
  AuthType,
  buildInstallPlan,
  getModelsForProviderProtocol,
  type ProviderProtocolConfig,
  parseInsightMessage,
  type ModelProvidersConfig,
} from '@qwen-code/qwen-code-core';
import { AUTH_ENV_MAPPINGS } from '@qwen-code/qwen-code-core/models/constants.js';
import { isLogLevel, logger } from '../../utils/logger.js';
import {
  QwenDaemonProcess,
  type QwenDaemonListenerHandle,
} from '../../services/qwenDaemonProcess.js';
import { isLoopbackHostname } from '../../services/daemonIdeConnection.js';
import { probePreAuthHostGateRejection } from './preAuthHostGateProbe.js';
import {
  DAEMON_PROXY_BASE_URL,
  DAEMON_PROXY_TRANSPORT,
} from '../daemonProxyProtocol.js';
import { WebviewDaemonProxy } from './webviewDaemonProxy.js';

/** Threshold (ms) before a completed task triggers a notification. */
const LONG_TASK_THRESHOLD_MS = 20_000;
const MAX_WEBVIEW_LOG_LENGTH = 10_000;

const daemonProcesses = new WeakMap<
  vscode.ExtensionContext,
  QwenDaemonProcess
>();

function getDaemonProcess(context: vscode.ExtensionContext): QwenDaemonProcess {
  const current = daemonProcesses.get(context);
  if (current) return current;
  const daemon = new QwenDaemonProcess();
  daemonProcesses.set(context, daemon);
  context.subscriptions.push(daemon);
  return daemon;
}

/** Possible tab-dot colours. */
const DotColor = {
  /** Task completed while tab was not active. */
  Orange: 'orange',
} as const;
type DotColor = (typeof DotColor)[keyof typeof DotColor];

/** Asset file names for tab dot icon states. */
const DOT_ICON: Record<DotColor | 'default', string> = {
  orange: 'icon-orange.png',
  default: 'icon.png',
};

const AUTH_RELATED_QWEN_SETTINGS = [
  'qwen-code.provider',
  'qwen-code.apiKey',
  'qwen-code.codingPlanRegion',
] as const;

export function resolveQwenCliEntryPath(
  extensionUri: vscode.Uri,
  extensionMode: vscode.ExtensionMode | undefined,
): string {
  if (extensionMode === vscode.ExtensionMode.Development) {
    const devCliEntry = path.resolve(
      extensionUri.fsPath,
      '..',
      '..',
      'scripts',
      'dev.js',
    );
    if (existsSync(devCliEntry)) {
      return devCliEntry;
    }
  }

  return vscode.Uri.joinPath(extensionUri, 'dist', 'qwen-cli', 'cli.js').fsPath;
}

function isInsightCommand(command: string): boolean {
  const [firstToken = ''] = command.trim().split(/\s+/, 1);
  return firstToken.replace(/^\/+/, '') === 'insight';
}

const WEB_SHELL_SESSION_STATE_PREFIX = 'qwenCode.webShellSessionId:';

function getRestorableDaemonSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const sessionId = value.trim();
  if (
    !sessionId ||
    /^conv_/i.test(sessionId) ||
    /^temp(?:$|[-_])/i.test(sessionId)
  ) {
    return undefined;
  }
  return sessionId;
}

function webShellSessionStateKey(workspaceCwd: string): string {
  return `${WEB_SHELL_SESSION_STATE_PREFIX}${workspaceCwd}`;
}

function decodePercentSequencesOnce(value: string): string {
  return value.replace(/(?:%[0-9a-fA-F]{2})+/g, (segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
}

function isPublicAccountBaseUrlPath(pathname: string): boolean {
  let decoded = pathname;
  for (let pass = 0; pass < 16; pass += 1) {
    if (
      /:\/\//.test(decoded) ||
      decoded.includes('\\') ||
      /\/\/[^/]*:[^/]*@/.test(decoded)
    ) {
      return false;
    }
    const next = decodePercentSequencesOnce(decoded);
    if (next === decoded) {
      return true;
    }
    decoded = next;
  }
  return false;
}

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function sanitizeAccountBaseUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed) || trimmed.includes('\\')) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (!isPublicAccountBaseUrlPath(parsed.pathname)) {
      return null;
    }
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    const sanitized = parsed.toString();
    return !trimmed.endsWith('/') && sanitized.endsWith('/')
      ? sanitized.slice(0, -1)
      : sanitized;
  } catch {
    return null;
  }
}

function resolveAuthEnvFallback(
  authType: string | null,
  settingsEnv?: Record<string, unknown>,
): { envKey: string | null; baseUrl: string | null } {
  if (!authType || !Object.hasOwn(AUTH_ENV_MAPPINGS, authType)) {
    return { envKey: null, baseUrl: null };
  }
  const mapping = AUTH_ENV_MAPPINGS[authType as keyof typeof AUTH_ENV_MAPPINGS];
  const readEnv = (key: string): string | undefined => {
    const fromSettings = settingsEnv?.[key];
    if (typeof fromSettings === 'string' && fromSettings.trim()) {
      return fromSettings.trim();
    }
    const fromProcess = process.env[key];
    return typeof fromProcess === 'string' && fromProcess.trim()
      ? fromProcess.trim()
      : undefined;
  };
  const envKey =
    mapping.apiKey.find((key) => readEnv(key) !== undefined) ?? null;
  const rawBaseUrl = mapping.baseUrl
    .map((key) => readEnv(key))
    .find((value) => value !== undefined);
  return {
    envKey,
    baseUrl: sanitizeAccountBaseUrl(rawBaseUrl),
  };
}

export class WebViewProvider {
  private panelManager: PanelManager;
  private messageHandler: MessageHandler;
  private agentManager: QwenAgentManager;
  private conversationStore: ConversationStore;
  private daemonProcess: QwenDaemonProcess;
  private subscriptionRuntime?: {
    client: DaemonClient;
    workspaceCwd: string;
    sessionId?: string;
  };
  private subscriptionAuth?: AbortController;
  private subscriptionModelKey?: string;
  private sidebarSubscription?: {
    id: string;
    owner: NonNullable<WebViewProvider['subscriptionRuntime']>;
    controller: AbortController;
    activating?: boolean;
  };
  private readonly subscriptionRuntimeWaiters = new Set<
    (error?: Error) => void
  >();
  private subscriptionRuntimeFailure: Error | null = null;
  /** Daemon subscriptions held by the most recent successful bootstrap. */
  private daemonListenerHandles: QwenDaemonListenerHandle[] = [];
  /**
   * Daemon client identity for this host. The daemon uses it to attribute
   * session-scoped requests, so it has to stay stable across webview reloads
   * (a reload re-runs the bootstrap) while staying distinct per chat host.
   */
  private readonly daemonClientId = `vscode-${randomUUID()}`;
  private disposables: vscode.Disposable[] = [];
  private agentInitialized = false; // Track if agent has been initialized
  private isSyncingToVSCode = false; // Guard to prevent config change loop
  private readonly webShellPermissionOwners = new Map<vscode.Webview, string>();
  private readonly daemonProxy = new WebviewDaemonProxy();
  // Track current ACP mode id to influence permission/diff behavior
  private currentModeId: ApprovalModeValue | null = null;
  private authState: boolean | null = null;
  /** Global tracker: the provider whose webview most recently received a contextmenu event */
  private static lastContextMenuProvider: WebViewProvider | null = null;
  /** Cached available commands for re-sending on webview ready */
  private cachedAvailableCommands: AvailableCommand[] | null = null;
  /** Cached available skills for re-sending on webview ready */
  private cachedAvailableSkills: string[] | null = null;
  /** Cached available models for re-sending on webview ready */
  private cachedAvailableModels: ModelInfo[] | null = null;
  /** Model to apply once a new editor-tab session is initialized */
  private initialModelId: string | null = null;
  /** Reference to a WebviewView webview when attached via attachToView */
  private attachedWebview: vscode.Webview | null = null;
  /**
   * Whether this provider is hosted inside the Activity Bar sidebar.
   * When true, "New Session" resets the conversation in-place instead of opening
   * a new editor tab.
   */
  private isViewHost = false;
  private isReconnecting = false;
  /** Timer for the deferred auto-auth launch inside doInitializeAgentConnection */
  private autoAuthTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether an explicit interactive auth flow is currently active */
  private authFlowActive = false;
  /** Timestamp (ms) when the current agent task started (first stream chunk) */
  private agentStartTime: number | null = null;
  /** Current tab-dot state: null = no dot, 'orange' = task done. */
  private dotState: DotColor | null = null;
  /** Guard: idle notification already sent for the current task (prevents multi-turn duplicates) */
  private idleNotificationSent = false;

  constructor(
    private context: vscode.ExtensionContext,
    private extensionUri: vscode.Uri,
  ) {
    this.daemonProcess = getDaemonProcess(context);
    this.agentManager = new QwenAgentManager();
    this.conversationStore = new ConversationStore(context);
    this.panelManager = new PanelManager(extensionUri, () => {
      for (const webview of this.webShellPermissionOwners.keys()) {
        if (webview !== this.attachedWebview) {
          this.webShellPermissionOwners.delete(webview);
        }
      }
      this.daemonProxy.unbindExcept(this.attachedWebview);
      this.subscriptionAuth?.abort();
      this.subscriptionRuntime = undefined;
      this.settleSubscriptionRuntime(new Error('Qwen Code view closed.'));
      // Disconnect the ACP agent process to prevent orphan processes
      this.agentManager.disconnect();
      this.disposables.forEach((d) => d.dispose());
    });
    this.messageHandler = new MessageHandler(
      this.agentManager,
      this.conversationStore,
      null,
      (message) => this.sendMessageToWebView(message),
    );

    this.messageHandler.setSubscriptionAuthHandler((action) =>
      this.handleSubscriptionAuth(action),
    );

    this.messageHandler.setAccountInfoHandler(() =>
      this.handleGetAccountInfo(),
    );

    // Set auth interactive handler — interactive auth flow (QuickPick → InputBox → write settings → daemon reload)
    this.messageHandler.setAuthInteractiveHandler(
      async (providerConfig, inputs) => {
        await this.handleAuthInteractive(providerConfig, inputs);
      },
    );

    // Watch for auth-related VSCode settings changes — auto-sync and reload daemon.
    // The isSyncingToVSCode guard prevents a loop when we programmatically populate VSCode settings.
    const configChangeDisposable = vscode.workspace.onDidChangeConfiguration(
      async (e) => {
        const authSettingsChanged = AUTH_RELATED_QWEN_SETTINGS.some((setting) =>
          e.affectsConfiguration(setting),
        );

        if (authSettingsChanged && !this.isSyncingToVSCode) {
          logger.log(
            '[WebViewProvider] Auth-related qwen-code settings changed by user, syncing...',
          );
          const synced = await this.syncVSCodeSettingsToQwenConfig();
          if (synced) {
            const owner = this.subscriptionRuntime;
            if (owner) {
              try {
                await this.reloadDaemonWorkspace(owner);
                if (this.isSameDaemonRuntime(owner)) {
                  await this.refreshDaemonAuthState(owner);
                }
              } catch (err) {
                logger.error(
                  '[WebViewProvider] Daemon reload after settings change failed:',
                  err,
                );
              }
            }
          } else if (
            (this.subscriptionRuntime || this.authState === true) &&
            e.affectsConfiguration('qwen-code.apiKey')
          ) {
            // Only de-auth when qwen-code.apiKey itself was cleared.
            // Other auth-related settings (provider, codingPlanRegion) returning
            // synced=false is normal for api-key providers — those are managed by
            // the interactive auth flow, not VS Code Settings sync.
            const apiKey = vscode.workspace
              .getConfiguration('qwen-code')
              .get<string>('apiKey', '');
            if (!apiKey) {
              logger.log(
                '[WebViewProvider] apiKey cleared — de-authenticating and clearing persisted credentials',
              );
              clearPersistedAuth();
              const owner = this.subscriptionRuntime;
              if (owner) {
                try {
                  await this.reloadDaemonWorkspace(owner);
                } catch (err) {
                  logger.warn(
                    '[WebViewProvider] Daemon reload after clearing apiKey failed:',
                    err,
                  );
                }
              }
              this.authState = false;
              this.sendMessageToWebView({
                type: 'authState',
                data: { authenticated: false },
              });
            }
          }
        }
      },
    );
    this.disposables.push(configChangeDisposable);

    // Setup file watchers for cache invalidation
    const fileWatcherDisposable = this.messageHandler.setupFileWatchers();
    this.disposables.push(fileWatcherDisposable);

    // Setup agent callbacks
    this.agentManager.onMessage((message) => {
      // Do not suppress messages during checkpoint saves.
      // Checkpoint persistence now writes directly to disk and should not
      // generate ACP session/update traffic. Suppressing here could drop
      // legitimate history replay messages (e.g., session/load) or
      // assistant replies when a new prompt starts while an async save is
      // still finishing.
      if (message.source?.startsWith('background_notification')) {
        // Prefer the originating ACP session id (forwarded on the message)
        // over the currently active conversation. The notification was
        // generated using the originating conversation's full chat history
        // as context; persisting it under whichever conversation is active
        // *now* would leak that context into an unrelated conversation if
        // the user switched panels between triggering the background task
        // and the notification being delivered.
        const conversationId =
          message.sessionId ??
          this.conversationStore.getCurrentConversationId();
        if (conversationId) {
          void this.conversationStore
            .addMessage(conversationId, message)
            .catch((error) => {
              logger.warn(
                '[WebViewProvider] Failed to persist background notification:',
                error,
              );
            });
        }
      }
      this.sendMessageToWebView({
        type: 'message',
        data: message,
      });
    });

    this.agentManager.onStreamChunk((chunk: string) => {
      // Always forward stream chunks; do not gate on checkpoint saves.
      // See note in onMessage() above.
      if (this.agentStartTime === null) {
        this.agentStartTime = Date.now();
      }
      this.messageHandler.appendStreamContent(chunk);
      this.sendMessageToWebView({
        type: 'streamChunk',
        data: { chunk },
      });
    });

    // Setup thought chunk handler
    this.agentManager.onThoughtChunk((chunk: string) => {
      // Always forward thought chunks; do not gate on checkpoint saves.
      this.messageHandler.appendStreamContent(chunk);
      this.sendMessageToWebView({
        type: 'thoughtChunk',
        data: { chunk },
      });
    });

    this.agentManager.onSlashCommandNotification((event) => {
      if (isInsightCommand(event.command) && event.messageType === 'error') {
        this.sendMessageToWebView({
          type: 'insightProgressCleared',
          data: {},
        });
      }

      // Try to parse as structured insight message
      if (isInsightCommand(event.command) && event.messageType === 'info') {
        const parsed = parseInsightMessage(event.message);
        if (parsed?.type === 'insight_progress') {
          this.sendMessageToWebView({
            type: 'insightProgress',
            data: {
              stage: parsed.stage,
              progress: parsed.progress,
              detail: parsed.detail,
            },
          });
          return;
        }

        if (parsed?.type === 'insight_ready') {
          this.sendMessageToWebView({
            type: 'insightReportReady',
            data: {
              path: parsed.path,
            },
          });
          return;
        }
      }

      const chunk = event.message.endsWith('\n')
        ? event.message
        : `${event.message}\n`;
      this.messageHandler.appendStreamContent(chunk);
      this.sendMessageToWebView({
        type: 'streamChunk',
        data: { chunk },
      });
    });

    // Forward raw ACP session/update notifications for the WebShell transcript UI.
    this.agentManager.onTranscriptUpdate((notification) => {
      this.sendMessageToWebView({
        type: 'transcriptUpdate',
        data: notification,
      });
    });

    // Surface available modes and current mode (from ACP initialize)
    this.agentManager.onModeInfo((info) => {
      try {
        const current = info?.currentModeId ?? null;
        this.currentModeId = current;
      } catch (_error) {
        // Ignore error when parsing mode info
      }
      this.sendMessageToWebView({
        type: 'modeInfo',
        data: info || {},
      });
    });

    // Surface mode changes (from ACP or immediate set_mode response)
    this.agentManager.onModeChanged((modeId) => {
      try {
        this.currentModeId = modeId;
      } catch (_error) {
        // Ignore error when setting mode id
      }
      this.sendMessageToWebView({
        type: 'modeChanged',
        data: { modeId },
      });
    });

    this.agentManager.onUsageUpdate((stats) => {
      this.sendMessageToWebView({
        type: 'usageStats',
        data: stats,
      });
    });

    this.agentManager.onModelInfo((info) => {
      this.sendMessageToWebView({
        type: 'modelInfo',
        data: info,
      });
    });

    // Surface model changes (primarily from set_model response path)
    this.agentManager.onModelChanged((model) => {
      this.sendMessageToWebView({
        type: 'modelChanged',
        data: { model },
      });
    });

    // Surface available commands (from ACP available_commands_update)
    this.agentManager.onAvailableCommands((commands) => {
      this.cachedAvailableCommands = commands;
      this.sendMessageToWebView({
        type: 'availableCommands',
        data: { commands },
      });
    });

    // Surface available skills for the /skills secondary picker
    this.agentManager.onAvailableSkills((skills) => {
      this.cachedAvailableSkills = skills;
      this.sendMessageToWebView({
        type: 'availableSkills',
        data: { skills },
      });
    });

    // Surface available models (from session/new response)
    this.agentManager.onAvailableModels((models) => {
      logger.log(
        '[WebViewProvider] onAvailableModels received, sending to webview:',
        models,
      );
      // Cache models for re-sending when webview becomes ready
      this.cachedAvailableModels = models;
      this.sendMessageToWebView({
        type: 'availableModels',
        data: { models },
      });
    });

    // Setup end-turn handler from ACP stopReason notifications
    this.agentManager.onEndTurn((reason, source) => {
      // Ensure WebView exits streaming state even if no explicit streamEnd was emitted elsewhere
      const data: {
        timestamp: number;
        reason: string;
        source?: string;
      } = {
        timestamp: Date.now(),
        reason: reason || 'end_turn',
      };
      if (source) {
        data.source = source;
      }
      this.sendMessageToWebView({
        type: 'streamEnd',
        data,
      });
      // Fire the idle notification from here (authoritative "task done" event) rather
      // than relying on the webview's isStreaming transition, which fires on every
      // intermediate streamEnd in multi-tool-call sequences and on cancellation.
      if (source !== 'background_notification') {
        this.handleAgentIdle();
      }
    });

    // Note: Tool call updates are handled in handleSessionUpdate within QwenAgentManager
    // and sent via onStreamChunk callback
    this.agentManager.onToolCall((update) => {
      // Always surface tool calls; they are part of the live assistant flow.
      // Cast update to access sessionUpdate property
      const updateData = update as unknown as Record<string, unknown>;

      // Determine message type from sessionUpdate field
      // If sessionUpdate is missing, infer from content:
      // - If has kind/title/rawInput, it's likely initial tool_call
      // - If only has status/content updates, it's tool_call_update
      let messageType = updateData.sessionUpdate as string | undefined;
      if (!messageType) {
        // Infer type: if has kind or title, assume initial call; otherwise update
        if (updateData.kind || updateData.title || updateData.rawInput) {
          messageType = 'tool_call';
        } else {
          messageType = 'tool_call_update';
        }
      }

      this.sendMessageToWebView({
        type: 'toolCall',
        data: {
          type: messageType,
          ...updateData,
        },
      });
    });

    // Setup plan handler
    this.agentManager.onPlan((entries) => {
      this.sendMessageToWebView({
        type: 'plan',
        data: { entries },
      });
    });

    this.agentManager.onDisconnected((code, signal) => {
      logger.log(
        `[WebViewProvider] Agent disconnected (code: ${code}, signal: ${signal})`,
      );
      // Reset task timing to prevent phantom notifications after reconnect.
      this.agentStartTime = null;
      this.idleNotificationSent = false;
      // Only auto-reconnect for unexpected disconnects
      if (this.agentInitialized && !this.isReconnecting) {
        this.attemptAutoReconnect();
      }
    });
  }

  private async openInsightReport(path: string): Promise<void> {
    await vscode.env.openExternal(vscode.Uri.file(path));
  }

  private async handleOpenInsightReportMessage(message: {
    type: string;
    data?: unknown;
  }): Promise<boolean> {
    if (message.type !== 'openInsightReport') {
      return false;
    }

    const path = (message.data as { path?: unknown } | undefined)?.path;
    if (typeof path === 'string' && path.length > 0) {
      await this.openInsightReport(path);
    }
    return true;
  }

  /**
   * Attach the provider to a WebviewView.
   * Called from ChatWebviewViewProvider.resolveWebviewView when VS Code opens
   * the view for the first time.
   *
   * @param webviewView - The WebviewView provided by VS Code
   * @param viewType - The view identifier
   */
  async attachToView(
    webviewView: vscode.WebviewView,
    viewType: string,
  ): Promise<void> {
    logger.log(
      `[WebViewProvider] Attaching to WebviewView (viewType=${viewType})`,
    );

    const webview = webviewView.webview;

    // Configure webview options
    webview.options = {
      enableScripts: true,
      localResourceRoots: getLocalResourceRoots(
        this.extensionUri,
        vscode.workspace.workspaceFolders,
      ),
    };

    // Store reference so sendMessageToWebView can reach it
    this.attachedWebview = webview;
    this.subscriptionRuntimeFailure = null;
    // Mark this provider as a view host.
    this.isViewHost = true;

    // Generate HTML content
    webview.html = WebViewContent.generate(webview, this.extensionUri);

    // Handle messages from WebView
    webview.onDidReceiveMessage(
      async (message: { type: string; data?: unknown }) => {
        if (await this.handleCommonWebviewMessage(message, webview)) {
          return;
        }
        if (this.handleNewChatByContext(message)) {
          return;
        }
        await this.messageHandler.route(message);
      },
      null,
      this.disposables,
    );

    // Listen for active editor changes and notify WebView
    const editorChangeDisposable = vscode.window.onDidChangeActiveTextEditor(
      (editor) => {
        if (!editor) {
          return;
        }
        const filePath = editor.document.uri.fsPath || null;
        const fileName = filePath ? getFileName(filePath) : null;

        let selectionInfo = null;
        if (editor && !editor.selection.isEmpty) {
          const selection = editor.selection;
          selectionInfo = {
            startLine: selection.start.line + 1,
            endLine: selection.end.line + 1,
          };
        }

        this.sendMessageToWebView({
          type: 'activeEditorChanged',
          data: { fileName, filePath, selection: selectionInfo },
        });
      },
    );
    this.disposables.push(editorChangeDisposable);

    // Listen for text selection changes
    const selectionChangeDisposable =
      vscode.window.onDidChangeTextEditorSelection((event) => {
        const editor = event.textEditor;
        if (editor === vscode.window.activeTextEditor) {
          const filePath = editor.document.uri.fsPath || null;
          const fileName = filePath ? getFileName(filePath) : null;

          let selectionInfo = null;
          if (!event.selections[0].isEmpty) {
            const selection = event.selections[0];
            selectionInfo = {
              startLine: selection.start.line + 1,
              endLine: selection.end.line + 1,
            };
          }

          this.sendMessageToWebView({
            type: 'activeEditorChanged',
            data: { fileName, filePath, selection: selectionInfo },
          });
        }
      });
    this.disposables.push(selectionChangeDisposable);

    // Send initial active editor state
    const initialEditor = vscode.window.activeTextEditor;
    if (initialEditor) {
      const filePath = initialEditor.document.uri.fsPath || null;
      const fileName = filePath ? getFileName(filePath) : null;

      let selectionInfo = null;
      if (!initialEditor.selection.isEmpty) {
        const selection = initialEditor.selection;
        selectionInfo = {
          startLine: selection.start.line + 1,
          endLine: selection.end.line + 1,
        };
      }

      this.sendMessageToWebView({
        type: 'activeEditorChanged',
        data: { fileName, filePath, selection: selectionInfo },
      });
    }

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        this.dotState = null;
        void this.syncQwenConfigToVSCodeSettings();
      }
    });

    // Clean up when the view is disposed
    webviewView.onDidDispose(() => {
      this.subscriptionAuth?.abort();
      this.subscriptionRuntime = undefined;
      this.settleSubscriptionRuntime(new Error('Qwen Code view closed.'));
      this.webShellPermissionOwners.delete(webview);
      this.daemonProxy.unbind(webview);
      this.attachedWebview = null;
      // Disconnect the ACP agent process to prevent orphan processes
      this.agentManager.disconnect();
      this.disposables.forEach((d) => d.dispose());
    });

    await this.syncQwenConfigToVSCodeSettings();
  }

  async show(): Promise<void> {
    const panel = this.panelManager.getPanel();

    if (panel) {
      // Reveal the existing panel
      this.panelManager.revealPanel(true);
      this.panelManager.captureTab();
      return;
    }

    // Create new panel — reset stale dot state from a previous sidebar interaction.
    this.dotState = null;
    this.subscriptionRuntimeFailure = null;

    // Create new panel
    const isNewPanel = await this.panelManager.createPanel();

    if (!isNewPanel) {
      return; // Failed to create panel
    }

    const newPanel = this.panelManager.getPanel();
    if (!newPanel) {
      return;
    }

    // Set up state serialization
    newPanel.onDidChangeViewState(
      () => {
        logger.log(
          '[WebViewProvider] Panel view state changed, triggering serialization check',
        );
      },
      null,
      this.disposables,
    );

    // Capture the Tab that corresponds to our WebviewPanel
    this.panelManager.captureTab();

    // Auto-lock editor group when opened in new column
    await this.panelManager.autoLockEditorGroup();

    newPanel.webview.html = WebViewContent.generate(
      newPanel.webview,
      this.extensionUri,
    );

    // Handle messages from WebView
    newPanel.webview.onDidReceiveMessage(
      async (message: { type: string; data?: unknown }) => {
        if (await this.handleCommonWebviewMessage(message, newPanel.webview)) {
          return;
        }
        // Allow webview to request updating the VS Code tab title
        if (message.type === 'updatePanelTitle') {
          const title = String(
            (message.data as { title?: unknown } | undefined)?.title ?? '',
          ).trim();
          const panelRef = this.panelManager.getPanel();
          if (panelRef) {
            panelRef.title = title ? truncatePanelTitle(title) : 'Qwen Code';
          }
          return;
        }
        if (this.handleNewChatByContext(message)) {
          return;
        }
        await this.messageHandler.route(message);
      },
      null,
      this.disposables,
    );

    // Clear the tab dot when the user switches to this panel.
    newPanel.onDidChangeViewState(
      () => {
        if (newPanel.visible) {
          this.clearTabDot();
        }
      },
      null,
      this.disposables,
    );

    // Listen for view state changes (no pin/lock; just keep tab reference fresh)
    this.panelManager.registerViewStateChangeHandler(this.disposables);

    // Register panel dispose handler
    this.panelManager.registerDisposeHandler(this.disposables);

    // Listen for active editor changes and notify WebView
    const editorChangeDisposable = vscode.window.onDidChangeActiveTextEditor(
      (editor) => {
        // If switching to a non-text editor (like webview), keep the last state
        if (!editor) {
          // Don't update - keep previous state
          return;
        }

        const filePath = editor.document.uri.fsPath || null;
        const fileName = filePath ? getFileName(filePath) : null;

        // Get selection info if there is any selected text
        let selectionInfo = null;
        if (editor && !editor.selection.isEmpty) {
          const selection = editor.selection;
          selectionInfo = {
            startLine: selection.start.line + 1,
            endLine: selection.end.line + 1,
          };
        }

        // Update last known state

        this.sendMessageToWebView({
          type: 'activeEditorChanged',
          data: { fileName, filePath, selection: selectionInfo },
        });
      },
    );
    this.disposables.push(editorChangeDisposable);

    // Listen for text selection changes
    const selectionChangeDisposable =
      vscode.window.onDidChangeTextEditorSelection((event) => {
        const editor = event.textEditor;
        if (editor === vscode.window.activeTextEditor) {
          const filePath = editor.document.uri.fsPath || null;
          const fileName = filePath ? getFileName(filePath) : null;

          // Get selection info if there is any selected text
          let selectionInfo = null;
          if (!event.selections[0].isEmpty) {
            const selection = event.selections[0];
            selectionInfo = {
              startLine: selection.start.line + 1,
              endLine: selection.end.line + 1,
            };
          }

          // Update last known state

          this.sendMessageToWebView({
            type: 'activeEditorChanged',
            data: { fileName, filePath, selection: selectionInfo },
          });

          // Mode callbacks are registered in constructor; no-op here
        }
      });
    this.disposables.push(selectionChangeDisposable);

    // Send initial active editor state to WebView
    const initialEditor = vscode.window.activeTextEditor;
    if (initialEditor) {
      const filePath = initialEditor.document.uri.fsPath || null;
      const fileName = filePath ? getFileName(filePath) : null;

      let selectionInfo = null;
      if (!initialEditor.selection.isEmpty) {
        const selection = initialEditor.selection;
        selectionInfo = {
          startLine: selection.start.line + 1,
          endLine: selection.end.line + 1,
        };
      }

      this.sendMessageToWebView({
        type: 'activeEditorChanged',
        data: { fileName, filePath, selection: selectionInfo },
      });
    }

    await this.syncQwenConfigToVSCodeSettings();
  }

  /**
   * Launch the interactive auth flow (QuickPick → InputBox → write settings → daemon reload).
   * Guards against concurrent launches: if auto-auth was scheduled by
   * doInitializeAgentConnection's deferred timeout, it is cancelled first.
   */
  async startInteractiveAuth(): Promise<void> {
    this.sidebarSubscription?.controller.abort();
    // Cancel any pending auto-auth from doInitializeAgentConnection so we
    // don't end up with two overlapping auth flows.
    if (this.autoAuthTimer) {
      clearTimeout(this.autoAuthTimer);
      this.autoAuthTimer = null;
    }
    if (this.authFlowActive) {
      return;
    }
    this.authFlowActive = true;
    try {
      await this.messageHandler.route({
        type: 'auth',
        data: {
          subscriptionEnabled: true,
        },
      });
    } finally {
      this.authFlowActive = false;
    }
  }

  private settleSubscriptionRuntime(error?: Error): void {
    this.subscriptionRuntimeFailure = error ?? null;
    for (const complete of [...this.subscriptionRuntimeWaiters]) {
      complete(error);
    }
  }

  private async waitForSubscriptionRuntime(): Promise<
    NonNullable<WebViewProvider['subscriptionRuntime']>
  > {
    if (this.subscriptionRuntime) {
      return this.subscriptionRuntime;
    }
    if (this.subscriptionRuntimeFailure) {
      throw this.subscriptionRuntimeFailure;
    }
    await new Promise<void>((resolve, reject) => {
      const complete = (error?: Error) => {
        clearTimeout(timeout);
        this.subscriptionRuntimeWaiters.delete(complete);
        if (error) reject(error);
        else resolve();
      };
      const timeout = setTimeout(
        () =>
          complete(
            new Error(
              'Qwen Code did not finish starting. Reload the window and retry.',
            ),
          ),
        30000,
      );
      this.subscriptionRuntimeWaiters.add(complete);
    });
    if (!this.subscriptionRuntime) {
      throw new Error(
        'Qwen Code did not finish starting. Reload the window and retry.',
      );
    }
    return this.subscriptionRuntime;
  }

  private async probeDaemonAuthState(
    owner: NonNullable<WebViewProvider['subscriptionRuntime']>,
  ): Promise<boolean> {
    const status = await owner.client
      .workspaceByCwd(owner.workspaceCwd)
      .workspaceProviders();
    if (!status.initialized || !status.current?.authType) {
      return false;
    }
    if (status.current.authType === 'qwen-subscription') {
      const subscription = await owner.client.getSubscriptionConfig();
      return Boolean(subscription.enabled && subscription.signedIn);
    }
    return true;
  }

  private async reloadDaemonWorkspace(
    owner: NonNullable<WebViewProvider['subscriptionRuntime']>,
  ): Promise<void> {
    const result = await owner.client
      .workspaceByCwd(owner.workspaceCwd)
      .reload();
    if (result.runtimeEnvironmentApplied === false) {
      throw new Error('Daemon failed to apply updated environment settings.');
    }
    if (result.childError && result.childError !== 'ACP child not running') {
      throw new Error(`Daemon reload failed: ${result.childError}`);
    }
  }

  private isSameDaemonRuntime(
    owner: NonNullable<WebViewProvider['subscriptionRuntime']>,
  ): boolean {
    return (
      this.subscriptionRuntime?.client === owner.client &&
      this.subscriptionRuntime?.workspaceCwd === owner.workspaceCwd
    );
  }

  private async refreshDaemonAuthState(
    owner: NonNullable<WebViewProvider['subscriptionRuntime']>,
    targetWebview?: vscode.Webview,
  ): Promise<boolean | null> {
    try {
      const authenticated = await this.probeDaemonAuthState(owner);
      if (!this.isSameDaemonRuntime(owner)) {
        return null;
      }
      this.authState = authenticated;
      const message = {
        type: 'authState',
        data: { authenticated },
      };
      if (targetWebview) {
        await targetWebview.postMessage(message);
      } else {
        this.sendMessageToWebView(message);
      }
      return authenticated;
    } catch (error) {
      logger.warn(
        '[WebViewProvider] Failed to query daemon auth status:',
        error,
      );
      if (targetWebview && this.isSameDaemonRuntime(owner)) {
        await this.replayAuthState(targetWebview);
      }
      return null;
    }
  }

  private readFallbackAccountInfo(): {
    account: AccountInfoResult;
    hasConfiguredBaseUrl: boolean;
  } {
    const raw = snapshotSettingsForRollback();
    if (!raw) {
      return {
        account: { authType: null, baseUrl: null, envKey: null, modelId: null },
        hasConfiguredBaseUrl: false,
      };
    }
    const resolved = resolveProviderSettings(raw);
    const security = resolved['security'] as
      | { auth?: { selectedType?: unknown; baseUrl?: unknown } }
      | undefined;
    const model = resolved['model'] as
      | { name?: unknown; baseUrl?: unknown }
      | undefined;
    const authType =
      typeof security?.auth?.selectedType === 'string' &&
      security.auth.selectedType.trim()
        ? security.auth.selectedType.trim()
        : null;
    const modelId =
      typeof model?.name === 'string' && model.name.trim()
        ? model.name.trim()
        : null;
    const persistedBaseUrl =
      typeof model?.baseUrl === 'string' && model.baseUrl.trim()
        ? model.baseUrl.trim()
        : typeof security?.auth?.baseUrl === 'string' &&
            security.auth.baseUrl.trim()
          ? security.auth.baseUrl.trim()
          : null;

    let matchedModel: { baseUrl?: unknown; envKey?: unknown } | undefined;
    if (authType && (Object.values(AuthType) as string[]).includes(authType)) {
      const allModels = getModelsForProviderProtocol(
        resolved['modelProviders'] as ModelProvidersConfig | undefined,
        authType as AuthType,
        resolved['providerProtocol'] as ProviderProtocolConfig | undefined,
      );
      const wireMatched =
        authType === AuthType.USE_OPENAI_RESPONSES
          ? allModels.filter((entry) => entry.wireApi === 'responses')
          : authType === AuthType.USE_OPENAI
            ? allModels.filter((entry) => entry.wireApi !== 'responses')
            : allModels;
      const models = wireMatched.length > 0 ? wireMatched : allModels;
      matchedModel =
        (modelId && persistedBaseUrl
          ? models.find(
              (entry) =>
                entry.id === modelId && entry.baseUrl === persistedBaseUrl,
            )
          : undefined) ??
        (modelId ? models.find((entry) => entry.id === modelId) : undefined) ??
        models[0];
    }

    const envFallback = resolveAuthEnvFallback(
      authType,
      resolved['env'] as Record<string, unknown> | undefined,
    );
    const rawConfiguredBaseUrl = matchedModel?.baseUrl ?? persistedBaseUrl;
    const hasConfiguredBaseUrl = hasNonEmptyString(rawConfiguredBaseUrl);

    return {
      account: {
        authType,
        baseUrl: hasConfiguredBaseUrl
          ? sanitizeAccountBaseUrl(rawConfiguredBaseUrl)
          : envFallback.baseUrl,
        envKey:
          (typeof matchedModel?.envKey === 'string' &&
          matchedModel.envKey.trim()
            ? matchedModel.envKey.trim()
            : null) ?? envFallback.envKey,
        modelId,
      },
      hasConfiguredBaseUrl,
    };
  }

  private async handleGetAccountInfo(): Promise<AccountInfoResult> {
    const owner = this.subscriptionRuntime;
    if (!owner) {
      const { account: fallback } = this.readFallbackAccountInfo();
      if (fallback.authType || fallback.modelId) {
        return fallback;
      }
      throw new Error('Qwen Code is still starting. Try again in a moment.');
    }

    const providersStatus = await owner.client
      .workspaceByCwd(owner.workspaceCwd)
      .workspaceProviders();
    if (!this.isSameDaemonRuntime(owner)) {
      throw new Error('Workspace changed. Please run /account again.');
    }

    let sessionAuthType: string | undefined;
    let sessionModelId: string | undefined;
    if (owner.sessionId) {
      try {
        const context = await owner.client.sessionContext(
          owner.sessionId,
          this.daemonClientId,
        );
        if (!this.isSameDaemonRuntime(owner)) {
          throw new Error('Workspace changed. Please run /account again.');
        }
        const metaAuthType = context.state._meta?.['authType'];
        if (typeof metaAuthType === 'string' && metaAuthType.trim()) {
          sessionAuthType = metaAuthType.trim();
        }
        const modelsState = context.state.models as
          | { currentModelId?: unknown }
          | undefined;
        if (
          typeof modelsState?.currentModelId === 'string' &&
          modelsState.currentModelId.trim()
        ) {
          sessionModelId = modelsState.currentModelId.trim();
        }
      } catch (error) {
        if (!this.isSameDaemonRuntime(owner)) {
          throw error;
        }
        logger.warn(
          '[WebViewProvider] sessionContext lookup failed during getAccountInfo:',
          error,
        );
      }
    }

    const targetModelId = sessionModelId ?? providersStatus.current?.modelId;
    let matchedProviderAuthType: string | undefined;
    let matchedModel:
      | (typeof providersStatus.providers)[number]['models'][number]
      | undefined;

    if (targetModelId) {
      for (const provider of providersStatus.providers) {
        const exact = provider.models.find(
          (entry) => entry.modelId === targetModelId,
        );
        if (exact) {
          matchedProviderAuthType = provider.authType;
          matchedModel = exact;
          break;
        }
      }
      if (!matchedModel) {
        for (const provider of providersStatus.providers) {
          if (sessionAuthType && provider.authType !== sessionAuthType) {
            continue;
          }
          const byBaseId = provider.models.find(
            (entry) => entry.baseModelId === targetModelId,
          );
          if (byBaseId) {
            matchedProviderAuthType = provider.authType;
            matchedModel = byBaseId;
            break;
          }
        }
      }
    }

    if (!matchedModel && !sessionModelId) {
      for (const provider of providersStatus.providers) {
        if (sessionAuthType && provider.authType !== sessionAuthType) {
          continue;
        }
        const found = provider.models.find((entry) => entry.isCurrent);
        if (found) {
          matchedProviderAuthType = provider.authType;
          matchedModel = found;
          break;
        }
      }
    }

    const stripAuthSuffix = (value: string | undefined): string | null => {
      if (!value) return null;
      const trimmed = value.trim();
      if (!trimmed) return null;
      return trimmed.replace(/\([^()]+\)$/, '');
    };

    let authType =
      sessionAuthType ??
      matchedProviderAuthType ??
      providersStatus.current?.authType ??
      null;
    let modelId =
      matchedModel?.baseModelId ?? stripAuthSuffix(targetModelId) ?? null;
    const currentMatchesTarget =
      (!sessionAuthType ||
        !providersStatus.current?.authType ||
        providersStatus.current.authType === sessionAuthType) &&
      (!sessionModelId ||
        !providersStatus.current?.modelId ||
        sessionModelId === providersStatus.current.modelId ||
        stripAuthSuffix(sessionModelId) ===
          stripAuthSuffix(providersStatus.current.modelId));
    const rawDaemonBaseUrl =
      matchedModel?.baseUrl ??
      (currentMatchesTarget ? providersStatus.current?.baseUrl : undefined);
    let hasConfiguredBaseUrl = hasNonEmptyString(rawDaemonBaseUrl);
    let baseUrl = sanitizeAccountBaseUrl(rawDaemonBaseUrl) ?? null;
    let envKey =
      typeof matchedModel?.envKey === 'string' && matchedModel.envKey.trim()
        ? matchedModel.envKey.trim()
        : null;

    if (
      !authType ||
      !modelId ||
      (!baseUrl && !hasConfiguredBaseUrl) ||
      !envKey
    ) {
      const {
        account: fallback,
        hasConfiguredBaseUrl: fallbackHasConfiguredBaseUrl,
      } = this.readFallbackAccountInfo();
      const sameAuth =
        !authType || !fallback.authType || fallback.authType === authType;
      authType ??= fallback.authType;
      if (sameAuth) {
        modelId ??= fallback.modelId;
        const sameModel =
          !modelId || !fallback.modelId || fallback.modelId === modelId;
        if (sameModel) {
          if (!hasConfiguredBaseUrl) {
            baseUrl ??= fallback.baseUrl;
            hasConfiguredBaseUrl = fallbackHasConfiguredBaseUrl;
          }
          envKey ??= fallback.envKey;
        }
      }
    }

    if (authType && ((!baseUrl && !hasConfiguredBaseUrl) || !envKey)) {
      const envFallback = resolveAuthEnvFallback(authType);
      if (!hasConfiguredBaseUrl) {
        baseUrl ??= envFallback.baseUrl;
      }
      envKey ??= envFallback.envKey;
    }

    return { authType, baseUrl, envKey, modelId };
  }

  async startSubscriptionAction(action: 'logout' | 'upgrade'): Promise<void> {
    if (this.autoAuthTimer) {
      clearTimeout(this.autoAuthTimer);
      this.autoAuthTimer = null;
    }
    if (!this.subscriptionRuntime) {
      await this.waitForSubscriptionRuntime();
    }
    await this.handleSubscriptionAuth(action);
  }

  private async handleSubscriptionAuth(
    action?: 'logout' | 'upgrade',
  ): Promise<void> {
    const owner = this.subscriptionRuntime;
    if (!owner)
      throw new Error('Open a folder and wait for Qwen Code to connect.');
    if (this.subscriptionAuth && !this.subscriptionAuth.signal.aborted) {
      void vscode.window.showInformationMessage(
        'A Qwen account operation is still running. Try again when it finishes.',
      );
      return;
    }
    const controller = new AbortController();
    this.subscriptionAuth = controller;
    if (!action) {
      const id = randomUUID();
      this.sidebarSubscription = { id, owner, controller };
      controller.signal.addEventListener(
        'abort',
        () => {
          if (this.sidebarSubscription?.id === id)
            this.sidebarSubscription = undefined;
          if (this.subscriptionAuth === controller)
            this.subscriptionAuth = undefined;
          this.sendMessageToWebView({
            type: 'qwenSubscriptionClosed',
            data: { flowId: id },
          });
        },
        { once: true },
      );
      this.sendMessageToWebView({
        type: 'qwenSubscriptionAuth',
        data: { flowId: id },
      });
      return;
    }
    const assertOwner = () => {
      controller.signal.throwIfAborted();
      if (this.subscriptionRuntime !== owner)
        throw new Error('Workspace or session changed.');
    };
    try {
      const result = await runNativeSubscriptionAction({
        transport: owner.client,
        action,
        signal: controller.signal,
        isSubscriptionModel: async () => {
          const authType = owner.sessionId
            ? (
                await owner.client.sessionContext(
                  owner.sessionId,
                  this.daemonClientId,
                )
              ).state._meta?.['authType']
            : (
                await owner.client
                  .workspaceByCwd(owner.workspaceCwd)
                  .workspaceProviders()
              ).current?.authType;
          assertOwner();
          return authType === 'qwen-subscription';
        },
      });
      assertOwner();
      if (result.kind === 'signed-out') {
        this.sendMessageToWebView({ type: 'authSignedOut' });
      } else {
        this.sendMessageToWebView({ type: 'authCancelled' });
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      if (this.subscriptionAuth === controller)
        this.subscriptionAuth = undefined;
    }
  }

  setInitialModelId(modelId: string | null | undefined): void {
    this.initialModelId =
      typeof modelId === 'string' && modelId.trim().length > 0
        ? modelId.trim()
        : null;
  }

  /**
   * Sync VSCode extension settings (qwen-code.*) to ~/.qwen/settings.json
   * if an API key is configured. This enables auto-connect on startup
   * without requiring the user to click "Connect" each time.
   *
   * @returns true if settings were synced (apiKey is configured), false otherwise
   */
  private async syncVSCodeSettingsToQwenConfig(): Promise<boolean> {
    const config = vscode.workspace.getConfiguration('qwen-code');
    const apiKey = config.get<string>('apiKey', '');

    if (!apiKey) {
      return false;
    }

    try {
      const provider = config.get<string>('provider', 'coding-plan');

      if (provider !== 'coding-plan') {
        logger.log(
          '[WebViewProvider] Skipping VSCode settings sync for api-key provider; interactive auth owns provider details',
        );
        return false;
      }

      const region = config.get<'china' | 'global'>(
        'codingPlanRegion',
        'china',
      );
      writeCodingPlanConfig(region, apiKey);

      logger.log(
        `[WebViewProvider] Synced VSCode settings → ~/.qwen/settings.json (provider=${provider})`,
      );
      return true;
    } catch (error) {
      logger.error('[WebViewProvider] Failed to sync VSCode settings:', error);
      return false;
    }
  }

  /**
   * Sync ~/.qwen/settings.json values back to VSCode Settings UI.
   * This makes existing CLI-configured non-secret metadata visible in the
   * VSCode Settings page without mirroring credentials into settings.json.
   */
  private async syncQwenConfigToVSCodeSettings(): Promise<void> {
    try {
      const qwenSettings = readQwenSettingsForVSCode();
      if (!qwenSettings) {
        return;
      }

      logger.log(
        '[WebViewProvider] Syncing ~/.qwen/settings.json → VSCode settings',
      );

      // Set guard to prevent onDidChangeConfiguration from triggering a write-back
      const config = vscode.workspace.getConfiguration('qwen-code');
      const target = vscode.ConfigurationTarget.Global;
      const updates: Array<Thenable<void>> = [];

      if (
        config.get<string>('provider', 'coding-plan') !== qwenSettings.provider
      ) {
        updates.push(config.update('provider', qwenSettings.provider, target));
      }
      if (
        config.get<'china' | 'global'>('codingPlanRegion', 'china') !==
        qwenSettings.codingPlanRegion
      ) {
        updates.push(
          config.update(
            'codingPlanRegion',
            qwenSettings.codingPlanRegion,
            target,
          ),
        );
      }

      if (updates.length === 0) {
        logger.log(
          '[WebViewProvider] VSCode settings already match ~/.qwen/settings.json',
        );
        return;
      }

      this.isSyncingToVSCode = true;

      try {
        await Promise.all(updates);
      } finally {
        this.isSyncingToVSCode = false;
      }
    } catch (error) {
      logger.error(
        '[WebViewProvider] Failed to sync qwen config to VSCode settings:',
        error,
      );
    }
  }

  /**
   * Initialize agent connection and session
   * Kept for legacy compatibility; no longer invoked automatically on view open.
   */
  async initializeAgentConnection(options?: {
    autoAuthenticate?: boolean;
  }): Promise<void> {
    return this.doInitializeAgentConnection(options);
  }

  /**
   * Internal: perform actual connection/initialization (no auth locking).
   */
  private async doInitializeAgentConnection(options?: {
    autoAuthenticate?: boolean;
  }): Promise<void> {
    const autoAuthenticate = options?.autoAuthenticate ?? true;
    const run = async () => {
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      const workingDir = workspaceFolder?.uri.fsPath || process.cwd();

      logger.log(
        '[WebViewProvider] Starting initialization, workingDir:',
        workingDir,
      );
      logger.log(
        `[WebViewProvider] Using CLI-managed authentication (autoAuth=${autoAuthenticate})`,
      );

      const cliEntry = resolveQwenCliEntryPath(
        this.extensionUri,
        this.context.extensionMode,
      );

      try {
        logger.log('[WebViewProvider] Connecting to agent...');

        // Pass the detected CLI path to ensure we use the correct installation
        const connectResult = await this.agentManager.connect(
          workingDir,
          cliEntry,
          options,
        );
        logger.log('[WebViewProvider] Agent connected successfully');
        this.agentInitialized = true;

        // If authentication is required and autoAuthenticate is false,
        // send authState message and return without creating session
        if (connectResult.requiresAuth && !autoAuthenticate) {
          logger.log(
            '[WebViewProvider] Authentication required, launching auth flow...',
          );
          this.sendMessageToWebView({
            type: 'authState',
            data: { authenticated: false },
          });
          // Initialize empty conversation to allow browsing history
          await this.initializeEmptyConversation();

          // Auto-launch the interactive auth flow (QuickPick → InputBox)
          // so the user is immediately guided to configure their provider,
          // mirroring CLI's behavior of showing AuthDialog on first run.
          // Deferred to avoid conflicting with the current connection init.
          // The timer is stored so startInteractiveAuth() can cancel it
          // to prevent two overlapping auth flows.
          this.autoAuthTimer = setTimeout(() => {
            this.autoAuthTimer = null;
            if (!this.authFlowActive) {
              this.authFlowActive = true;
              void this.messageHandler
                .route({
                  type: 'auth',
                  data: {
                    subscriptionEnabled: true,
                  },
                })
                .finally(() => {
                  this.authFlowActive = false;
                });
            }
          }, 100);
          return;
        }

        if (connectResult.requiresAuth) {
          this.sendMessageToWebView({
            type: 'authState',
            data: { authenticated: false },
          });
        }

        // Load messages from the current Qwen session
        const sessionReady = await this.loadCurrentSessionMessages(options);

        if (sessionReady) {
          // Notify webview that agent is connected
          this.sendMessageToWebView({
            type: 'agentConnected',
            data: {},
          });
        } else {
          logger.log(
            '[WebViewProvider] Session creation deferred until user logs in.',
          );
        }
      } catch (_error) {
        const errorMsg = getErrorMessage(_error);
        logger.error('[WebViewProvider] Agent connection error:', _error);
        vscode.window.showWarningMessage(
          `Failed to connect to Qwen CLI: ${errorMsg}\nYou can still use the chat UI, but messages won't be sent to AI.`,
        );
        // Fallback to empty conversation
        await this.initializeEmptyConversation();

        // Notify webview that agent connection failed
        this.sendMessageToWebView({
          type: 'agentConnectionError',
          data: {
            message: errorMsg,
          },
        });
      }
    };

    return run();
  }

  /**
   * Handle auth interactive — interactive auth flow result.
   * Writes provider config to ~/.qwen/settings.json and reloads the daemon.
   * Mirrors the CLI's `qwen auth coding-plan` / `qwen auth` flow.
   */
  private async handleAuthInteractive(
    providerConfig: import('@qwen-code/qwen-code-core').ProviderConfig,
    inputs: import('@qwen-code/qwen-code-core').ProviderSetupInputs,
  ): Promise<void> {
    this.sidebarSubscription?.controller.abort();
    if (!inputs.apiKey) {
      this.sendMessageToWebView({
        type: 'authError',
        data: { message: 'API key is required.' },
      });
      return;
    }

    // Log only the host so we don't leak credentials embedded in user-info
    // (`https://user:sk-secret@host/v1`) or query strings into extension-host
    // logs / diagnostic bundles.
    const baseUrlHost = (() => {
      try {
        return new URL(inputs.baseUrl).hostname;
      } catch {
        return '[invalid]';
      }
    })();
    logger.log(
      `[WebViewProvider] authInteractive: provider=${providerConfig.id}, host=${baseUrlHost}`,
    );

    // Snapshot the pre-write settings so we can roll back bad credentials if
    // the daemon reload/verification below fails.
    const rollbackSnapshot = snapshotSettingsForRollback();
    // restoreSettingsSnapshot → writeSettings can itself throw (EPERM on
    // Windows renameSync, disk full, EACCES). Never let a rollback failure
    // mask the original auth error or skip the user-facing error message.
    const safeRollback = () => {
      try {
        restoreSettingsSnapshot(rollbackSnapshot);
      } catch (rollbackErr) {
        logger.error(
          '[WebViewProvider] settings rollback failed:',
          rollbackErr,
        );
      }
    };
    const previousAuthState = this.authState;
    let owner: NonNullable<WebViewProvider['subscriptionRuntime']> | undefined;
    let writeStarted = false;
    let planApplied = false;
    try {
      // Use core's buildInstallPlan to create a standardized install plan,
      // then apply it via the VSCode settings adapter.
      const resolvedSnapshot = rollbackSnapshot
        ? resolveProviderSettings(rollbackSnapshot)
        : null;
      const existingProviders = resolvedSnapshot?.['modelProviders'] as
        | ModelProvidersConfig
        | undefined;
      const protocol = inputs.protocol ?? providerConfig.protocol;
      const existingModelsForProtocol = getModelsForProviderProtocol(
        existingProviders,
        protocol,
        resolvedSnapshot?.['providerProtocol'] as
          | ProviderProtocolConfig
          | undefined,
      );
      const saved = resolvedSnapshot as {
        model?: { name?: string; baseUrl?: string };
        security?: { auth?: { selectedType?: string } };
      } | null;
      const plan = buildInstallPlan(
        providerConfig,
        inputs,
        existingModelsForProtocol,
        {
          authType: saved?.security?.auth?.selectedType,
          id: saved?.model?.name,
          baseUrl: saved?.model?.baseUrl,
        },
      );

      if (!plan.modelSelection && !this.authState) {
        writeStarted = true;
        await applyProviderInstallPlanToFile(plan);
        planApplied = true;
        let reloadFailed = false;
        const currentOwner = this.subscriptionRuntime;
        if (currentOwner) {
          try {
            await this.reloadDaemonWorkspace(currentOwner);
          } catch (reloadErr) {
            reloadFailed = true;
            logger.warn(
              '[WebViewProvider] Daemon reload after service model save failed:',
              reloadErr,
            );
          }
        }
        this.sendMessageToWebView({
          type: 'authState',
          data: { authenticated: false },
        });
        if (reloadFailed) {
          void vscode.window.showWarningMessage(
            'Service models were saved to disk, but the Qwen Code daemon failed to reload them. Reload the window to apply them.',
          );
        } else {
          void vscode.window.showInformationMessage(
            'Service models saved. Configure a conversation model to start chatting.',
          );
        }
        return;
      }

      // Ensure the daemon is ready before writing settings so a cold-start
      // timeout or disposed view does not write and discard valid credentials.
      owner =
        this.subscriptionRuntime ??
        (this.getActiveWebview()
          ? await this.waitForSubscriptionRuntime()
          : undefined);
      if (!owner) {
        throw new Error(
          'Qwen Code daemon is not ready. Open a folder and try again.',
        );
      }

      writeStarted = true;
      await applyProviderInstallPlanToFile(plan);
      planApplied = true;

      await this.reloadDaemonWorkspace(owner);
      const authenticated = await this.probeDaemonAuthState(owner);
      if (!this.isSameDaemonRuntime(owner)) {
        if (!authenticated) {
          safeRollback();
          const rollbackOwner = this.subscriptionRuntime;
          if (rollbackOwner) {
            await this.reloadDaemonWorkspace(rollbackOwner).catch(
              (reloadErr) => {
                logger.warn(
                  '[WebViewProvider] Daemon reload after settings rollback failed:',
                  reloadErr,
                );
              },
            );
          }
        }
        this.sendMessageToWebView({
          type: 'authError',
          data: {
            message:
              'Configuration changed while it was being verified. Reopen the panel and check your credentials.',
          },
        });
        return;
      }

      if (authenticated) {
        this.sendMessageToWebView({
          type: 'authState',
          data: { authenticated: true },
        });
        this.sendMessageToWebView({
          type: 'authSuccess',
          data: {
            message: 'Provider configured successfully!',
            ...(plan.modelSelection ? { chatProviderConfigured: true } : {}),
          },
        });
      } else {
        safeRollback();
        await this.reloadDaemonWorkspace(owner).catch((reloadErr) => {
          logger.warn(
            '[WebViewProvider] Daemon reload after settings rollback failed:',
            reloadErr,
          );
        });
        this.sendMessageToWebView({
          type: 'authError',
          data: {
            message:
              'Configuration was rolled back: the daemon did not report a valid authentication after the reload. Please check your credentials and try again.',
          },
        });
        if (previousAuthState === true) {
          this.authState = true;
        }
      }
    } catch (error) {
      const errorMsg = getErrorMessage(error);
      logger.error('[WebViewProvider] authInteractive failed:', error);
      if (writeStarted) {
        safeRollback();
      }
      const rollbackOwner = planApplied
        ? (this.subscriptionRuntime ?? owner)
        : undefined;
      if (rollbackOwner) {
        await this.reloadDaemonWorkspace(rollbackOwner).catch((reloadErr) => {
          logger.warn(
            '[WebViewProvider] Daemon reload after settings rollback failed:',
            reloadErr,
          );
        });
      }
      this.sendMessageToWebView({
        type: 'authError',
        data: { message: `Configuration failed: ${errorMsg}` },
      });
      if (previousAuthState === true) {
        this.authState = true;
      }
    }
  }

  /**
   * Attempt to automatically reconnect after unexpected ACP process death.
   * Uses exponential backoff with a maximum number of attempts.
   */
  private async attemptAutoReconnect(): Promise<void> {
    if (this.isReconnecting) {
      return;
    }
    this.isReconnecting = true;
    this.agentInitialized = false;

    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      logger.log(
        `[WebViewProvider] Auto-reconnect attempt ${attempt}/${maxAttempts}`,
      );

      const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
      await new Promise((resolve) => setTimeout(resolve, delay));

      try {
        await this.doInitializeAgentConnection();
        logger.log('[WebViewProvider] Auto-reconnect succeeded');
        this.isReconnecting = false;
        return;
      } catch (error) {
        logger.error(
          `[WebViewProvider] Auto-reconnect attempt ${attempt} failed:`,
          error,
        );
      }
    }

    // All attempts exhausted
    this.isReconnecting = false;
    logger.error('[WebViewProvider] Auto-reconnect failed after all attempts');

    this.sendMessageToWebView({
      type: 'agentConnectionError',
      data: {
        message:
          'Lost connection to Qwen agent and auto-reconnect failed. Please use the refresh button to try again.',
      },
    });
  }

  /**
   * Refresh connection without clearing auth cache
   * Called when restoring WebView after VSCode restart
   */
  async refreshConnection(): Promise<void> {
    logger.log('[WebViewProvider] Refresh connection requested');

    // Disconnect existing connection if any
    if (this.agentInitialized) {
      try {
        this.agentManager.disconnect();
        logger.log('[WebViewProvider] Existing connection disconnected');
      } catch (_error) {
        logger.warn('[WebViewProvider] Error disconnecting:', _error);
      }
      this.agentInitialized = false;
    }

    // Wait a moment for cleanup to complete
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Reinitialize connection (will use cached auth if available)
    try {
      await this.initializeAgentConnection();
      logger.log('[WebViewProvider] Connection refresh completed successfully');

      // Notify webview that agent is connected after refresh
      this.sendMessageToWebView({
        type: 'agentConnected',
        data: {},
      });
    } catch (_error) {
      const errorMsg = getErrorMessage(_error);
      logger.error('[WebViewProvider] Connection refresh failed:', _error);

      // Notify webview that agent connection failed after refresh
      this.sendMessageToWebView({
        type: 'agentConnectionError',
        data: {
          message: errorMsg,
        },
      });

      throw _error;
    }
  }

  /**
   * Load messages from current Qwen session
   * Skips session restoration and creates a new session directly
   */
  private async loadCurrentSessionMessages(options?: {
    autoAuthenticate?: boolean;
  }): Promise<boolean> {
    const autoAuthenticate = options?.autoAuthenticate ?? true;
    let sessionReady = false;
    try {
      logger.log(
        '[WebViewProvider] Initializing with new session (skipping restoration)',
      );

      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      const workingDir = workspaceFolder?.uri.fsPath || process.cwd();

      // avoid creating another session if connect() already created one.
      if (!this.agentManager.currentSessionId) {
        if (!autoAuthenticate) {
          logger.log(
            '[WebViewProvider] Skipping ACP session creation until user logs in.',
          );
          this.sendMessageToWebView({
            type: 'authState',
            data: { authenticated: false },
          });
        } else {
          try {
            await this.agentManager.createNewSession(workingDir, {
              autoAuthenticate,
            });
            logger.log('[WebViewProvider] ACP session created successfully');
            sessionReady = true;
          } catch (sessionError) {
            const requiresAuth = isAuthenticationRequiredError(sessionError);
            if (requiresAuth && !autoAuthenticate) {
              logger.log(
                '[WebViewProvider] ACP session requires authentication; waiting for explicit login.',
              );
              this.sendMessageToWebView({
                type: 'authState',
                data: { authenticated: false },
              });
            } else {
              const errorMsg = getErrorMessage(sessionError);
              logger.error(
                '[WebViewProvider] Failed to create ACP session:',
                sessionError,
              );
              vscode.window.showWarningMessage(
                `Failed to create ACP session: ${errorMsg}. You may need to authenticate first.`,
              );
            }
          }
        }
      } else {
        logger.log(
          '[WebViewProvider] Existing ACP session detected, skipping new session creation',
        );
        sessionReady = true;
      }

      if (sessionReady) {
        await this.applyInitialModelSelection();
      }

      await this.initializeEmptyConversation();
    } catch (_error) {
      const errorMsg = getErrorMessage(_error);
      logger.error(
        '[WebViewProvider] Failed to load session messages:',
        _error,
      );
      vscode.window.showErrorMessage(
        `Failed to load session messages: ${errorMsg}`,
      );
      await this.initializeEmptyConversation();
      return false;
    }

    return sessionReady;
  }

  private async applyInitialModelSelection(): Promise<void> {
    if (!this.initialModelId) {
      return;
    }

    const modelId = this.initialModelId;
    this.initialModelId = null;

    // The discontinued Qwen OAuth free tier must not be re-applied to a
    // fresh session through the initial-model route; the legacy setModel
    // guard in SessionMessageHandler does not cover this path.
    if (isDiscontinuedModel(modelId)) {
      logger.warn(
        '[WebViewProvider] Skipping discontinued initial model:',
        modelId,
      );
      return;
    }

    try {
      await this.agentManager.setModelFromUi(modelId);
    } catch (error) {
      logger.warn(
        '[WebViewProvider] Failed to apply initial model selection:',
        error,
      );
    }
  }

  /**
   * Initialize an empty conversation
   * Creates a new conversation and notifies WebView
   */
  private async initializeEmptyConversation(): Promise<void> {
    try {
      logger.log('[WebViewProvider] Initializing empty conversation');
      const newConv = await this.conversationStore.createConversation();
      this.messageHandler.setCurrentConversationId(newConv.id);
      this.sendMessageToWebView({
        type: 'conversationLoaded',
        data: newConv,
      });
      logger.log(
        '[WebViewProvider] Empty conversation initialized:',
        this.messageHandler.getCurrentConversationId(),
      );
    } catch (_error) {
      logger.error(
        '[WebViewProvider] Failed to initialize conversation:',
        _error,
      );
      // Send empty state to WebView as fallback
      this.sendMessageToWebView({
        type: 'conversationLoaded',
        data: { id: 'temp', messages: [] },
      });
    }
  }

  /**
   * Track authentication state based on outbound messages to the webview.
   */
  private updateAuthStateFromMessage(message: unknown): void {
    if (!message || typeof message !== 'object') {
      return;
    }
    const msg = message as {
      type?: string;
      data?: { authenticated?: boolean | null };
    };

    switch (msg.type) {
      case 'authState':
        if (typeof msg.data?.authenticated === 'boolean') {
          this.authState = msg.data.authenticated;
        } else {
          this.authState = null;
        }
        break;
      case 'agentConnected':
      case 'authSuccess':
        this.authState = true;
        break;
      case 'agentConnectionError':
      case 'authError':
      case 'authSignedOut':
        this.authState = false;
        break;
      case 'authCancelled':
        if (this.authState === null) {
          this.authState = false;
        }
        break;
      default:
        break;
    }
  }

  /**
   * Sync important initialization state when the webview signals readiness.
   */
  private handleWebviewReady(): void {
    if (this.currentModeId) {
      this.sendMessageToWebView({
        type: 'modeChanged',
        data: { modeId: this.currentModeId },
      });
    }

    if (this.cachedAvailableCommands) {
      this.sendMessageToWebView({
        type: 'availableCommands',
        data: { commands: this.cachedAvailableCommands },
      });
    }

    if (this.cachedAvailableSkills !== null) {
      this.sendMessageToWebView({
        type: 'availableSkills',
        data: { skills: this.cachedAvailableSkills },
      });
    }

    // Send cached available models to webview
    if (this.cachedAvailableModels && this.cachedAvailableModels.length > 0) {
      logger.log(
        '[WebViewProvider] Sending cached availableModels on webviewReady:',
        this.cachedAvailableModels.map((m) => m.modelId),
      );
      this.sendMessageToWebView({
        type: 'availableModels',
        data: { models: this.cachedAvailableModels },
      });
    }

    if (typeof this.authState === 'boolean') {
      this.sendMessageToWebView({
        type: 'authState',
        data: { authenticated: this.authState },
      });
    }
  }

  private async replayAuthState(webview: vscode.Webview): Promise<void> {
    if (typeof this.authState !== 'boolean') return;
    await webview.postMessage({
      type: 'authState',
      data: { authenticated: this.authState },
    });
  }

  /**
   * Context-aware handler for the "New Chat" action (openNewChatTab message).
   *
   * - View host: resets the conversation in-place by
   *   routing to the newQwenSession handler (includes auth checks and UI clearing).
   * - Editor tab: returns false so the message falls through to
   *   SessionMessageHandler which opens a brand-new editor tab.
   *
   * @returns true if the message was handled, false otherwise.
   */
  private handleNewChatByContext(message: {
    type: string;
    data?: unknown;
  }): boolean {
    if (message.type !== 'openNewChatTab' || !this.isViewHost) {
      return false;
    }
    void this.messageHandler.route({ type: 'newQwenSession', data: {} });
    return true;
  }

  /**
   * Send a copy command to the webview (triggered by native context menu).
   * The webview resolves the content and posts back a 'copyToClipboard' message.
   */
  sendCopyCommand(action: string): boolean {
    if (WebViewProvider.lastContextMenuProvider !== this) {
      return false;
    }
    const webview = this.getActiveWebview();
    if (!webview) {
      return false;
    }
    webview.postMessage({ type: 'copyCommand', data: { action } });
    return true;
  }

  /**
   * Resolve how the webview should reach the workspace daemon.
   *
   * The daemon binds the loopback of the machine hosting this extension
   * process. In a local desktop window the webview shares that loopback and
   * connects directly. In a remote desktop window (SSH, Dev Container, WSL)
   * `asExternalUri` forwards the port onto the client's loopback; the result
   * is never cached so a restarted extension host forwards to a fresh port.
   *
   * In browser-based VS Code (code-server, openvscode-server, Codespaces web)
   * — or whenever `asExternalUri` does not resolve to a CSP-compatible
   * loopback URL (e.g. a relay origin, a relative proxy path, or a bracketed
   * IPv6 literal) — traffic is proxied through this extension host over
   * `postMessage`. That keeps the daemon loopback-only, leaves the webview CSP
   * unchanged, and ensures the daemon bearer token never leaves the host.
   */
  private async resolveWebviewDaemonConnection(
    baseUrl: string,
  ): Promise<
    | { mode: 'direct'; baseUrl: string }
    | { mode: 'host-proxy'; baseUrl: string }
  > {
    if (
      vscode.UIKind !== undefined &&
      vscode.env.uiKind === vscode.UIKind.Web
    ) {
      return { mode: 'host-proxy', baseUrl: DAEMON_PROXY_BASE_URL };
    }
    if (!vscode.env.remoteName) {
      return { mode: 'direct', baseUrl };
    }
    let externalUrl = '';
    try {
      const externalUri = await vscode.env.asExternalUri(
        vscode.Uri.parse(baseUrl),
      );
      externalUrl = externalUri.toString();
      const hostname = new URL(externalUrl).hostname;
      if (!hostname.startsWith('[') && isLoopbackHostname(hostname)) {
        return { mode: 'direct', baseUrl: externalUrl };
      }
    } catch {
      // Fall through to host-proxy when asExternalUri rejects or returns a
      // non-absolute URI (such as code-server's relative `./proxy/{{port}}`).
    }
    logger.log(
      `[WebViewProvider] Routing webview daemon traffic through extension host proxy (asExternalUri=${JSON.stringify(externalUrl)})`,
    );
    return { mode: 'host-proxy', baseUrl: DAEMON_PROXY_BASE_URL };
  }

  /**
   * Handle common webview message types shared across all host contexts
   * (sidebar, new panel, restored panel). Returns true if the message was
   * fully handled and the caller should skip further processing.
   *
   * Note: the `sendMessage` branch resets notification timers as a
   * side effect but returns false so the message is still routed to
   * handlers. This avoids duplicating the reset across 3 call sites.
   */
  private async handleCommonWebviewMessage(
    message: { type: string; data?: unknown },
    webview: vscode.Webview,
  ): Promise<boolean> {
    if (this.daemonProxy.handleMessage(message, webview)) {
      return true;
    }
    if (message.type === 'auth') this.sidebarSubscription?.controller.abort();
    if (message.type.startsWith('qwenSubscription')) {
      const data = message.data as
        | {
            flowId?: string;
            requestId?: string;
            message?: string;
          }
        | undefined;
      const flow = this.sidebarSubscription;
      if (!flow || flow.id !== data?.flowId) return true;
      if (message.type === 'qwenSubscriptionActivate') {
        if (typeof data.requestId !== 'string' || flow.activating) return true;
        flow.activating = true;
        const { owner, controller } = flow;
        const signal = controller.signal;
        const assertOwner = () => {
          signal.throwIfAborted();
          if (this.subscriptionRuntime !== owner)
            throw new Error('Workspace or session changed.');
        };
        try {
          assertOwner();
          const result = await owner.client
            .workspaceByCwd(owner.workspaceCwd)
            .activateSubscription({
              signal,
              settingsScope: 'user',
            });
          assertOwner();
          if (result.runtimeSync.status === 'failed')
            throw new Error('Subscription runtime activation failed.');
          if (owner.sessionId) {
            await owner.client.setSessionModel(
              owner.sessionId,
              `${result.modelId}(qwen-subscription)`,
              undefined,
              { persistDefault: false },
            );
            assertOwner();
          }
          this.sendMessageToWebView({
            type: 'qwenSubscriptionActivationResult',
            data: {
              flowId: flow.id,
              requestId: data.requestId,
              modelId: result.modelId,
              draft: !owner.sessionId,
            },
          });
        } catch (error) {
          if (!signal.aborted && this.subscriptionRuntime === owner) {
            const body = (
              error as {
                status?: number;
                body?: {
                  code?: string;
                  message?: string;
                  errorStage?: string;
                  errorStatus?: number;
                  retryAfterMs?: number;
                };
              } | null
            )?.body;
            if (
              body?.code === 'subscription_models_unavailable' ||
              body?.code === 'subscription_model_unavailable'
            ) {
              controller.abort();
              this.sendMessageToWebView({
                type: 'authState',
                data: { authenticated: true },
              });
              return true;
            }
            this.sendMessageToWebView({
              type: 'qwenSubscriptionActivationResult',
              data: {
                flowId: flow.id,
                requestId: data.requestId,
                error: true,
                body: body
                  ? {
                      code: body.code,
                      message: body.message,
                      errorStage: body.errorStage,
                      errorStatus:
                        body.errorStatus ??
                        (error as { status?: number }).status,
                      retryAfterMs: body.retryAfterMs,
                    }
                  : undefined,
              },
            });
          }
        } finally {
          flow.activating = false;
        }
      } else if (message.type === 'qwenSubscriptionComplete') {
        flow.controller.abort();
        this.sendMessageToWebView({
          type: 'authSuccess',
          data: { message: data.message },
        });
      } else if (message.type === 'qwenSubscriptionError') {
        flow.controller.abort();
        this.sendMessageToWebView({
          type: 'authError',
          data: {
            message:
              typeof data.message === 'string'
                ? data.message
                : 'Qwen sign-in failed.',
          },
        });
      } else if (message.type === 'qwenSubscriptionSignedOut') {
        flow.controller.abort();
        this.sendMessageToWebView({ type: 'authSignedOut' });
      } else if (
        message.type === 'qwenSubscriptionCancel' ||
        message.type === 'qwenSubscriptionOtherProviders'
      ) {
        flow.controller.abort();
        this.sendMessageToWebView({ type: 'authCancelled' });
        if (message.type === 'qwenSubscriptionOtherProviders')
          await this.messageHandler.route({
            type: 'auth',
            data: { subscriptionEnabled: true },
          });
      }
      return true;
    }
    if (message.type === 'webShellPermissionState') {
      const data = message.data as
        | { pending?: unknown; requestId?: unknown }
        | undefined;
      if (data?.pending === true && typeof data.requestId === 'string') {
        this.webShellPermissionOwners.set(webview, data.requestId);
      } else {
        this.webShellPermissionOwners.delete(webview);
      }
      return true;
    }
    if (message.type === 'webShellModelChanged') {
      const data = message.data as
        | { workspaceCwd?: unknown; modelId?: unknown; authType?: unknown }
        | undefined;
      if (data?.workspaceCwd !== this.subscriptionRuntime?.workspaceCwd)
        return true;
      const key = JSON.stringify([data?.modelId, data?.authType]);
      if (key !== this.subscriptionModelKey) {
        this.subscriptionModelKey = key;
        if (!this.sidebarSubscription) this.subscriptionAuth?.abort();
      }
      return true;
    }
    if (message.type === 'webShellSessionChanged') {
      this.webShellPermissionOwners.delete(webview);
      const data = message.data as
        | {
            sessionId?: unknown;
            workspaceCwd?: unknown;
          }
        | undefined;
      const sessionId = getRestorableDaemonSessionId(data?.sessionId) ?? null;
      this.messageHandler.setCurrentConversationId(sessionId);
      const currentRuntime = this.subscriptionRuntime;
      if (
        currentRuntime &&
        currentRuntime.workspaceCwd === data?.workspaceCwd &&
        currentRuntime.sessionId !== (sessionId ?? undefined)
      ) {
        this.subscriptionAuth?.abort();
        this.subscriptionRuntime = {
          ...currentRuntime,
          sessionId: sessionId ?? undefined,
        };
      }
      if (this.isViewHost && typeof data?.workspaceCwd === 'string') {
        await this.context.workspaceState.update(
          webShellSessionStateKey(data.workspaceCwd),
          sessionId ?? undefined,
        );
      }
      return true;
    }
    if (message.type === 'webShellReady') {
      this.webShellPermissionOwners.delete(webview);
      this.daemonProxy.unbind(webview);
      const workspaceCwd =
        (vscode.window.activeTextEditor
          ? vscode.workspace.getWorkspaceFolder(
              vscode.window.activeTextEditor.document.uri,
            )?.uri.fsPath
          : undefined) ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      this.subscriptionAuth?.abort();
      this.subscriptionRuntime = undefined;
      this.subscriptionRuntimeFailure = null;
      if (!workspaceCwd) {
        this.settleSubscriptionRuntime(
          new Error('Open a folder to use Qwen Code.'),
        );
        await webview.postMessage({
          type: 'webShellBootstrapError',
          data: { message: 'Open a folder to use Qwen Code.' },
        });
        return true;
      }
      // Re-bootstrap replaces this host's previous daemon subscriptions; a
      // workspace switch this host itself triggers must not notify its own
      // stale listener.
      for (const handle of this.daemonListenerHandles.splice(0)) {
        handle.dispose();
      }
      try {
        const canonicalWorkspaceCwd = existsSync(workspaceCwd)
          ? realpathSync.native(workspaceCwd)
          : workspaceCwd;
        const runtime = await this.daemonProcess.start(
          resolveQwenCliEntryPath(
            this.extensionUri,
            this.context.extensionMode,
          ),
          canonicalWorkspaceCwd,
        );
        const serializedSessionId = getRestorableDaemonSessionId(
          this.messageHandler.getCurrentConversationId(),
        );
        let viewSessionId: string | undefined;
        if (this.isViewHost) {
          // Ids persisted before this canonicalization are keyed by the
          // folder's raw (symlinked) spelling. Read that entry once so
          // upgrading does not silently start a fresh sidebar conversation —
          // and retire it in the same bootstrap. The only writer
          // (`webShellSessionChanged`) keys off the canonical spelling the
          // payload below carries, so an alias entry left behind is never
          // overwritten or cleared: a session the user has since cleared would
          // be resurrected by the fallback on every later bootstrap, with no
          // action able to clear it again.
          const canonicalKey = webShellSessionStateKey(canonicalWorkspaceCwd);
          const canonicalSessionId =
            this.context.workspaceState.get<string>(canonicalKey);
          const legacyKey = webShellSessionStateKey(workspaceCwd);
          const legacySessionId =
            canonicalWorkspaceCwd !== workspaceCwd
              ? this.context.workspaceState.get<string>(legacyKey)
              : undefined;
          if (legacySessionId !== undefined) {
            // Move the id rather than dropping it: the canonical key's only
            // other writer (`webShellSessionChanged`) does not run until the
            // shell has attached, so retiring the alias first would lose the
            // binding for good if this bootstrap is interrupted before the
            // echo. Both writes are best-effort — neither is needed for this
            // bootstrap, whose id comes from the fallback below, and a
            // rejecting `Memento.update` (locked `state.vscdb`, full disk,
            // read-only profile) must not abort a bootstrap whose daemon has
            // already started. Leaving the alias entry behind is safe because
            // the next bootstrap reads it and retries the migration.
            const migrated = getRestorableDaemonSessionId(legacySessionId);
            const migrationSettled =
              canonicalSessionId === undefined && migrated !== undefined
                ? await this.context.workspaceState
                    .update(canonicalKey, migrated)
                    .then(
                      () => true,
                      (error: unknown) => {
                        logger.warn(
                          '[WebViewProvider] Failed to migrate legacy web-shell session key:',
                          error,
                        );
                        return false;
                      },
                    )
                : true;
            if (migrationSettled) {
              await this.context.workspaceState
                .update(legacyKey, undefined)
                .then(
                  () => undefined,
                  (error: unknown) => {
                    logger.warn(
                      '[WebViewProvider] Failed to retire legacy web-shell session key:',
                      error,
                    );
                  },
                );
            }
          }
          // The fallback binds an id to a folder's *spelling* rather than to
          // folder identity, so it is only sound as this one-shot migration.
          viewSessionId = getRestorableDaemonSessionId(
            canonicalSessionId ?? legacySessionId,
          );
        }
        const restoredSessionId = this.isViewHost
          ? viewSessionId
          : serializedSessionId;
        const webviewConnection = await this.resolveWebviewDaemonConnection(
          runtime.baseUrl,
        );
        // A remote window whose client-side forwarded port differs from the
        // daemon's bound port gets a pre-auth 403 from the Host gate on every
        // daemon call — bootstrapping would hand the shell a baseUrl whose
        // every request fails opaquely. That is deterministic config
        // breakage, so fail fast with guidance instead. The gate sits ahead
        // of the CORS middleware (DNS-rebinding defense), so the webview's
        // browser can never read the 403; the extension host can, and the
        // probe never rejects.
        if (
          webviewConnection.mode === 'direct' &&
          vscode.env.remoteName &&
          (await probePreAuthHostGateRejection(
            runtime.baseUrl,
            new URL(webviewConnection.baseUrl).host,
          ))
        ) {
          this.settleSubscriptionRuntime(
            new Error(
              'The daemon rejected the forwarded connection. Check the remote connection settings.',
            ),
          );
          await webview.postMessage({
            type: 'webShellBootstrapError',
            data: { reason: 'daemonPreAuthHostGate' },
          });
          return true;
        }
        const runtimeOwner = {
          client: new DaemonClient({
            ...runtime,
            subscriptionPaywallScene: 'plugin',
          }),
          workspaceCwd: canonicalWorkspaceCwd,
          sessionId: restoredSessionId,
        };
        this.subscriptionRuntime = runtimeOwner;
        this.settleSubscriptionRuntime();
        const isHostProxy = webviewConnection.mode === 'host-proxy';
        if (isHostProxy) {
          this.daemonProxy.bind(webview, {
            baseUrl: runtime.baseUrl,
            token: runtime.token,
          });
        }
        const { token: runtimeToken, ...publicRuntime } = runtime;
        await webview.postMessage({
          type: 'webShellBootstrap',
          data: {
            ...publicRuntime,
            ...(isHostProxy
              ? { daemonTransport: DAEMON_PROXY_TRANSPORT }
              : { token: runtimeToken }),
            baseUrl: webviewConnection.baseUrl,
            clientId: this.daemonClientId,
            subscriptionEnabled: true,
            workspaceCwd: canonicalWorkspaceCwd,
            // The daemon matches workspaces by canonical path, but every
            // `activeEditorChanged` sender posts VS Code's raw
            // `editor.document.uri.fsPath`, which keeps the folder's symlinked
            // spelling. The webview needs both to relativize the active file:
            // with only the canonical one the prefix strip misses and the
            // prompt silently degrades from `@src/foo.ts` to `@foo.ts`.
            ...(canonicalWorkspaceCwd !== workspaceCwd
              ? { editorWorkspaceCwd: workspaceCwd }
              : {}),
            hostKind: this.isViewHost ? 'view' : 'panel',
            ...(restoredSessionId ? { sessionId: restoredSessionId } : {}),
          },
        });
        // A daemon that dies after a successful start — or that gets
        // replaced by another host's workspace switch — leaves this webview
        // making requests against a dead port with no way to know; surface
        // it so the panel can show the failure instead of silently hanging.
        // The daemon is shared by every chat host, so each host holds its own
        // subscription: a single overwritable slot only ever reached the
        // last webview that bootstrapped.
        const postDaemonFailure = (message: string) => {
          this.daemonProxy.unbind(webview);
          this.subscriptionAuth?.abort();
          this.subscriptionRuntime = undefined;
          this.settleSubscriptionRuntime(new Error(message));
          void webview.postMessage({
            type: 'webShellBootstrapError',
            data: { message },
          });
        };
        this.daemonListenerHandles.push(
          this.daemonProcess.addExitListener(() =>
            postDaemonFailure(
              'Qwen Code stopped unexpectedly. Reload the panel to restart it.',
            ),
          ),
          this.daemonProcess.addSupersededListener(() =>
            postDaemonFailure(
              'Qwen Code restarted against a different folder. Reload the panel to reconnect.',
            ),
          ),
        );
        await this.refreshDaemonAuthState(runtimeOwner, webview);
        const editor = vscode.window.activeTextEditor;
        if (editor) {
          const filePath = editor.document.uri.fsPath || null;
          await webview.postMessage({
            type: 'activeEditorChanged',
            data: {
              fileName: filePath ? getFileName(filePath) : null,
              filePath,
              selection: editor.selection.isEmpty
                ? null
                : {
                    startLine: editor.selection.start.line + 1,
                    endLine: editor.selection.end.line + 1,
                  },
            },
          });
        }
      } catch (error) {
        this.settleSubscriptionRuntime(
          new Error('Qwen Code could not start. Reload the window and retry.'),
        );
        logger.error(
          '[WebViewProvider] Failed to start WebShell daemon:',
          error,
        );
        await webview.postMessage({
          type: 'webShellBootstrapError',
          data: {
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
      return true;
    }
    if (message.type === 'log') {
      const data = message.data as
        | { level?: unknown; message?: unknown }
        | undefined;
      if (isLogLevel(data?.level) && typeof data.message === 'string') {
        const logMessage =
          data.message.length > MAX_WEBVIEW_LOG_LENGTH
            ? `${data.message.slice(0, MAX_WEBVIEW_LOG_LENGTH)}...[truncated]`
            : data.message;
        logger[data.level](
          '[Webview]',
          logMessage.replace(/\r\n|\r|\n/g, '\\n'),
        );
      }
      return true;
    }
    if (message.type === 'openDiff' && this.isAutoMode()) {
      const source = (message.data as { source?: unknown } | undefined)?.source;
      if (source !== 'web-shell') return true;
    }
    if (message.type === 'webviewReady') {
      this.handleWebviewReady();
      return true;
    }
    if (message.type === 'contextMenuTriggered') {
      WebViewProvider.lastContextMenuProvider = this;
      return true;
    }
    if (message.type === 'copyToClipboard') {
      const { text, requestId } = message.data as {
        text: string;
        requestId?: string;
      };
      try {
        await vscode.env.clipboard.writeText(text);
        if (requestId) {
          await webview.postMessage({
            type: 'copyToClipboardResult',
            data: { requestId, success: true },
          });
        }
      } catch (error) {
        if (requestId) {
          await webview.postMessage({
            type: 'copyToClipboardResult',
            data: {
              requestId,
              success: false,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
        if (!requestId) {
          throw error;
        }
      }
      return true;
    }
    if (message.type === 'resolveImagePaths') {
      this.handleResolveImagePaths(message.data, webview);
      return true;
    }
    if (await this.handleOpenInsightReportMessage(message)) {
      return true;
    }
    // Reset task timer and notification guard when user sends a new message.
    // Falls through (returns false) so the message is still routed to handlers.
    if (message.type === 'sendMessage' || message.type === 'editMessage') {
      this.agentStartTime = null;
      this.idleNotificationSent = false;
    }
    return false;
  }

  /** Update the tab-dot icon. */
  private setTabDot(color: DotColor): void {
    const config = vscode.workspace.getConfiguration('qwen-code');
    if (!config.get<boolean>('dotIndicator', true)) {
      return;
    }
    this.dotState = color;
    const panel = this.panelManager.getPanel();
    if (!panel) {
      // No-op in sidebar mode: WebviewView has no iconPath property.
      return;
    }
    panel.iconPath = vscode.Uri.joinPath(
      this.extensionUri,
      'assets',
      DOT_ICON[color],
    );
  }

  /** Clear the tab-dot icon, restoring the default icon. */
  private clearTabDot(): void {
    if (this.dotState === null) {
      return;
    }
    this.dotState = null;
    const panel = this.panelManager.getPanel();
    if (!panel) {
      return;
    }
    panel.iconPath = vscode.Uri.joinPath(
      this.extensionUri,
      'assets',
      DOT_ICON.default,
    );
  }

  /**
   * Play the user's system alert / notification sound.
   *
   * SECURITY: all arguments to execFile are hardcoded string literals.
   * Never interpolate user-supplied data into these arguments — execFile
   * bypasses the shell but PowerShell still interprets its -c argument.
   */
  private playNotificationSound(): void {
    const onError = (err: Error | null) => {
      if (err) {
        logger.warn(
          '[WebViewProvider] Notification sound failed:',
          err.message,
        );
      }
    };
    if (process.platform === 'darwin') {
      execFile('afplay', ['/System/Library/Sounds/Glass.aiff'], onError);
    } else if (process.platform === 'win32') {
      execFile(
        'powershell',
        ['-c', '[System.Media.SystemSounds]::Asterisk.Play()'],
        onError,
      );
    } else {
      // canberra-gtk-play is the most "native" option; fall back to paplay.
      execFile('canberra-gtk-play', ['--id=bell'], (err) => {
        if (err) {
          execFile(
            'paplay',
            ['/usr/share/sounds/freedesktop/stereo/complete.oga'],
            (paErr) => {
              if (paErr) {
                logger.warn(
                  '[WebViewProvider] paplay fallback failed:',
                  paErr.message,
                );
              }
            },
          );
        }
      });
    }
  }

  /**
   * Show a VS Code notification with sound and a "Show" button that focuses
   * the Qwen Code panel (or sidebar view) when clicked.
   */
  private notifyUser(message: string): void {
    void vscode.window
      .showInformationMessage(`Qwen Code: ${message}`, 'Show')
      .then((action) => {
        if (action === 'Show') {
          const panel = this.panelManager.getPanel();
          if (panel) {
            panel.reveal();
          } else if (this.isViewHost) {
            // Sidebar view host: focus the view via its command.
            void vscode.commands.executeCommand('qwen-code.focusChat');
          }
        }
      });
    this.playNotificationSound();
  }

  /**
   * Whether the user can currently see the Qwen Code panel.
   * Only true when VS Code is the foreground app AND the panel tab is visible.
   * If either condition is false the user needs a notification.
   */
  private isUserWatchingPanel(): boolean {
    const panel = this.panelManager.getPanel();
    const panelVisible = panel?.visible ?? false;
    const windowFocused = vscode.window.state.focused;
    return windowFocused && panelVisible;
  }

  /** Whether the qwen-code.notifications setting is enabled. */
  private isNotificationsEnabled(): boolean {
    return vscode.workspace
      .getConfiguration('qwen-code')
      .get<boolean>('notifications', true);
  }

  /** Called when the agent finishes a turn (authoritative end-of-task event). */
  private handleAgentIdle(): void {
    // Read agentStartTime but do NOT reset it here — multi-turn tasks fire
    // onEndTurn multiple times and resetting would lose the true start time.
    // It is reset when the user sends the next message (see onDidReceiveMessage).
    const startTime = this.agentStartTime;
    const panel = this.panelManager.getPanel();
    const panelActive = panel?.active ?? false;

    // Show orange dot when the tab is not the active/focused editor.
    if (!panelActive) {
      this.setTabDot(DotColor.Orange);
    }

    // System notification.
    if (!this.isNotificationsEnabled()) {
      return;
    }

    const userWatching = this.isUserWatchingPanel();
    const taskDurationMs = startTime !== null ? Date.now() - startTime : 0;

    if (
      !userWatching &&
      taskDurationMs >= LONG_TASK_THRESHOLD_MS &&
      !this.idleNotificationSent
    ) {
      this.idleNotificationSent = true;
      this.notifyUser('Waiting for your input.');
    }
  }

  /**
   * Send message to WebView
   */
  private sendMessageToWebView(message: unknown): void {
    this.updateAuthStateFromMessage(message);
    this.getActiveWebview()?.postMessage(message);
  }

  private handleResolveImagePaths(
    data: unknown,
    targetWebview?: vscode.Webview,
  ): void {
    const webview = targetWebview ?? this.getActiveWebview();
    if (!webview) {
      return;
    }

    const payload = data as
      | { paths?: string[]; requestId?: number }
      | undefined;
    const paths = Array.isArray(payload?.paths) ? (payload?.paths ?? []) : [];

    const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
    const workspaceRoots = workspaceFolders.map((folder) => folder.uri.fsPath);

    const resolveImagePaths = createImagePathResolver({
      workspaceRoots,
      toWebviewUri: (filePath: string) =>
        webview.asWebviewUri(vscode.Uri.file(filePath)).toString(),
    });

    const resolved = resolveImagePaths(paths);

    webview.postMessage({
      type: 'imagePathsResolved',
      data: { resolved, requestId: payload?.requestId },
    });
  }

  private getActiveWebview(): vscode.Webview | null {
    return this.panelManager.getPanel()?.webview ?? this.attachedWebview;
  }

  /**
   * Whether there is a pending permission decision awaiting an option.
   */
  hasPendingPermission(): boolean {
    return this.webShellPermissionOwners.size > 0;
  }

  /**
   * Tell the web shell that a diff it asked the host to open was closed
   * without a vote, so it can take the edit preview back (#10557).
   */
  notifyPermissionDiffClosed(permissionRequestId: string): void {
    if (!this.getActiveWebview()) {
      // A dismissal with no attached webview is the drop point a field report
      // ("closed the tab, row stayed locked") cannot otherwise be triaged
      // from; the open direction logs at this level, so mirror it here (#10557).
      logger.log(
        '[Extension] Permission diff closed, no active webview to notify',
      );
      return;
    }
    this.sendMessageToWebView({
      type: 'permissionDiffClosed',
      data: { requestId: permissionRequestId },
    });
  }

  /** Get current ACP mode id (if known). */
  getCurrentModeId(): ApprovalModeValue | null {
    return this.currentModeId;
  }

  /** True if diffs/permissions should be auto-handled without prompting. */
  isAutoMode(): boolean {
    return this.currentModeId === 'auto-edit' || this.currentModeId === 'yolo';
  }

  /** Used by extension to decide if diffs should be suppressed. */
  shouldSuppressDiff(): boolean {
    return this.isAutoMode();
  }

  /**
   * Forward a permission decision from a managed diff to its owning web shell.
   */
  respondToPendingPermission(
    choice: 'allow' | 'cancel',
    context?: { fromDiffEditor?: boolean; permissionRequestId?: string },
  ): void {
    // Web-shell approvals are bound to the request id stored on the managed
    // diff. The target web shell validates that exact id again before voting,
    // so an original file or a stale/stacked diff cannot resolve another
    // session's approval.
    if (!context?.fromDiffEditor || !context.permissionRequestId) {
      return;
    }
    const webview = Array.from(this.webShellPermissionOwners).find(
      ([, requestId]) => requestId === context.permissionRequestId,
    )?.[0];
    if (!webview) {
      return;
    }
    void webview.postMessage({
      type: 'webShellPermissionDecision',
      data: {
        decision: choice === 'allow' ? 'allow' : 'reject',
        requestId: context.permissionRequestId,
      },
    });
  }

  /**
   * Reset agent initialization state
   * Call this when auth cache is cleared to force re-authentication
   */
  resetAgentState(): void {
    logger.log('[WebViewProvider] Resetting agent state');
    this.agentInitialized = false;
    this.authState = null;
    // Disconnect existing connection
    this.agentManager.disconnect();
  }

  /**
   * Restore an existing WebView panel (called during VSCode restart)
   * This sets up the panel with all event listeners
   */
  async restorePanel(panel: vscode.WebviewPanel): Promise<void> {
    logger.log('[WebViewProvider] Restoring WebView panel');
    logger.log('[WebViewProvider] Using CLI-managed authentication in restore');
    this.panelManager.setPanel(panel);

    // Ensure restored tab starts from default label and icon
    this.dotState = null;
    this.subscriptionRuntimeFailure = null;
    try {
      panel.title = 'Qwen Code';
      panel.iconPath = vscode.Uri.joinPath(
        this.extensionUri,
        'assets',
        DOT_ICON.default,
      );
    } catch (e) {
      logger.warn(
        '[WebViewProvider] Failed to reset restored panel title/icon:',
        e,
      );
    }

    panel.webview.html = WebViewContent.generate(
      panel.webview,
      this.extensionUri,
    );

    // Handle messages from WebView (restored panel)
    panel.webview.onDidReceiveMessage(
      async (message: { type: string; data?: unknown }) => {
        if (await this.handleCommonWebviewMessage(message, panel.webview)) {
          return;
        }
        if (message.type === 'updatePanelTitle') {
          const title = String(
            (message.data as { title?: unknown } | undefined)?.title ?? '',
          ).trim();
          const panelRef = this.panelManager.getPanel();
          if (panelRef) {
            panelRef.title = title ? truncatePanelTitle(title) : 'Qwen Code';
          }
          return;
        }
        if (this.handleNewChatByContext(message)) {
          return;
        }
        await this.messageHandler.route(message);
      },
      null,
      this.disposables,
    );

    // Clear the tab dot when the user switches to this restored panel.
    panel.onDidChangeViewState(
      () => {
        if (panel.visible) {
          this.clearTabDot();
        }
      },
      null,
      this.disposables,
    );

    // Register view state change handler
    this.panelManager.registerViewStateChangeHandler(this.disposables);

    // Register dispose handler
    this.panelManager.registerDisposeHandler(this.disposables);

    // Listen for active editor changes and notify WebView
    const editorChangeDisposable = vscode.window.onDidChangeActiveTextEditor(
      (editor) => {
        // If switching to a non-text editor (like webview), keep the last state
        if (!editor) {
          // Don't update - keep previous state
          return;
        }

        const filePath = editor.document.uri.fsPath || null;
        const fileName = filePath ? getFileName(filePath) : null;

        // Get selection info if there is any selected text
        let selectionInfo = null;
        if (editor && !editor.selection.isEmpty) {
          const selection = editor.selection;
          selectionInfo = {
            startLine: selection.start.line + 1,
            endLine: selection.end.line + 1,
          };
        }

        // Update last known state

        this.sendMessageToWebView({
          type: 'activeEditorChanged',
          data: { fileName, filePath, selection: selectionInfo },
        });
      },
    );
    this.disposables.push(editorChangeDisposable);

    // Send initial active editor state to WebView
    const initialEditor = vscode.window.activeTextEditor;
    if (initialEditor) {
      const filePath = initialEditor.document.uri.fsPath || null;
      const fileName = filePath ? getFileName(filePath) : null;

      let selectionInfo = null;
      if (!initialEditor.selection.isEmpty) {
        const selection = initialEditor.selection;
        selectionInfo = {
          startLine: selection.start.line + 1,
          endLine: selection.end.line + 1,
        };
      }

      this.sendMessageToWebView({
        type: 'activeEditorChanged',
        data: { fileName, filePath, selection: selectionInfo },
      });
    }

    // Listen for text selection changes (restore path)
    const selectionChangeDisposableRestore =
      vscode.window.onDidChangeTextEditorSelection((event) => {
        const editor = event.textEditor;
        if (editor === vscode.window.activeTextEditor) {
          const filePath = editor.document.uri.fsPath || null;
          const fileName = filePath ? getFileName(filePath) : null;

          // Get selection info if there is any selected text
          let selectionInfo = null;
          if (!event.selections[0].isEmpty) {
            const selection = event.selections[0];
            selectionInfo = {
              startLine: selection.start.line + 1,
              endLine: selection.end.line + 1,
            };
          }

          // Update last known state

          this.sendMessageToWebView({
            type: 'activeEditorChanged',
            data: { fileName, filePath, selection: selectionInfo },
          });
        }
      });
    this.disposables.push(selectionChangeDisposableRestore);

    // Capture the tab reference on restore
    this.panelManager.captureTab();

    logger.log('[WebViewProvider] Panel restored successfully');

    await this.syncQwenConfigToVSCodeSettings();
  }

  /**
   * Get the current state for serialization
   * This is used when VSCode restarts to restore the WebView
   */
  getState(): {
    conversationId: string | null;
    agentInitialized: boolean;
  } {
    logger.log('[WebViewProvider] Getting state for serialization');
    logger.log(
      '[WebViewProvider] Current conversationId:',
      this.messageHandler.getCurrentConversationId(),
    );
    logger.log(
      '[WebViewProvider] Current agentInitialized:',
      this.agentInitialized,
    );
    const state = {
      conversationId: this.messageHandler.getCurrentConversationId(),
      agentInitialized: this.agentInitialized,
    };
    logger.log('[WebViewProvider] Returning state:', state);
    return state;
  }

  /**
   * Get the current panel
   */
  getPanel(): vscode.WebviewPanel | null {
    return this.panelManager.getPanel();
  }

  /**
   * Restore state after VSCode restart
   */
  restoreState(state: {
    conversationId: string | null;
    agentInitialized: boolean;
  }): void {
    logger.log('[WebViewProvider] Restoring state:', state);
    this.messageHandler.setCurrentConversationId(state.conversationId);
    this.agentInitialized = state.agentInitialized;
    this.authState = null;
    logger.log(
      '[WebViewProvider] State restored. agentInitialized:',
      this.agentInitialized,
    );

    // Reload content after restore
    const panel = this.panelManager.getPanel();
    if (panel) {
      panel.webview.html = WebViewContent.generate(
        panel.webview,
        this.extensionUri,
      );
    }
  }

  /**
   * Create a new session in the current panel
   * This is called when the user clicks the "New Session" button
   */
  async createNewSession(): Promise<void> {
    // WebView mode - create new session via agent manager
    try {
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      const workingDir = workspaceFolder?.uri.fsPath || process.cwd();

      // Create new Qwen session via agent manager
      await this.agentManager.createNewSession(workingDir, { forceNew: true });
      this.messageHandler.setCurrentConversationId(null);

      // Clear current conversation UI. Publish the fresh ACP session id so
      // the transcript guard drops trailing frames from the abandoned
      // session (which may still be streaming) instead of adopting them
      // into the new conversation.
      this.sendMessageToWebView({
        type: 'conversationCleared',
        data: {
          ...(this.agentManager.currentSessionId
            ? { sessionId: this.agentManager.currentSessionId }
            : {}),
        },
      });
    } catch (_error) {
      logger.error('[WebViewProvider] Failed to create new session:', _error);
      vscode.window.showErrorMessage(
        `Failed to create new session: ${getErrorMessage(_error)}`,
      );
    }
  }

  /**
   * Dispose the WebView provider and clean up resources
   */
  dispose(): void {
    this.daemonProxy.unbindAll();
    this.subscriptionAuth?.abort();
    this.subscriptionRuntime = undefined;
    this.settleSubscriptionRuntime(new Error('Qwen Code view closed.'));
    if (WebViewProvider.lastContextMenuProvider === this) {
      WebViewProvider.lastContextMenuProvider = null;
    }
    for (const handle of this.daemonListenerHandles.splice(0)) {
      handle.dispose();
    }
    this.panelManager.dispose();
    this.agentManager.disconnect();
    this.disposables.forEach((d) => d.dispose());
  }
}
