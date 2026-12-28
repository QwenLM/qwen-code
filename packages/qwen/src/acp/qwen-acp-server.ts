/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { timingSafeEqual } from 'node:crypto';
import { access } from 'node:fs/promises';
import {
  RequestError,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type InitializeRequest,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionModeState,
  type SessionModelState,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type SetSessionModelRequest,
  type SetSessionModelResponse,
} from '@agentclientprotocol/sdk';
import type { ActiveWorkHoldCategory } from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import {
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  CHANNEL_LIVENESS_META_KEY,
  EXTERNAL_TOOL_GUARD_READY_META_KEY,
  INVOCATION_CONTEXT_META_KEY,
  META_KEYS,
  PRIVATE_PARENT_CAPABILITY_META_KEY,
  REQUESTED_SESSION_ID_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import {
  CHILD_NOTIFICATIONS,
  MID_TURN_SEND_NOW_METHOD,
  PROMPT_CANCEL_METHOD,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import {
  AcpServer,
  type AcpModelAdapter,
  type AcpServerParams,
} from '@qwen-code/cli/acp';
import {
  CoreEvent,
  coreEvents,
  getInFlightDrainBatch,
  getSessionCommandQueue,
  getSessionTranscriptPath,
  isAgentSessionsEnabled,
  isInForkChild,
  isSafeSessionFileStem,
  mergeModelConfig,
  runSideQuestion,
  sessionIdContext,
  spawnForkSubtask,
  subscribeCommandQueueChanges,
  type SendMcpMessageCallback,
} from '@qwen-code/core';
import { isLegacyFolderTrusted } from '../legacy-folder-trust.js';
import {
  ActiveWorkReporter,
  evaluateSessionActiveWork,
  negotiateActiveWorkHeartbeat,
  type CollectActiveWorkOptions,
} from './active-work-reporter.js';
import {
  CHANNEL_LIVENESS_VERSION,
  TOOL_GUARD_REQUIRED_VALUE,
} from './daemon-protocol.js';
import type { DaemonMidTurnPlugin, MidTurnEvent } from './daemon-mid-turn.js';
import {
  handleCancelPendingPrompt,
  type ActivePromptHandle,
} from './ext/cancel-pending-prompt.js';
import { handleChannelPing } from './ext/channel-ping.js';
import { createLanguageHandlers } from './ext/language.js';
import {
  buildSessionModesData,
  buildSessionModesDataFromId,
  describeApprovalMode,
  handleSessionApprovalMode,
  isDaemonApprovalMode,
} from './ext/session-approval-mode.js';
import { handleSessionClose } from './ext/session-close.js';
import {
  evaluateSessionContinue,
  getSessionRecoveryStatus,
  handleSessionContinue,
  type SessionContinueHost,
} from './ext/session-continue.js';
import {
  buildSessionConfigOptions,
  buildSessionModelsData,
  createQwenAcpModelAdapter,
  handleSessionContext,
  normalizeModeConfigOptions,
} from './ext/session-context.js';
import { handleSessionContextUsage } from './ext/session-context-usage.js';
import {
  createSessionDataHandlers,
  SessionRuntimeStatsTracker,
} from './ext/session-data.js';
import {
  createSessionGoalController,
  type HarnessGoalSnapshot,
  type SessionGoalController,
} from './ext/session-goal.js';
import { handleSessionHooksStatus } from './ext/session-hooks-status.js';
import {
  createSessionRewindController,
  type SessionRewindController,
} from './ext/session-rewind.js';
import { handleSessionSavedWorkflow } from './ext/session-saved-workflow.js';
import {
  createSessionSideActionsController,
  type SessionSideActionsController,
} from './ext/session-side-actions.js';
import { handleSessionSupportedCommands } from './ext/session-supported-commands.js';
import {
  createSessionTaskController,
  type SessionTaskController,
} from './ext/session-tasks.js';
import { handleSessionTeam } from './ext/session-team.js';
import {
  handleSessionTitle,
  type SessionTitleSource,
} from './ext/session-title.js';
import {
  handleSessionTurnStatus,
  SessionTurnLedger,
  truncateTurnText,
} from './ext/session-turn-status.js';
import {
  createRuntimeMcpControl,
  type RuntimeMcpController,
} from './ext/runtime-mcp-control.js';
import { createWorkspaceDirectoryHandlers } from './ext/workspace-directories.js';
import {
  syncSessionProjectHooks,
  type HookDecisionOverride,
} from './ext/workspace-hooks-control.js';
import {
  createWorkspaceMcpControlHandlers,
  createWorkspaceMcpDiscoveryTracker,
  readMergedExcludedMcpServers,
} from './ext/workspace-mcp-control.js';
import { createWorkspaceRefreshHandlers } from './ext/workspace-refresh-control.js';
import { createWorkspaceResourceHandler } from './ext/workspace-resource.js';
import { createWorkspaceStatusHandlers } from './ext/workspace-status.js';
import {
  normalizeSessionId,
  parseRequestedSessionId,
  sessionIdConflict,
} from './session-id.js';
import type { UpdateMetaTracker } from './update-meta.js';

type ThreadUserMessage = Parameters<
  AcpServerParams['manager']['submitMessage']
>[2];

type ExtHandler = (
  params: Record<string, unknown>,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

interface ActivePromptRecord extends ActivePromptHandle {
  readonly promptId: string | undefined;
  readonly startedAt: number;
  readonly promptText: string | undefined;
  readonly originatorClientId: string | undefined;
  resultText: string;
  cancelledAt: number | undefined;
  cancelReason: 'user' | undefined;
}

export interface QwenAcpServerOptions {
  /** The secret a private parent must repeat in `initialize`. */
  readonly parentCapability: string | undefined;
  readonly toolGuardInstalled: boolean;
  readonly midTurn?: DaemonMidTurnPlugin;
  readonly updateMeta?: UpdateMetaTracker;
  readonly primaryDirectory?: string;
  readonly flagSettings?: Readonly<Record<string, unknown>>;
}

export class QwenAcpServer extends AcpServer {
  private parentState: 'pending' | 'accepted' | 'rejected' = 'pending';
  private readonly reportedModes = new WeakMap<object, string>();
  private readonly reportedModels = new Map<string, string>();
  private readonly reportedTitles = new Map<string, string>();
  private readonly titleSources = new Map<
    string,
    { source: SessionTitleSource; token: symbol }
  >();
  private readonly startingSessionIds = new Set<string>();
  private readonly mcpUnsubscribers = new Map<
    string,
    { readonly session: object; readonly unsubscribe: () => void }
  >();
  private readonly taskRegistryUnsubscribers = new Map<
    string,
    { readonly session: object; readonly unsubscribe: () => void }
  >();
  private unsubscribeManager: (() => void) | undefined;
  private unsubscribeCommandQueue: (() => void) | undefined;
  private activeWorkReporter: ActiveWorkReporter | undefined;
  private readonly activePrompts = new Map<string, Set<ActivePromptRecord>>();
  private readonly executingPromptIds = new Map<string, string>();
  private readonly turnLedger = new SessionTurnLedger();
  private readonly sessionStats = new SessionRuntimeStatsTracker();
  private readonly hookDecisionOverrides = new Map<
    string,
    HookDecisionOverride
  >();
  private readonly mcpDiscovery = createWorkspaceMcpDiscoveryTracker();
  private readonly runtimeMcp: RuntimeMcpController;
  private readonly sessionTasks: SessionTaskController;
  private readonly sessionRewind: SessionRewindController;
  private readonly sessionGoal: SessionGoalController;
  private readonly sessionSideActions: SessionSideActionsController;
  private readonly sessionContinueHost: SessionContinueHost;
  private readonly extHandlers: ReadonlyMap<string, ExtHandler>;
  private readonly onSessionTitleChanged: (payload: {
    sessionId: string;
    title: string;
  }) => void;
  private readonly onHookDiagnosticsChanged: (payload: {
    sessionId?: string;
    failed?: boolean;
  }) => void;
  private disposed = false;

  constructor(
    params: AcpServerParams,
    private readonly options: QwenAcpServerOptions,
  ) {
    super(params);
    this.onSessionTitleChanged = ({ sessionId, title }) => {
      if (!this.manager.isLive(sessionId)) return;
      this.emitTitleUpdate(sessionId, title);
    };
    coreEvents.on(CoreEvent.SessionTitleChanged, this.onSessionTitleChanged);
    this.onHookDiagnosticsChanged = ({ sessionId, failed }) => {
      if (failed || !sessionId || !this.manager.isLive(sessionId)) return;
      const config = this.manager.get?.(sessionId)?.requireConfig?.();
      if (config) {
        void syncSessionProjectHooks(config, {
          decisionOverrides: this.hookDecisionOverrides,
        }).catch(() => {});
      }
    };
    coreEvents.on(
      CoreEvent.HookDiagnosticsChanged,
      this.onHookDiagnosticsChanged,
    );
    this.runtimeMcp = createRuntimeMcpControl({
      isLive: (sessionId) => this.manager.isLive(sessionId),
      getActiveSessionIds: () => this.manager.getActiveSessionIds?.() ?? [],
      getSessionConfig: (sessionId) =>
        this.manager.get?.(sessionId)?.requireConfig?.(),
      isTrustedParent: () =>
        this.options.parentCapability !== undefined &&
        this.parentState === 'accepted',
      addDynamicMcpServer: (sessionId, name, config) =>
        this.manager.addDynamicMcpServer(
          this.getCallContext(sessionId),
          sessionId,
          name,
          config,
        ),
      removeDynamicMcpServer: (sessionId, name) =>
        this.manager.removeDynamicMcpServer(
          this.getCallContext(sessionId),
          sessionId,
          name,
        ),
      sendSdkMcpMessage:
        typeof params.connection.extMethod === 'function'
          ? async (sessionId, serverName, message) => {
              const response = await params.connection.extMethod(
                SERVE_CONTROL_EXT_METHODS.clientMcpMessage,
                { sessionId, server: serverName, payload: message },
              );
              return (response as { payload: unknown }).payload as Awaited<
                ReturnType<SendMcpMessageCallback>
              >;
            }
          : undefined,
      listDaemonMcpServers:
        typeof this.manager.listMcpServers === 'function'
          ? (options) => this.manager.listMcpServers(options)
          : undefined,
      emitSessionMcpChanged: (sessionId) =>
        this.emitSessionMcpChanged(sessionId),
    });
    this.unsubscribeManager = this.manager.subscribe?.((event) => {
      if (event.type === 'sessionOpened') {
        this.sessionStats.markOpened(event.sessionId, Date.now());
        this.attachSessionMcpListener(event.sessionId);
        this.attachSessionTaskRegistryListener(event.sessionId);
        void this.runtimeMcp.replayWorkspaceServersToSession(event.sessionId);
        const config = this.manager.get?.(event.sessionId)?.requireConfig?.();
        if (config) {
          void syncSessionProjectHooks(config, {
            decisionOverrides: this.hookDecisionOverrides,
          }).catch(() => {});
        }
        this.activeWorkReporter?.notifyChanged();
        return;
      }
      if (event.type === 'sessionRenamed') {
        this.emitTitleUpdate(event.sessionId, event.title);
        return;
      }
      if (
        event.type === 'sessionClosed' ||
        event.type === 'sessionTerminated'
      ) {
        this.detachStaleSessionMcpListener(event.sessionId);
        this.detachStaleSessionTaskRegistryListener(event.sessionId);
        // A late sessionClosed from a retiring generation must not wipe live
        // state (including runtime MCP ownership) for a reopened session.
        if (!this.manager.isLive(event.sessionId)) {
          this.cleanupSession(event.sessionId);
        }
        this.activeWorkReporter?.notifyChanged();
      }
    });
    options.updateMeta?.setMessageReader(
      (sessionId) =>
        this.manager.get?.(sessionId)?.peekQueryRunner()?.getMessages() ?? [],
    );
    if (this.isDaemonChild()) {
      options.updateMeta?.setDaemonModeVocabulary(true);
      options.updateMeta?.setConfigReader((sessionId) =>
        this.getLiveSessionConfig(sessionId),
      );
    }
    options.midTurn?.connect(params.connection, {
      isLive: (sessionId) => this.manager.isLive(sessionId),
      submit: async (sessionId, uuid, content) => {
        await this.manager.submitMessage(
          this.getCallContext(sessionId),
          sessionId,
          {
            type: 'user',
            message: {
              role: 'user',
              content: content as ThreadUserMessage['message']['content'],
            },
            parent_tool_use_id: null,
            uuid,
          },
        );
      },
      // Not the manager's method, which is async: this must take effect before
      // the kernel looks for the next turn.
      recall: (sessionId, uuid) =>
        void this.manager.requireSession(sessionId).cancelQueuedMessage(uuid),
    });
    const getPrimaryDirectory = () =>
      this.options.primaryDirectory ?? process.cwd();
    // Match prepareQwenSettings: only daemon-spawned ACP children enable
    // legacyFolderTrust; standalone headless ACP sessions trust the workspace.
    const isWorkspaceTrusted = (workspaceDir: string) =>
      this.options.parentCapability !== undefined
        ? isLegacyFolderTrusted(workspaceDir)
        : true;
    const getSessionWorkspaceCwd = (sessionId: string) => {
      const config = this.manager.get?.(sessionId)?.requireConfig?.();
      return (
        config?.getWorkingDir?.() ??
        config?.getTargetDir?.() ??
        getPrimaryDirectory()
      );
    };
    const getSessionProjectRoot = (sessionId: string) => {
      const config = this.manager.get?.(sessionId)?.requireConfig?.();
      return (
        config?.getSessionArtifactProjectRoot?.() ??
        getSessionWorkspaceCwd(sessionId)
      );
    };
    const isSessionWorkflowToolAvailable = (sessionId: string) => {
      const config = this.manager.get?.(sessionId)?.requireConfig?.();
      return config?.isWorkflowToolAvailable?.() !== false;
    };
    const savedWorkflowHost = {
      isLive: (sessionId: string) => this.manager.isLive(sessionId),
      getWorkspaceCwd: getSessionWorkspaceCwd,
      getProjectRoot: getSessionProjectRoot,
      isTrusted: isWorkspaceTrusted,
      isWorkflowToolAvailable: isSessionWorkflowToolAvailable,
      getWorkflowConfig: (sessionId: string) =>
        this.manager.get?.(sessionId)?.requireConfig?.(),
    };
    this.sessionTasks = createSessionTaskController({
      isLive: (sessionId) => this.manager.isLive(sessionId),
      getTaskRegistry: (sessionId) =>
        this.manager.get?.(sessionId)?.taskRegistry,
      getCronManager: (sessionId) =>
        this.manager.get?.(sessionId)?.requireConfig?.()?.getCronManager?.(),
      getWorkspaceCwd: getSessionWorkspaceCwd,
      getProjectRoot: getSessionProjectRoot,
      getLiveTranscriptPath: (sessionId) =>
        this.manager
          .get?.(sessionId)
          ?.requireConfig?.()
          ?.getActiveSessionTranscriptPath?.(),
      isTrusted: isWorkspaceTrusted,
      isWorkflowToolAvailable: isSessionWorkflowToolAvailable,
      stopTask: (sessionId, taskId) =>
        this.manager.stopTask(
          this.getCallContext(sessionId),
          sessionId,
          taskId,
        ),
    });
    const languageHandlers = createLanguageHandlers({
      isLive: (sessionId) => this.manager.isLive(sessionId),
      getPrimaryDirectory,
      isTrusted: isWorkspaceTrusted,
      setSessionLanguage: (sessionId, language) =>
        this.manager.setLanguage(
          this.getCallContext(sessionId),
          sessionId,
          language,
        ),
      setLanguageForAllSessions: (language) =>
        this.manager.setLanguageForAllSessions(language),
      flagSettings: this.options.flagSettings,
    });
    const workspaceDirectoryHandlers = createWorkspaceDirectoryHandlers({
      getPrimaryDirectory,
      isTrusted: isWorkspaceTrusted,
      getActiveSessionIds: () => this.manager.getActiveSessionIds?.() ?? [],
      addDirectories: (sessionId, directories, dirOptions) =>
        this.manager.addDirectories(
          this.getCallContext(sessionId),
          sessionId,
          directories,
          { persist: dirOptions?.persist ?? true },
        ),
      removeDirectories: (sessionId, directories, dirOptions) =>
        this.manager.removeDirectories(
          this.getCallContext(sessionId),
          sessionId,
          directories,
          { persist: dirOptions?.persist ?? true },
        ),
    });
    this.sessionRewind = createSessionRewindController({
      isLive: (sessionId) => this.manager.isLive(sessionId),
      hasActivePrompt: (sessionId) =>
        (this.activePrompts.get(normalizeSessionId(sessionId))?.size ?? 0) > 0,
      isTurnRunning: (sessionId) =>
        this.manager.get?.(sessionId)?.isTurnRunning?.() === true,
      getLiveMessages: (sessionId) =>
        this.manager.get?.(sessionId)?.peekQueryRunner()?.getMessages() ?? [],
      getRewindSnapshots: (sessionId) =>
        this.manager
          .get?.(sessionId)
          ?.requireConfig?.()
          ?.getFileHistoryManager?.()
          ?.getSnapshots() ?? [],
      rewind: (sessionId, request) =>
        this.manager.rewind(this.getCallContext(sessionId), sessionId, request),
      onRewound: (sessionId, userMessageId) => {
        const key = normalizeSessionId(sessionId);
        this.turnLedger.truncateFrom(key, userMessageId);
        this.sessionSideActions.clearBtwHistory(key);
      },
    });
    this.sessionGoal = createSessionGoalController({
      isLive: (sessionId) => this.manager.isLive(sessionId),
      isTurnRunning: (sessionId) =>
        this.manager.get?.(sessionId)?.isTurnRunning?.() === true,
      isTrusted: (sessionId) => {
        const config = this.manager.get?.(sessionId)?.requireConfig?.();
        if (typeof config?.isTrustedFolder === 'function') {
          return config.isTrustedFolder();
        }
        const dir =
          config?.getSessionArtifactProjectRoot?.() ??
          config?.getWorkingDir?.() ??
          config?.getTargetDir?.() ??
          getPrimaryDirectory();
        return isWorkspaceTrusted(dir);
      },
      getGoal: (sessionId) =>
        this.manager.getGoal(
          this.getCallContext(sessionId),
          sessionId,
        ) as Promise<{ goal: HarnessGoalSnapshot | null }>,
      setGoal: (sessionId, goal) =>
        this.manager.setGoal(
          this.getCallContext(sessionId),
          sessionId,
          goal,
        ) as Promise<{ goal: HarnessGoalSnapshot | null }>,
      resumeGoal: (sessionId) =>
        this.manager.resumeGoal(
          this.getCallContext(sessionId),
          sessionId,
        ) as Promise<{ goal: HarnessGoalSnapshot | null }>,
      clearGoal: (sessionId) =>
        this.manager.clearGoal(this.getCallContext(sessionId), sessionId),
      setGoalMaxTurns: (sessionId, maxTurns) =>
        this.manager.setGoalMaxTurns(
          this.getCallContext(sessionId),
          sessionId,
          maxTurns,
        ),
    });
    this.sessionSideActions = createSessionSideActionsController({
      isLive: (sessionId) => this.manager.isLive(sessionId),
      getModel: (sessionId) =>
        this.manager.get?.(sessionId)?.requireConfig?.()?.getModel?.(),
      getOutputLanguage: (sessionId) =>
        this.manager.get?.(sessionId)?.requireConfig?.()?.getLanguage?.(),
      sideQuestion: (sessionId, request) =>
        this.manager.sideQuestion(
          this.getCallContext(sessionId),
          sessionId,
          request,
        ),
      runBtwStream: async (sessionId, request) => {
        const config = this.manager.get?.(sessionId)?.requireConfig?.();
        if (!config || typeof config.getModelProviderManager !== 'function') {
          const fallback = await this.manager.sideQuestion(
            this.getCallContext(sessionId),
            sessionId,
            {
              question: request.question,
              ...(request.history.length > 0
                ? { history: request.history }
                : {}),
            },
          );
          return {
            textContent: fallback.response ?? '',
            synthetic: fallback.synthetic === true,
            model: config?.getModel?.(),
          };
        }
        const cacheSafeQuerySnapshot =
          config.getCacheSafeQuerySnapshot?.() ?? undefined;
        let streamedAny = false;
        let attempts = 0;
        const result = await sessionIdContext.run(config.getSessionId(), () =>
          runSideQuestion({
            config,
            question: request.question,
            cacheSafeQuerySnapshot,
            ...(!cacheSafeQuerySnapshot
              ? {
                  parentToolSchemas: config.getParentToolSchemas?.(),
                  messages: config.getConversationMessages(),
                }
              : {}),
            sessionId: config.getSessionId(),
            history: request.history,
            signal: request.signal,
            onEvent: (event) => {
              if (event.type === 'request_start') {
                attempts += 1;
                if (attempts > 1 && streamedAny) {
                  streamedAny = false;
                  request.onReset();
                }
                return;
              }
              if (event.type === 'result_text_reset') {
                streamedAny = false;
                request.onReset();
                return;
              }
              if (event.type !== 'stream_event') return;
              if (event.event.type !== 'content_block_delta') return;
              if (event.event.delta.type === 'text_delta') {
                const text = event.event.delta.text;
                if (text) {
                  streamedAny = true;
                  request.onDelta(text);
                }
                return;
              }
              if (event.event.delta.type === 'thinking_delta') {
                request.onThinking();
              }
            },
          }),
        );
        return {
          textContent: result.textContent,
          synthetic: result.synthetic,
          model: cacheSafeQuerySnapshot?.model ?? config.getModel(),
          inputTokens: result.totalUsage.input_tokens,
          outputTokens: result.totalUsage.output_tokens,
        };
      },
      emitGenerationEvent: async (sessionId, requestId, event) => {
        await this.connection.extNotification(
          CHILD_NOTIFICATIONS.sessionGenerationEvent,
          { v: 1, sessionId, requestId, event },
        );
      },
      getConversationMessages: (sessionId) => {
        const session = this.manager.get?.(sessionId);
        const live = session?.peekQueryRunner?.()?.getMessages?.();
        if (live && live.length > 0) return live;
        return session?.requireConfig?.()?.getConversationMessages?.() ?? [];
      },
      runRecapInference: async (sessionId, request) => {
        const config = this.manager.requireSession(sessionId).requireConfig();
        const providerManager = config.getModelProviderManager();
        const baseSelection = await providerManager.select({
          purpose: 'summary',
        });
        const resolution = await providerManager.select({
          purpose: 'summary',
          overrideSelection: {
            model: baseSelection.model,
            config: mergeModelConfig(baseSelection.config, {
              context: { maxOutputTokens: 300 },
            }),
          },
        });
        request.signal.throwIfAborted();
        const response = await providerManager.inference({
          resolution,
          prompt: {
            messages: [
              { role: 'system', content: request.systemInstruction },
              ...request.messages,
              { role: 'user', content: request.userPrompt },
            ],
          },
          control: { signal: request.signal },
        });
        const completed = await response.completed;
        const text = completed.blocks
          .filter(
            (block): block is { type: 'text'; text: string } =>
              block.type === 'text',
          )
          .map((block) => block.text)
          .join('');
        return { text };
      },
      getForkPreconditions: (sessionId) => {
        const session = this.manager.requireSession(sessionId);
        const config = session.requireConfig();
        const fromConfig = config.getConversationMessages?.();
        const messages =
          fromConfig && fromConfig.length > 0
            ? fromConfig
            : (session.peekQueryRunner?.()?.getMessages?.() ?? []);
        const renderedPrompt =
          config.getSystemPrompt?.() ??
          config.getCacheSafeQuerySnapshot?.()?.systemPrompt;
        return {
          model: config.getModel?.(),
          agentSessionsEnabled: isAgentSessionsEnabled(),
          hasRenderedSystemPrompt: Boolean(renderedPrompt?.length),
          messages,
          isInForkChild: isInForkChild(messages),
        };
      },
      spawnFork: async (sessionId, directive) => {
        const config = this.manager.requireSession(sessionId).requireConfig();
        return spawnForkSubtask(config, directive);
      },
    });
    this.sessionContinueHost = {
      isLive: (sessionId) => this.resolveLiveSessionId(sessionId) !== undefined,
      hasActivePrompt: (sessionId) =>
        (this.activePrompts.get(normalizeSessionId(sessionId))?.size ?? 0) > 0,
      isTurnRunning: (sessionId) =>
        this.getLiveSession(sessionId)?.isTurnRunning?.() === true,
      hasQueuedCommands: (sessionId) =>
        (this.getLiveSession(sessionId)?.queuedCommandUuids?.().length ?? 0) >
        0,
      getConversationMessages: (sessionId) => {
        const session = this.getLiveSession(sessionId);
        const live = session?.peekQueryRunner?.()?.getMessages?.();
        if (live && live.length > 0) return live;
        try {
          return session?.requireConfig?.()?.getConversationMessages?.() ?? [];
        } catch {
          return [];
        }
      },
      getLatestTurnResult: (sessionId) =>
        this.turnLedger.find(normalizeSessionId(sessionId)),
    };
    this.extHandlers = new Map<string, ExtHandler>([
      [SERVE_STATUS_EXT_METHODS.channelPing, handleChannelPing],
      [
        SERVE_STATUS_EXT_METHODS.workspaceResource,
        createWorkspaceResourceHandler(),
      ],
      [
        SERVE_CONTROL_EXT_METHODS.sessionLanguage,
        (request) => languageHandlers.sessionLanguage(request),
      ],
      [
        SERVE_CONTROL_EXT_METHODS.userLanguage,
        (request) => languageHandlers.userLanguage(request),
      ],
      [
        SERVE_CONTROL_EXT_METHODS.workspaceChange,
        (request) => workspaceDirectoryHandlers.workspaceChange(request),
      ],
      [
        SERVE_CONTROL_EXT_METHODS.workspaceDirectories,
        (request) => workspaceDirectoryHandlers.workspaceDirectories(request),
      ],
      [
        SERVE_CONTROL_EXT_METHODS.sessionClose,
        (request) =>
          handleSessionClose(request, {
            isLive: (sessionId) => this.manager.isLive(sessionId),
            persist: (sessionId) =>
              this.manager.requireSession(sessionId).persistSessionCheckpoint(),
            close: (sessionId) => this.closeSession({ sessionId }),
            collectHolds: (sessionId, options) =>
              this.evaluateSessionActiveWorkFor(sessionId, options).holds,
          }),
      ],
      [
        SERVE_CONTROL_EXT_METHODS.sessionApprovalMode,
        (request) =>
          handleSessionApprovalMode(request, {
            isLive: (sessionId) => this.manager.isLive(sessionId),
            config: (sessionId) =>
              this.manager.requireSession(sessionId).requireConfig(),
            setPlanMode: (sessionId, active) =>
              this.manager.setPlanMode(
                this.getCallContext(sessionId),
                sessionId,
                active,
              ),
          }),
      ],
      [
        SERVE_CONTROL_EXT_METHODS.sessionTitle,
        async (request) => {
          const rawId =
            typeof request['sessionId'] === 'string'
              ? normalizeSessionId(request['sessionId'])
              : undefined;
          const token = Symbol();
          try {
            return await handleSessionTitle(request, {
              isLive: (sessionId) => this.manager.isLive(sessionId),
              getCurrentTitle: (sessionId) =>
                this.manager
                  .requireSession(sessionId)
                  .requireConfig()
                  .topicState.getTopic(),
              markTitleSource: (sessionId, source) => {
                this.titleSources.set(normalizeSessionId(sessionId), {
                  source,
                  token,
                });
              },
              setTitle: (sessionId, title) =>
                this.manager.setSessionTitle(
                  this.getCallContext(sessionId),
                  sessionId,
                  title,
                ),
              persistTitle: async (sessionId, title) => {
                const projectRoot = this.manager
                  .requireSession(sessionId)
                  .requireConfig()
                  .getSessionArtifactProjectRoot();
                try {
                  await this.manager.renameSession(
                    projectRoot,
                    sessionId,
                    title,
                  );
                  return true;
                } catch {
                  return false;
                }
              },
            });
          } finally {
            if (rawId && this.titleSources.get(rawId)?.token === token) {
              this.titleSources.delete(rawId);
            }
          }
        },
      ],
      [
        SERVE_CONTROL_EXT_METHODS.sessionContinue,
        (request) =>
          handleSessionContinue(
            request,
            this.sessionContinueHost,
          ) as unknown as Record<string, unknown>,
      ],
      [
        SERVE_STATUS_EXT_METHODS.sessionContext,
        (request) =>
          handleSessionContext(request, {
            isLive: (sessionId) => this.manager.isLive(sessionId),
            getConfig: (sessionId) =>
              this.manager.requireSession(sessionId).requireConfig(),
            getWorkspaceCwd: (sessionId) => {
              const config = this.manager
                .requireSession(sessionId)
                .requireConfig();
              return config.getWorkingDir?.() ?? config.getTargetDir();
            },
            getRecoveryStatus: (sessionId) =>
              getSessionRecoveryStatus(sessionId, this.sessionContinueHost),
          }),
      ],
      [
        SERVE_STATUS_EXT_METHODS.sessionHooks,
        (request) =>
          handleSessionHooksStatus(request, {
            isLive: (sessionId) => this.manager.isLive(sessionId),
            getWorkspaceCwd: (sessionId) => {
              const config = this.manager
                .requireSession(sessionId)
                .requireConfig();
              return config.getWorkingDir?.() ?? config.getTargetDir();
            },
            getHookSystem: (sessionId) =>
              this.manager
                .requireSession(sessionId)
                .requireConfig()
                .getHookSystem?.(),
            isAllHooksDisabled: (sessionId) =>
              this.manager
                .requireSession(sessionId)
                .requireConfig()
                .isAllHooksDisabled?.() ?? false,
          }) as unknown as Record<string, unknown>,
      ],
      [
        SERVE_STATUS_EXT_METHODS.sessionContextUsage,
        (request) =>
          handleSessionContextUsage(request, {
            isLive: (sessionId) => this.manager.isLive(sessionId),
            getWorkspaceCwd: (sessionId) => {
              const config = this.manager
                .requireSession(sessionId)
                .requireConfig();
              return config.getWorkingDir?.() ?? config.getTargetDir();
            },
            getWorkspaceRoot: (sessionId) =>
              this.manager
                .requireSession(sessionId)
                .requireConfig()
                .getSessionArtifactProjectRoot(),
            getModel: (sessionId) =>
              this.manager.requireSession(sessionId).requireConfig().getModel(),
            getContextWindowSize: (sessionId) =>
              this.manager
                .requireSession(sessionId)
                .requireConfig()
                .getEffectiveContextWindow(undefined),
            collectReport: async (sessionId) => {
              const session = this.manager.requireSession(sessionId);
              const config = session.requireConfig();
              const runner = session.peekQueryRunner();
              return config.getContextUsageService().collect({
                config,
                getMessages: () => runner?.getMessages() ?? [],
                getToolRegistry: () =>
                  runner?.getToolRegistry() ?? config.getToolRegistry(),
                ensureSystemPrompt: () =>
                  runner
                    ? runner.resolveMainModelSystemPrompt()
                    : Promise.resolve(config.getSystemPrompt?.()),
                signal: this.getCallContext(sessionId).signal,
              });
            },
            getSdkContextUsage: (sessionId) =>
              this.manager.getContextUsage(
                this.getCallContext(sessionId),
                sessionId,
              ),
          }),
      ],
      [
        SERVE_STATUS_EXT_METHODS.sessionSupportedCommands,
        (request) =>
          handleSessionSupportedCommands(request, {
            isLive: (sessionId) => this.manager.isLive(sessionId),
            getCachedCommands: (sessionId) =>
              this.options.updateMeta?.getAvailableCommands(sessionId),
            getSkills: (sessionId) =>
              this.manager
                .requireSession(sessionId)
                .requireConfig()
                .getSkillManager()
                .getAllSkills()
                .map((skill) => ({
                  name: skill.name,
                  description: skill.description,
                })),
          }),
      ],
      [
        SERVE_STATUS_EXT_METHODS.sessionSavedWorkflow,
        (request) => handleSessionSavedWorkflow(request, savedWorkflowHost),
      ],
      [
        SERVE_STATUS_EXT_METHODS.sessionTeam,
        (request) =>
          handleSessionTeam(request, {
            isLive: (sessionId) => this.manager.isLive(sessionId),
            getConfigSessionId: (sessionId) =>
              this.getLiveSessionConfig(sessionId)?.getSessionId?.(),
            getTaskRegistry: (sessionId) =>
              this.getLiveTaskRegistry(this.manager.get?.(sessionId)),
            listTasks: async (sessionId) =>
              (await this.getLiveSessionConfig(sessionId)
                ?.getTaskStore?.()
                ?.listTasks?.()) ?? [],
            isLeadActive: (sessionId) => {
              const key = normalizeSessionId(sessionId);
              return (
                (this.activePrompts.get(key)?.size ?? 0) > 0 ||
                this.manager.get?.(sessionId)?.isTurnRunning?.() === true
              );
            },
          }),
      ],
      ...this.sessionTasks.handlers(),
      [
        SERVE_CONTROL_EXT_METHODS.sessionTurnStatus,
        (request) =>
          handleSessionTurnStatus(request, {
            isLive: (sessionId) => this.manager.isLive(sessionId),
            findTurnResult: (sessionId, promptId) =>
              this.turnLedger.find(sessionId, promptId),
          }),
      ],
      [
        PROMPT_CANCEL_METHOD,
        (request) =>
          handleCancelPendingPrompt(request, {
            isLive: (sessionId) => this.manager.isLive(sessionId),
            getActivePrompts: (sessionId) => [
              ...(this.activePrompts.get(sessionId) ?? []),
            ],
            cancel: (sessionId) => this.cancel({ sessionId }),
          }),
      ],
      [MID_TURN_SEND_NOW_METHOD, (request) => this.sendMidTurnNow(request)],
      ...createSessionDataHandlers({
        isLive: (sessionId) => this.manager.isLive(sessionId),
        hasActivePrompt: (sessionId) =>
          (this.activePrompts.get(normalizeSessionId(sessionId))?.size ?? 0) >
          0,
        isTurnRunning: (sessionId) =>
          this.manager.get?.(sessionId)?.isTurnRunning?.() === true,
        persistSessionCheckpoint: (sessionId) =>
          this.manager.requireSession(sessionId).persistSessionCheckpoint(),
        getLiveMessages: (sessionId) =>
          this.manager.get?.(sessionId)?.peekQueryRunner()?.getMessages() ?? [],
        getSessionWorkspaceCwd: (sessionId) => {
          const config = this.manager.get?.(sessionId)?.requireConfig?.();
          return config?.getWorkingDir?.() ?? config?.getTargetDir?.();
        },
        getSessionProjectRoot: (sessionId) =>
          this.manager
            .get?.(sessionId)
            ?.requireConfig?.()
            ?.getSessionArtifactProjectRoot?.(),
        getDefaultWorkspaceCwd: () => {
          for (const id of this.manager.getActiveSessionIds?.() ?? []) {
            const config = this.manager.get?.(id)?.requireConfig?.();
            const dir =
              config?.getSessionArtifactProjectRoot?.() ??
              config?.getWorkingDir?.() ??
              config?.getTargetDir?.();
            if (dir) return dir;
          }
          return process.cwd();
        },
        getSessionTranscriptPath: (projectRoot, sessionId) =>
          getSessionTranscriptPath(projectRoot, sessionId),
        getLiveTranscriptPath: (sessionId) =>
          this.manager
            .get?.(sessionId)
            ?.requireConfig?.()
            ?.getActiveSessionTranscriptPath?.(),
        getFileHistoryManager: (sessionId) =>
          this.manager
            .get?.(sessionId)
            ?.requireConfig?.()
            ?.getFileHistoryManager?.(),
        getSessionRuntimeStats: (sessionId) =>
          this.sessionStats.snapshot(sessionId),
      }),
      ...createWorkspaceStatusHandlers({
        getActiveSessionIds: () => this.manager.getActiveSessionIds?.() ?? [],
        getSessionConfig: (sessionId) =>
          this.manager.get?.(sessionId)?.requireConfig?.(),
        listDaemonMcpServers:
          typeof this.manager.listMcpServers === 'function'
            ? (options) => this.manager.listMcpServers(options)
            : undefined,
        getDaemonMcpServer:
          typeof this.manager.getMcpServer === 'function'
            ? (serverId) => this.manager.getMcpServer(serverId)
            : undefined,
        listDaemonMcpResources:
          typeof this.manager.listMcpServerResources === 'function'
            ? (serverId) => this.manager.listMcpServerResources(serverId)
            : undefined,
        getMcpDiscoveryOverride: (workspaceCwd) =>
          this.mcpDiscovery.get(workspaceCwd),
        getExcludedMcpServers: (workspaceCwd) =>
          readMergedExcludedMcpServers(workspaceCwd) ?? [],
      }),
      ...createWorkspaceMcpControlHandlers({
        getActiveSessionIds: () => this.manager.getActiveSessionIds?.() ?? [],
        getSessionConfig: (sessionId) =>
          this.manager.get?.(sessionId)?.requireConfig?.(),
        reconnectMcp: (sessionId, serverName) =>
          this.manager.reconnectMcp(
            this.getCallContext(sessionId),
            sessionId,
            serverName,
          ),
        toggleMcp: (sessionId, serverName, enabled) =>
          this.manager.toggleMcp(
            this.getCallContext(sessionId),
            sessionId,
            serverName,
            enabled,
          ),
        reloadMcp: (sessionId, options) =>
          this.manager.reloadMcp(
            this.getCallContext(sessionId),
            sessionId,
            options,
          ),
        reloadMcpForAllSessions:
          typeof this.manager.reloadMcpForAllSessions === 'function'
            ? (options) => this.manager.reloadMcpForAllSessions(options)
            : undefined,
        authenticateMcp:
          typeof this.manager.authenticateMcp === 'function'
            ? (sessionId, payload) =>
                this.manager.authenticateMcp(
                  this.getCallContext(sessionId),
                  sessionId,
                  payload,
                )
            : undefined,
        clearMcpAuth:
          typeof this.manager.clearMcpAuth === 'function'
            ? (sessionId, payload) =>
                this.manager.clearMcpAuth(
                  this.getCallContext(sessionId),
                  sessionId,
                  payload,
                )
            : undefined,
        loadProjectMcp:
          typeof this.manager.loadProject === 'function'
            ? (cwds) => this.manager.loadProject(cwds)
            : undefined,
        listDaemonMcpServers:
          typeof this.manager.listMcpServers === 'function'
            ? (options) => this.manager.listMcpServers(options)
            : undefined,
        reloadDaemonMcpServers:
          typeof this.manager.reloadMcpServers === 'function'
            ? (options) => this.manager.reloadMcpServers(options)
            : undefined,
        reconnectDaemonMcpServer:
          typeof this.manager.reconnectMcpServer === 'function'
            ? (serverId) => this.manager.reconnectMcpServer(serverId)
            : undefined,
        authDaemonMcpServer:
          typeof this.manager.authMcpServer === 'function'
            ? (request) => this.manager.authMcpServer(request)
            : undefined,
        emitSessionMcpChanged: (sessionId) =>
          this.emitSessionMcpChanged(sessionId),
        discovery: this.mcpDiscovery,
      }),
      ...this.runtimeMcp.handlers(),
      ...this.sessionRewind.handlers(),
      ...this.sessionGoal.handlers(),
      ...this.sessionSideActions.handlers(),
      ...createWorkspaceRefreshHandlers({
        getActiveSessionIds: () => this.manager.getActiveSessionIds?.() ?? [],
        isLive: (sessionId) => this.manager.isLive(sessionId),
        getSessionConfig: (sessionId) =>
          this.manager.get?.(sessionId)?.requireConfig?.(),
        reloadSkills: (sessionId) =>
          this.manager.reloadSkills(this.getCallContext(sessionId), sessionId),
        reloadPlugins: (sessionId) =>
          this.manager.reloadPlugins(this.getCallContext(sessionId), sessionId),
        refreshAvailableCommands: (sessionId) =>
          this.sendSessionAvailableCommands(sessionId),
        hookDecisionOverrides: this.hookDecisionOverrides,
        cancelActiveTurn: async (sessionId) => {
          const active = this.activePrompts.get(normalizeSessionId(sessionId));
          if (!active || active.size === 0) return;
          const targeted = [...active];
          const cancelledAt = Date.now();
          for (const prompt of targeted) {
            prompt.markCancelled(cancelledAt);
          }
          await this.cancel({ sessionId });
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.allSettled(targeted.map((prompt) => prompt.settled)),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 5_000);
                timer.unref?.();
              }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        },
        stopBackgroundTasks: async (sessionId) => {
          try {
            const session = this.manager.get?.(sessionId);
            const tasks = session?.taskRegistry?.all?.() ?? [];
            const activeTasks = tasks.filter(
              (task) => task.status === 'running' || task.status === 'pending',
            );
            if (activeTasks.length === 0) return;
            const ctx = this.getCallContext(sessionId);
            await Promise.allSettled(
              activeTasks.map((task) =>
                this.manager.stopTask(ctx, sessionId, task.id),
              ),
            );
          } catch {
            // Best-effort: an uninitialized taskRegistry or closing session
            // must not block model-provider reload on subscription sign-out.
          }
        },
        emitModelUpdate: (sessionId, payload) => {
          const sessionKey = normalizeSessionId(sessionId);
          if (payload.currentModelId) {
            this.reportedModels.set(sessionKey, payload.currentModelId);
          }
          if (this.options.parentCapability === undefined) return;
          void this.connection
            .extNotification(CHILD_NOTIFICATIONS.modelUpdate, {
              v: 1,
              sessionId,
              currentModelId: payload.currentModelId,
              ...(payload.subscriptionSignedOut
                ? { subscriptionSignedOut: true }
                : {}),
            })
            .catch(() => {});
        },
      }),
    ]);
  }

  override async initialize(
    args: InitializeRequest,
  ): Promise<InitializeResponse> {
    this.verifyParent(args._meta?.[PRIVATE_PARENT_CAPABILITY_META_KEY]);
    const response = await super.initialize(args);
    const meta: Record<string, unknown> = {};
    const liveness = args._meta?.[CHANNEL_LIVENESS_META_KEY] as
      | { v?: unknown }
      | null
      | undefined;
    if (liveness?.v === CHANNEL_LIVENESS_VERSION) {
      meta[CHANNEL_LIVENESS_META_KEY] = { v: CHANNEL_LIVENESS_VERSION };
    }
    const activeWork = negotiateActiveWorkHeartbeat(
      args._meta?.[ACTIVE_WORK_HEARTBEAT_META_KEY],
    );
    if (activeWork) {
      meta[ACTIVE_WORK_HEARTBEAT_META_KEY] = activeWork;
      this.startActiveWorkReporter(
        activeWork.intervalMs,
        activeWork.categories,
      );
    }
    if (this.options.toolGuardInstalled) {
      meta[EXTERNAL_TOOL_GUARD_READY_META_KEY] = TOOL_GUARD_REQUIRED_VALUE;
    }
    return Object.keys(meta).length > 0
      ? { ...response, _meta: { ...response._meta, ...meta } }
      : response;
  }

  override async newSession(
    params: NewSessionRequest,
  ): Promise<NewSessionResponse> {
    const sessionId = requestedSessionId(params);
    if (sessionId === undefined) {
      const response = await super.newSession(params);
      return this.normalizeSessionStateResponse(response.sessionId, response);
    }
    if (
      this.startingSessionIds.has(sessionId) ||
      this.manager.isLive(sessionId)
    ) {
      throw sessionIdConflict(sessionId, 'is already active or starting');
    }
    this.startingSessionIds.add(sessionId);
    try {
      if (await exists(getSessionTranscriptPath(params.cwd, sessionId))) {
        throw sessionIdConflict(sessionId, 'already exists');
      }
      const response = await super.newSession(params);
      return this.normalizeSessionStateResponse(response.sessionId, response);
    } finally {
      this.startingSessionIds.delete(sessionId);
    }
  }

  override async loadSession(
    params: LoadSessionRequest,
  ): Promise<LoadSessionResponse> {
    try {
      const response = await super.loadSession(params);
      return this.normalizeSessionStateResponse(params.sessionId, response);
    } catch (error) {
      throw normalizeSessionRestoreError(params.sessionId, error);
    }
  }

  override async resumeSession(
    params: ResumeSessionRequest,
  ): Promise<ResumeSessionResponse> {
    try {
      const response = await super.resumeSession(params);
      return this.normalizeSessionStateResponse(params.sessionId, response);
    } catch (error) {
      throw normalizeSessionRestoreError(params.sessionId, error);
    }
  }

  override async unstable_forkSession(
    params: ForkSessionRequest,
  ): Promise<ForkSessionResponse> {
    try {
      const response = await super.unstable_forkSession(params);
      return this.normalizeSessionStateResponse(response.sessionId, response);
    } catch (error) {
      throw normalizeSessionRestoreError(params.sessionId, error);
    }
  }

  override async unstable_setSessionModel(
    params: SetSessionModelRequest,
  ): Promise<SetSessionModelResponse> {
    const response = await super.unstable_setSessionModel(params);
    const currentModel =
      this.getLiveSessionConfig(params.sessionId)?.getModel?.() ||
      params.modelId;
    if (currentModel) {
      this.reportedModels.set(
        normalizeSessionId(params.sessionId),
        currentModel,
      );
    }
    return response;
  }

  override async setSessionMode(
    params: SetSessionModeRequest,
  ): Promise<SetSessionModeResponse> {
    if (!this.isDaemonChild()) {
      return super.setSessionMode(params);
    }
    const config = this.getLiveSessionConfig(params.sessionId);
    if (!config) {
      return super.setSessionMode(params);
    }
    const isPlanTransition = params.modeId === 'plan' || config.isPlanMode();
    if (!isPlanTransition) {
      const modeId =
        params.modeId === 'auto-edit' ? 'acceptEdits' : params.modeId;
      return super.setSessionMode({ ...params, modeId });
    }
    if (!isDaemonApprovalMode(params.modeId)) {
      return super.setSessionMode(params);
    }
    await this.ensureAuthenticated();
    const state = this.getSessionState(params.sessionId) as
      | { active?: boolean }
      | undefined;
    if (state) state.active = true;
    const normalizedId = normalizeSessionId(params.sessionId);
    const sessionId = this.manager.isLive(params.sessionId)
      ? params.sessionId
      : normalizedId;
    await handleSessionApprovalMode(
      { sessionId, mode: params.modeId },
      {
        isLive: (id) => this.manager.isLive(id),
        config: (id) => this.manager.requireSession(id).requireConfig(),
        setPlanMode: (id, active) =>
          this.manager.setPlanMode(this.getCallContext(id), id, active),
      },
    );
    const modes = buildSessionModesData(config);
    const models = await buildSessionModelsData(config);
    const configOptions = buildSessionConfigOptions(models, modes);
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: modes.currentModeId,
      },
    });
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions,
      },
    });
    return {};
  }

  override async setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    if (!this.isDaemonChild()) {
      return super.setSessionConfigOption(params);
    }
    if (params.configId === 'mode' && typeof params.value === 'string') {
      const config = this.getLiveSessionConfig(params.sessionId);
      if (config) {
        await this.setSessionMode({
          sessionId: params.sessionId,
          modeId: params.value,
        });
        const modes = buildSessionModesData(config);
        const models = await buildSessionModelsData(config);
        return {
          configOptions: buildSessionConfigOptions(models, modes),
        };
      }
    }
    const response = await super.setSessionConfigOption(params);
    const config = this.getLiveSessionConfig(params.sessionId);
    if (!config) return response;
    const configOptions = normalizeModeConfigOptions(
      response.configOptions,
      buildSessionModesData(config),
    );
    return configOptions !== undefined
      ? { ...response, configOptions }
      : response;
  }

  override async prompt(params: PromptRequest): Promise<PromptResponse> {
    const sessionId = normalizeSessionId(params.sessionId);
    const isContinue = params._meta?.[META_KEYS.continueLastTurn] === true;
    const liveContinueSessionId = isContinue
      ? this.resolveLiveSessionId(params.sessionId)
      : undefined;
    if (liveContinueSessionId !== undefined) {
      const decision = evaluateSessionContinue(
        liveContinueSessionId,
        params._meta?.[META_KEYS.confirmCancellation],
        this.sessionContinueHost,
      );
      if (!decision.accepted) {
        return { stopReason: 'end_turn' };
      }
    }
    const invocation = readInvocationContext(params._meta);
    const promptId = params.messageId ?? invocation.promptId;
    const baseForwardedParams: PromptRequest =
      params.messageId === undefined && promptId !== undefined
        ? { ...params, messageId: promptId }
        : params;
    const forwardedParams: PromptRequest =
      isContinue && baseForwardedParams.prompt.length > 0
        ? { ...baseForwardedParams, prompt: [] }
        : baseForwardedParams;

    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const record: ActivePromptRecord = {
      promptId,
      startedAt: Date.now(),
      promptText: extractPromptText(params.prompt),
      originatorClientId: invocation.originatorClientId,
      resultText: '',
      cancelledAt: undefined,
      cancelReason: undefined,
      settled,
      markCancelled(cancelledAt, reason) {
        this.cancelledAt ??= cancelledAt;
        if (reason) this.cancelReason = reason;
      },
    };
    const active = this.activePromptsFor(sessionId);
    active.add(record);
    this.activeWorkReporter?.notifyChanged();
    const renameToken = isExplicitRenamePrompt(record.promptText)
      ? Symbol()
      : undefined;
    if (renameToken) {
      this.titleSources.set(sessionId, {
        source: 'manual',
        token: renameToken,
      });
    }

    try {
      const response = await super.prompt(forwardedParams);
      const effectivePromptId = promptId ?? response.userMessageId ?? undefined;
      if (effectivePromptId) {
        const promptSlice = truncateTurnText(record.promptText);
        const resultSlice = truncateTurnText(record.resultText);
        const state =
          response.stopReason === 'cancelled' ? 'cancelled' : 'completed';
        this.turnLedger.record(sessionId, {
          promptId: effectivePromptId,
          state,
          stopReason: response.stopReason,
          startedAt: record.startedAt,
          ...(record.cancelledAt !== undefined
            ? { cancelledAt: record.cancelledAt }
            : {}),
          ...(record.cancelReason !== undefined
            ? { cancelReason: record.cancelReason }
            : {}),
          endedAt: Date.now(),
          ...(promptSlice.text !== undefined
            ? { promptText: promptSlice.text }
            : {}),
          ...(promptSlice.truncated ? { promptTextTruncated: true } : {}),
          ...(resultSlice.text !== undefined
            ? { resultText: resultSlice.text }
            : {}),
          ...(resultSlice.truncated ? { resultTruncated: true } : {}),
          ...(record.originatorClientId !== undefined
            ? { originatorClientId: record.originatorClientId }
            : {}),
        });
      }
      return response;
    } catch (error) {
      if (promptId) {
        const promptSlice = truncateTurnText(record.promptText);
        const resultSlice = truncateTurnText(record.resultText);
        const code =
          typeof error === 'object' && error !== null && 'code' in error
            ? (error as { code?: unknown }).code
            : undefined;
        this.turnLedger.record(sessionId, {
          promptId,
          state: 'error',
          error: {
            message: error instanceof Error ? error.message : String(error),
            ...(typeof code === 'string' || typeof code === 'number'
              ? { code }
              : {}),
          },
          startedAt: record.startedAt,
          ...(record.cancelledAt !== undefined
            ? { cancelledAt: record.cancelledAt }
            : {}),
          ...(record.cancelReason !== undefined
            ? { cancelReason: record.cancelReason }
            : {}),
          endedAt: Date.now(),
          ...(promptSlice.text !== undefined
            ? { promptText: promptSlice.text }
            : {}),
          ...(promptSlice.truncated ? { promptTextTruncated: true } : {}),
          ...(resultSlice.text !== undefined
            ? { resultText: resultSlice.text }
            : {}),
          ...(resultSlice.truncated ? { resultTruncated: true } : {}),
          ...(record.originatorClientId !== undefined
            ? { originatorClientId: record.originatorClientId }
            : {}),
        });
      }
      throw error;
    } finally {
      if (
        renameToken &&
        this.titleSources.get(sessionId)?.token === renameToken
      ) {
        this.titleSources.delete(sessionId);
      }
      active.delete(record);
      if (active.size === 0) this.activePrompts.delete(sessionId);
      await this.activeWorkReporter?.flush();
      resolveSettled();
    }
  }

  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const handler = this.extHandlers.get(method);
    if (!handler) throw RequestError.methodNotFound(method);
    return handler(params);
  }

  protected override createModelAdapter(): AcpModelAdapter {
    return createQwenAcpModelAdapter();
  }

  protected override resolveNewSessionId(params: NewSessionRequest): string {
    return requestedSessionId(params) ?? super.resolveNewSessionId(params);
  }

  private resolveLiveSessionId(sessionId: string): string | undefined {
    if (this.manager.isLive(sessionId)) return sessionId;
    const normalizedId = normalizeSessionId(sessionId);
    if (normalizedId !== sessionId && this.manager.isLive(normalizedId)) {
      return normalizedId;
    }
    return undefined;
  }

  private getLiveSession(sessionId: string) {
    const normalizedId = normalizeSessionId(sessionId);
    return (
      this.manager.get?.(sessionId) ??
      (normalizedId !== sessionId
        ? this.manager.get?.(normalizedId)
        : undefined)
    );
  }

  private getLiveSessionConfig(sessionId: string) {
    const session = this.getLiveSession(sessionId);
    if (!session) return undefined;
    try {
      return session.requireConfig?.();
    } catch {
      return undefined;
    }
  }

  private isDaemonChild(): boolean {
    return this.options.parentCapability !== undefined;
  }

  private normalizeSessionStateResponse<
    T extends {
      modes?: SessionModeState | null;
      models?: SessionModelState | null;
      configOptions?: SessionConfigOption[] | null;
    },
  >(sessionId: string, response: T): T {
    const config = this.getLiveSessionConfig(sessionId);
    const currentModel =
      config?.getModel?.() || response.models?.currentModelId || '';
    if (config && currentModel) {
      this.reportedModels.set(normalizeSessionId(sessionId), currentModel);
    }

    // Standalone ACP clients use Harness's native mode vocabulary (including
    // `dontAsk`); only daemon children translate to the daemon's five modes.
    if (!this.isDaemonChild()) {
      return response;
    }

    if (!config) {
      const rawModeId =
        response.modes?.currentModeId ??
        response.configOptions?.find(
          (option) => option.type === 'select' && option.id === 'mode',
        )?.currentValue;
      if (typeof rawModeId !== 'string') return response;
      const modes = buildSessionModesDataFromId(rawModeId);
      const configOptions = normalizeModeConfigOptions(
        response.configOptions,
        modes,
      );
      return {
        ...response,
        ...(response.modes ? { modes } : {}),
        ...(configOptions !== undefined ? { configOptions } : {}),
      };
    }

    const modes = buildSessionModesData(config);
    const { mode, planExecutionMode } = describeApprovalMode(config);
    this.reportedModes.set(config, `${mode}:${planExecutionMode}`);

    const configOptions = normalizeModeConfigOptions(
      response.configOptions,
      modes,
    );
    return {
      ...response,
      modes,
      ...(configOptions !== undefined ? { configOptions } : {}),
    };
  }

  /**
   * Ends the turn. The daemon asks for this only while it holds a message, and
   * prompts with what it holds as soon as the turn is over.
   */
  private async sendMidTurnNow(
    request: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const { sessionId } = request;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid or missing sessionId',
      );
    }
    const normalizedId = normalizeSessionId(sessionId);
    // Not just an interrupt, which would show the aborted turn as an error.
    if (this.manager.isLive(normalizedId)) {
      await this.cancel({ sessionId: normalizedId });
    }
    return {};
  }

  /** Puts the messages the last turn did not read ahead of the prompt. */
  protected override decorateUserMessage(
    params: PromptRequest,
    message: ThreadUserMessage,
  ): ThreadUserMessage {
    if (params._meta?.[META_KEYS.continueLastTurn] === true) {
      return {
        ...message,
        message: { role: 'user', content: [] },
        isSynthetic: true,
        isMeta: true,
      };
    }
    const [first] = params.prompt;
    // A command has to stay the first text of its message.
    if (first?.type === 'text' && first.text.trimStart().startsWith('/')) {
      return message;
    }
    const held =
      this.options.midTurn?.takeHeld(params.sessionId, message.uuid!) ?? [];
    if (held.length === 0) return message;
    const { content } = message.message;
    return {
      ...message,
      message: {
        ...message.message,
        content: [
          ...held,
          ...(typeof content === 'string'
            ? [{ type: 'text', text: content }]
            : content),
        ] as ThreadUserMessage['message']['content'],
      },
    };
  }

  /**
   * Forwards high-frequency W1 session events to the daemon (mode, model,
   * last-user-prompt, live usage metadata, and mid-turn queue tracking).
   */
  protected override onThreadEvent(
    sessionId: string,
    event: MidTurnEvent & {
      commandUuid?: string;
      state?: string;
      notice?: {
        kind: string;
        currentModel?: unknown;
        commands?: unknown;
        goal?: unknown;
        goalId?: unknown;
        reason?: unknown;
      };
    },
  ): void {
    const sessionKey = normalizeSessionId(sessionId);
    this.options.midTurn?.onThreadEvent(sessionId, event);
    this.options.updateMeta?.onThreadEvent(sessionId, event);
    this.sessionStats.onThreadEvent(sessionId, event);
    if (this.sessionGoal.onThreadEvent(sessionId, event)) {
      if (
        this.options.parentCapability !== undefined &&
        this.manager.isLive(sessionId)
      ) {
        void this.connection
          .extNotification(CHILD_NOTIFICATIONS.goalChanged, {
            v: 1,
            sessionId,
          })
          .catch(() => {});
      }
      return;
    }
    if (event.notice?.kind === 'commandsChanged') {
      // Active sessions already emit via AcpSessionHost.handleNotice; cover
      // freshly-opened pre-prompt sessions with the same ACP-filtered sender.
      const state = this.getSessionState(sessionId);
      if (state && !state.active && !state.disposed) {
        void state.host.sendAvailableCommands().catch(() => {});
      }
      return;
    }
    if (
      event.kind === 'commandLifecycle' &&
      typeof event.commandUuid === 'string'
    ) {
      if (event.state === 'started') {
        this.executingPromptIds.set(sessionKey, event.commandUuid);
        this.activeWorkReporter?.notifyChanged();
      } else if (
        (event.state === 'completed' ||
          event.state === 'cancelled' ||
          event.state === 'discarded') &&
        this.executingPromptIds.get(sessionKey) === event.commandUuid
      ) {
        this.executingPromptIds.delete(sessionKey);
        this.activeWorkReporter?.notifyChanged();
      }
    }
    this.captureResultDelta(sessionKey, event);

    if (this.options.parentCapability === undefined) return;

    if (event.kind === 'messageReplay') {
      const inbound = event.message as { isSynthetic?: boolean } | undefined;
      if (inbound?.isSynthetic !== true) {
        void this.connection
          .extNotification(CHILD_NOTIFICATIONS.lastUserPrompt, {
            v: 1,
            sessionId,
            timestamp: new Date().toISOString(),
          })
          .catch(() => {});
      }
      return;
    }

    if (event.notice?.kind === 'availableModelsChanged') {
      const currentModel = event.notice.currentModel;
      if (typeof currentModel !== 'string' || currentModel.length === 0) {
        return;
      }
      const previous = this.reportedModels.get(sessionKey);
      this.reportedModels.set(sessionKey, currentModel);
      if (previous !== undefined && previous !== currentModel) {
        void this.connection
          .extNotification(CHILD_NOTIFICATIONS.modelUpdate, {
            v: 1,
            sessionId,
            currentModelId: currentModel,
          })
          .catch(() => {});
      }
      return;
    }

    if (
      event.notice?.kind === 'mcpServerUpdated' &&
      !this.mcpUnsubscribers.has(sessionKey) &&
      this.manager.isLive(sessionId)
    ) {
      this.emitSessionMcpChanged(sessionId);
      return;
    }
    if (
      (event.notice?.kind !== 'statusChanged' &&
        event.notice?.kind !== 'planModeChanged') ||
      !this.manager.isLive(sessionId)
    ) {
      return;
    }
    const config = this.manager.requireSession(sessionId).requireConfig();
    const { mode, planExecutionMode } = describeApprovalMode(config);
    const key = `${mode}:${planExecutionMode}`;
    if (this.reportedModes.get(config) === key) return;
    this.reportedModes.set(config, key);
    void this.connection
      .extNotification(CHILD_NOTIFICATIONS.modeUpdate, {
        v: 1,
        sessionId,
        currentModeId: mode,
        ...(planExecutionMode ? { planExecutionMode } : {}),
      })
      .catch(() => {
        // Advisory: the connection is gone, and the daemon with it.
      });
  }

  private attachSessionMcpListener(sessionId: string): void {
    if (this.options.parentCapability === undefined) return;
    const key = normalizeSessionId(sessionId);
    this.detachSessionMcpListener(key);
    const session = this.manager.get?.(sessionId);
    const mcpManager = session?.getSessionMcpManager?.();
    if (!session || !mcpManager) return;
    const unsubscribe = mcpManager.onServerEvent((_key, event) => {
      if (
        event.type !== 'status' &&
        event.type !== 'tools' &&
        event.type !== 'prompts' &&
        event.type !== 'resources'
      ) {
        return;
      }
      if (!this.manager.isLive(sessionId)) return;
      this.emitSessionMcpChanged(sessionId);
    });
    this.mcpUnsubscribers.set(key, { session, unsubscribe });
  }

  private detachStaleSessionMcpListener(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    const entry = this.mcpUnsubscribers.get(key);
    if (!entry) return;
    // A late sessionClosed from an earlier retiring generation must not detach
    // a listener already attached to a freshly reopened session with the same id.
    if (
      this.manager.isLive(sessionId) &&
      this.manager.get?.(sessionId) === entry.session
    ) {
      return;
    }
    this.detachSessionMcpListener(key);
  }

  private detachSessionMcpListener(sessionKey: string): void {
    const entry = this.mcpUnsubscribers.get(sessionKey);
    if (!entry) return;
    this.mcpUnsubscribers.delete(sessionKey);
    entry.unsubscribe();
  }

  private emitSessionMcpChanged(sessionId: string): void {
    if (
      this.options.parentCapability === undefined ||
      !this.manager.isLive(sessionId)
    ) {
      return;
    }
    void this.connection
      .extNotification(CHILD_NOTIFICATIONS.mcpChanged, { sessionId })
      .catch(() => {
        // Advisory: the connection is gone, and the daemon with it.
      });
  }

  private getSessionState(sessionId: string):
    | {
        readonly active?: boolean;
        readonly disposed?: boolean;
        readonly host: { sendAvailableCommands(): Promise<void> };
      }
    | undefined {
    const sessions = (
      this as unknown as {
        sessions?: Map<
          string,
          {
            readonly active?: boolean;
            readonly disposed?: boolean;
            readonly host: { sendAvailableCommands(): Promise<void> };
          }
        >;
      }
    ).sessions;
    return sessions?.get(sessionId);
  }

  private async sendSessionAvailableCommands(sessionId: string): Promise<void> {
    const state = this.getSessionState(sessionId);
    if (!state || state.disposed) return;
    try {
      await state.host.sendAvailableCommands();
    } catch {
      // Advisory: the connection or session may already be closing.
    }
  }

  private emitTitleUpdate(sessionId: string, title: string): void {
    if (!title) return;
    const key = normalizeSessionId(sessionId);
    const titleSource = this.titleSources.get(key)?.source ?? 'auto';
    const dedupeKey = `${titleSource}:${title}`;
    if (this.reportedTitles.get(key) === dedupeKey) return;
    this.reportedTitles.set(key, dedupeKey);

    void this.connection
      .sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'session_info_update',
          title,
        },
      })
      .catch(() => {});

    if (this.options.parentCapability === undefined) return;
    void this.connection
      .extNotification(CHILD_NOTIFICATIONS.titleUpdate, {
        v: 1,
        sessionId,
        title,
        titleSource,
      })
      .catch(() => {});
  }

  private captureResultDelta(sessionKey: string, event: MidTurnEvent): void {
    if (event.kind !== 'threadMessage') return;
    const target = this.resolvePromptForDelta(sessionKey);
    if (!target) return;
    const message = event.message as
      | {
          type?: string;
          subtype?: string;
          num_turns?: number;
          result?: unknown;
          event?: {
            type?: string;
            delta?: { type?: string; text?: string };
          };
        }
      | undefined;
    if (
      message?.type === 'stream_event' &&
      message.event?.type === 'content_block_delta' &&
      message.event.delta?.type === 'text_delta' &&
      typeof message.event.delta.text === 'string'
    ) {
      const remaining = 16_385 - target.resultText.length;
      if (remaining > 0) {
        target.resultText += message.event.delta.text.slice(0, remaining);
      }
      return;
    }
    if (
      message?.type === 'result' &&
      message.subtype === 'success' &&
      message.num_turns === 0 &&
      typeof message.result === 'string' &&
      message.result.trim().length > 0 &&
      target.resultText.length === 0
    ) {
      target.resultText = message.result.slice(0, 16_385);
    }
  }

  private resolvePromptForDelta(
    sessionKey: string,
  ): ActivePromptRecord | undefined {
    const active = this.activePrompts.get(sessionKey);
    if (!active || active.size === 0) return undefined;
    if (active.size === 1) return active.values().next().value;
    const executingId = this.executingPromptIds.get(sessionKey);
    if (executingId) {
      for (const record of active) {
        if (record.promptId === executingId) return record;
      }
    }
    return active.values().next().value;
  }

  private activePromptsFor(sessionId: string): Set<ActivePromptRecord> {
    let set = this.activePrompts.get(sessionId);
    if (!set) {
      set = new Set();
      this.activePrompts.set(sessionId, set);
    }
    return set;
  }

  private cleanupSession(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    this.reportedModels.delete(key);
    this.reportedTitles.delete(key);
    this.titleSources.delete(key);
    this.activePrompts.delete(key);
    this.executingPromptIds.delete(key);
    this.turnLedger.clearSession(key);
    this.sessionStats.clearSession(key);
    this.sessionTasks.cleanupSession(key);
    this.runtimeMcp.cleanupSession(key);
    this.sessionRewind.cleanupSession(key);
    this.sessionGoal.cleanupSession(key);
    this.sessionSideActions.cleanupSession(key);
    this.options.updateMeta?.clearSession(key);
  }

  override async dispose(): Promise<void> {
    this.cleanupListeners();
    await super.dispose();
  }

  private cleanupListeners(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.activeWorkReporter?.dispose();
    this.activeWorkReporter = undefined;
    this.unsubscribeCommandQueue?.();
    this.unsubscribeCommandQueue = undefined;
    this.unsubscribeManager?.();
    this.unsubscribeManager = undefined;
    for (const { unsubscribe } of this.mcpUnsubscribers.values()) {
      unsubscribe();
    }
    this.mcpUnsubscribers.clear();
    for (const { unsubscribe } of this.taskRegistryUnsubscribers.values()) {
      unsubscribe();
    }
    this.taskRegistryUnsubscribers.clear();
    coreEvents.off(CoreEvent.SessionTitleChanged, this.onSessionTitleChanged);
    coreEvents.off(
      CoreEvent.HookDiagnosticsChanged,
      this.onHookDiagnosticsChanged,
    );
    this.sessionSideActions.dispose();
    this.options.updateMeta?.dispose();
  }

  private startActiveWorkReporter(
    intervalMs: number,
    categories: readonly ActiveWorkHoldCategory[],
  ): void {
    this.activeWorkReporter?.dispose();
    if (!this.unsubscribeCommandQueue) {
      this.unsubscribeCommandQueue = subscribeCommandQueueChanges((event) => {
        if (
          !event.sessionId ||
          this.manager.isLive(event.sessionId) ||
          this.manager.isLive(normalizeSessionId(event.sessionId))
        ) {
          this.activeWorkReporter?.notifyChanged();
        }
      });
    }
    for (const sessionId of this.manager.getActiveSessionIds?.() ?? []) {
      this.attachSessionTaskRegistryListener(sessionId);
    }
    this.activeWorkReporter = new ActiveWorkReporter(
      (method, params) => this.connection.extNotification(method, params),
      () =>
        (this.manager.getActiveSessionIds?.() ?? []).map((sessionId) => ({
          sessionId,
          evaluate: (options) =>
            this.evaluateSessionActiveWorkFor(sessionId, options),
        })),
      intervalMs,
      categories,
    );
  }

  private evaluateSessionActiveWorkFor(
    sessionId: string,
    options?: CollectActiveWorkOptions,
  ) {
    const key = normalizeSessionId(sessionId);
    const session =
      this.manager.get?.(sessionId) ??
      (key !== sessionId ? this.manager.get?.(key) : undefined);
    const taskRegistry = this.getLiveTaskRegistry(session);
    const config = this.getLiveSessionConfig(sessionId);
    const effectiveSessionId = config?.getSessionId?.() ?? sessionId;
    const effectiveSessionKey = normalizeSessionId(effectiveSessionId);
    const inFlightCommands = getInFlightDrainBatch().filter(
      (cmd) =>
        cmd.targetAgentId === undefined &&
        cmd.sessionId !== undefined &&
        normalizeSessionId(cmd.sessionId) === effectiveSessionKey,
    );
    return evaluateSessionActiveWork(
      {
        sessionId,
        hasActivePrompt: (this.activePrompts.get(key)?.size ?? 0) > 0,
        isTurnRunning: session?.isTurnRunning?.() === true,
        tasks: taskRegistry?.all?.() ?? [],
        supersededNotifications:
          taskRegistry?.getSupersededNotifications?.() ?? [],
        isWaitingForBackgroundShell: taskRegistry?.isWaitingForBackgroundShell
          ? (task) => taskRegistry.isWaitingForBackgroundShell(task)
          : undefined,
        queuedCommands: [
          ...getSessionCommandQueue(effectiveSessionId),
          ...inFlightCommands,
        ],
        cronManager: config?.getCronManager?.(),
      },
      options,
    );
  }

  private getLiveTaskRegistry(
    session: ReturnType<NonNullable<AcpServerParams['manager']['get']>>,
  ) {
    if (!session) return undefined;
    try {
      return session.taskRegistry;
    } catch {
      return undefined;
    }
  }

  private attachSessionTaskRegistryListener(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    const session = this.manager.get?.(sessionId);
    const registry = this.getLiveTaskRegistry(session);
    if (!session || !registry || typeof registry.on !== 'function') return;
    if (this.taskRegistryUnsubscribers.get(key)?.session === session) return;
    this.detachSessionTaskRegistryListener(key);
    const onChange = () => {
      this.activeWorkReporter?.notifyChanged();
    };
    registry.on('task_registered', onChange);
    registry.on('task_updated', onChange);
    registry.on('task_removed', onChange);
    this.taskRegistryUnsubscribers.set(key, {
      session,
      unsubscribe: () => {
        registry.off('task_registered', onChange);
        registry.off('task_updated', onChange);
        registry.off('task_removed', onChange);
      },
    });
  }

  private detachStaleSessionTaskRegistryListener(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    const entry = this.taskRegistryUnsubscribers.get(key);
    if (!entry) return;
    if (
      this.manager.isLive(sessionId) &&
      this.manager.get?.(sessionId) === entry.session
    ) {
      return;
    }
    this.detachSessionTaskRegistryListener(key);
  }

  private detachSessionTaskRegistryListener(sessionKey: string): void {
    const entry = this.taskRegistryUnsubscribers.get(sessionKey);
    if (!entry) return;
    this.taskRegistryUnsubscribers.delete(sessionKey);
    entry.unsubscribe();
  }

  private verifyParent(supplied: unknown): void {
    if (this.parentState === 'pending') {
      this.parentState = matchesCapability(
        this.options.parentCapability,
        supplied,
      )
        ? 'accepted'
        : 'rejected';
    }
    if (this.parentState === 'rejected') {
      throw RequestError.invalidParams(
        undefined,
        'Invalid private ACP parent capability',
      );
    }
  }
}

function readInvocationContext(
  meta: Record<string, unknown> | null | undefined,
): {
  promptId?: string;
  originatorClientId?: string;
} {
  const raw = meta?.[INVOCATION_CONTEXT_META_KEY];
  if (!raw || typeof raw !== 'object') return {};
  const record = raw as Record<string, unknown>;
  const promptId =
    typeof record['promptId'] === 'string' && record['promptId'].length > 0
      ? record['promptId']
      : undefined;
  const originatorClientId =
    typeof record['originatorClientId'] === 'string' &&
    record['originatorClientId'].length > 0
      ? record['originatorClientId']
      : undefined;
  return { promptId, originatorClientId };
}

function extractPromptText(
  blocks: PromptRequest['prompt'],
): string | undefined {
  const texts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && block.text) texts.push(block.text);
  }
  return texts.length > 0 ? texts.join('\n') : undefined;
}

function isExplicitRenamePrompt(promptText: string | undefined): boolean {
  return (
    promptText !== undefined && /^\/rename\s+\S/.test(promptText.trimStart())
  );
}

function requestedSessionId(params: NewSessionRequest): string | undefined {
  return parseRequestedSessionId(
    params._meta?.[REQUESTED_SESSION_ID_META_KEY],
    REQUESTED_SESSION_ID_META_KEY,
  );
}

function matchesCapability(
  expected: string | undefined,
  supplied: unknown,
): boolean {
  if (expected === undefined) return true;
  if (typeof supplied !== 'string') return false;
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return (
    suppliedBytes.length === expectedBytes.length &&
    timingSafeEqual(suppliedBytes, expectedBytes)
  );
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// packages/acp-bridge's ndJsonStream rejects JSON-RPC error messages over
// 1024 UTF-8 bytes as `ndjson_invalid_message` and tears down the child.
const MAX_JSON_RPC_ERROR_MESSAGE_BYTES = 1024;
const TRUNCATION_SUFFIX = '...';

function normalizeSessionRestoreError(
  sessionId: string,
  error: unknown,
): unknown {
  if (!(error instanceof RequestError)) {
    if (
      error instanceof Error &&
      Buffer.byteLength(error.message, 'utf8') >
        MAX_JSON_RPC_ERROR_MESSAGE_BYTES
    ) {
      return new RequestError(
        -32603,
        truncateUtf8(error.message, MAX_JSON_RPC_ERROR_MESSAGE_BYTES),
      );
    }
    return error;
  }
  const dataCode =
    error.data && typeof error.data === 'object'
      ? (error.data as { code?: unknown }).code
      : undefined;
  const safeSessionId =
    isSafeSessionFileStem(sessionId) &&
    !/^\d+$/.test(sessionId) &&
    Buffer.byteLength(sessionId, 'utf8') <= 256;
  if (
    dataCode === 'NO_SESSIONS_FOUND' ||
    (dataCode === 'INVALID_SESSION_IDENTIFIER' && safeSessionId)
  ) {
    return RequestError.resourceNotFound(
      safeSessionId ? `session:${sessionId}` : undefined,
    );
  }
  if (
    Buffer.byteLength(error.message, 'utf8') > MAX_JSON_RPC_ERROR_MESSAGE_BYTES
  ) {
    return new RequestError(
      error.code,
      truncateUtf8(error.message, MAX_JSON_RPC_ERROR_MESSAGE_BYTES),
      error.data,
    );
  }
  return error;
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const budget = Math.max(
    0,
    maxBytes - Buffer.byteLength(TRUNCATION_SUFFIX, 'utf8'),
  );
  let result = '';
  let used = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > budget) break;
    result += ch;
    used += chBytes;
  }
  return `${result}${TRUNCATION_SUFFIX}`;
}
