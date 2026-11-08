/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  assertHookExecutionOwner,
  captureHookExecutionOwner,
  runWithHookExecutionOwner,
} from '../hooks/hook-execution-context.js';
import type { SessionSourceService } from '../services/session-sources.js';
import type { GeneratedUiStateService } from '../services/generated-ui-state.js';
import type { RequestLifecycleEvent } from '../telemetry/request-lifecycle.js';
import { getInvocationContext } from '../utils/invocation-context.js';

import { resolveProviderProtocol } from '../models/modelRegistry.js';
import {
  subscriptionModelUnavailable,
  type SubscriptionScene,
} from '../qwen/subscription-models.js';
import { QwenSubscriptionSession } from '../qwen/subscription-session.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '../qwen/oauth-config.js';
import { refreshModelCatalog } from '../models/model-catalog-refresh.js';
import {
  getModelPreferenceKey,
  resolveModelPreferenceReasoning,
  type ModelPreferences,
} from '../models/model-preferences.js';
import {
  captureReasoningSnapshot,
  validateReasoningCapabilities,
  resolveReasoningForModel,
  type ReasoningSnapshot,
} from '../core/reasoning-overrides.js';
import { getBuiltinDeepSeekReasoning } from '../core/deepseek-reasoning.js';
import { getRequestModel } from '../core/request-model.js';
import { ModelAvailabilityService } from '../core/model-availability-service.js';

// Node built-ins
import type { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import process from 'node:process';

// Types
import type {
  ContentGenerator,
  ContentGeneratorConfig,
  InputModalities,
} from '../core/contentGenerator.js';
import type { ContentGeneratorConfigSources } from '../core/contentGenerator.js';
import {
  getGptReasoningCapabilities,
  normalizeReasoningEffort,
  setGeneratorReasoningEffort,
  type ReasoningEffort,
} from '../core/reasoning-effort.js';
import { stripRuntimeSnapshotPrefix } from '../utils/runtimeModelPrefix.js';
import type { MCPOAuthConfig } from '../mcp/oauth-provider.js';
import type { ShellExecutionConfig } from '../services/shellExecutionService.js';
import type { VisionBridgeModelSelection } from '../services/visionBridge/vision-bridge-service.js';
import {
  getQualifiedVisionModelId,
  isFullTurnVisionCapable,
  selectVisionBridgeModel,
} from '../services/visionBridge/vision-bridge-service.js';
import type { AnyToolInvocation } from '../tools/tools.js';
import type {
  NormalizedOmniProcessingConfig,
  OmniPolicyToolsSettings,
} from '../omni/policy/types.js';
import type { OmniUploadConfig } from '../omni/upload-config.js';
import type { NormalizedOmniMemoryConfig } from '../services/media-memory/config.js';
import { MediaResourceRegistry } from '../services/media-memory/registry.js';
import type { ArenaManager } from '../agents/arena/ArenaManager.js';
import { ArenaAgentClient } from '../agents/arena/ArenaAgentClient.js';
import type { TeamManager } from '../agents/team/TeamManager.js';
import type { TeamContext } from '../agents/team/types.js';

// Core
import { BaseLlmClient } from '../core/baseLlmClient.js';
import { LlmClient } from '../core/client.js';
import { resolveInteractionMode } from '../core/prompts.js';
import type { OutputStyleDefinition } from '../core/output-styles.js';
import {
  WorkflowModeContext,
  type PreparedWorkflowMode,
  type WorkflowModeSnapshot,
  type WorkflowModeState,
} from '../core/workflow-mode.js';
import {
  resolveWorkflowContext,
  type WorkflowIntent,
} from '../core/workflow-intent.js';
import {
  AuthType,
  createContentGenerator,
  resetPreloadedContentGenerator,
  resolveContentGeneratorConfigWithSources,
} from '../core/contentGenerator.js';
import { tokenLimit } from '../core/tokenLimits.js';
import {
  getRuntimeContentGenerator,
  isTopLevelSession,
} from '../agents/runtime/agent-context.js';
import type { ExternalAgentExecutor } from '../agents/runtime/subagent-executor.js';
import type {
  ExecutionEnvironment,
  ExecutionEnvironmentFactory,
} from '../services/execution-environment.js';
import {
  ExecutionCleanupError,
  MANAGED_RUNTIME_TOOL_NAMES,
  ManagedRuntimeOutcomeUnknownError,
} from '../services/execution-environment.js';
import { isTieredEffortWireModel } from '../core/modalityDefaults.js';
import {
  DashScopeOpenAICompatibleProvider,
  selectDashScopeThinkingKnob,
} from '../core/openaiContentGenerator/provider/dashscope.js';

// Services
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { FileHistoryService } from '../services/fileHistoryService.js';
import {
  type FileSystemService,
  StandardFileSystemService,
  type FileEncodingType,
} from '../services/fileSystemService.js';
import { cleanupStaleAgentWorktrees } from '../services/worktreeCleanup.js';
import { resolveWorktreeRootPath } from '../utils/worktree-root.js';
import {
  CronScheduler,
  DEFAULT_RECURRING_MAX_AGE_DAYS,
  normalizeRecurringMaxAge,
} from '../services/cronScheduler.js';
import { createCronGateRunner } from '../services/cron-gate.js';
import {
  MemoryPressureMonitor,
  DEFAULT_PRESSURE_CONFIG,
  validateMemoryPressureConfig,
  type MemoryPressureConfig,
} from '../services/memoryPressureMonitor.js';
import { findGitRoot } from '../utils/gitUtils.js';

// Tools — only lightweight imports; tool classes are lazy-loaded via dynamic import
import {
  MCPServerStatus,
  getMCPServerStatus,
  type SendSdkMcpMessage,
} from '../tools/mcp-client.js';
import { setMemoryFilename } from '../utils/memory-constants.js';
import { canUseRipgrep } from '../utils/ripgrepUtils.js';
import { recordStartupEvent } from '../utils/startupEventSink.js';
import { ToolRegistry, type ToolFactory } from '../tools/tool-registry.js';
import type { McpBudgetEvent } from '../tools/mcp-client-manager.js';
import { ToolNames } from '../tools/tool-names.js';
import { forgetAutofixPrSession } from '../tools/autofix-pr-grants.js';
import {
  ToolMode,
  type ToolMode as ToolModeValue,
  type ToolExecutionMode,
} from '../tools/code-mode.js';
import { CodeModeSession } from '../code-mode/session.js';
import type {
  ArtifactHostConfig,
  ArtifactOssConfig,
} from '../tools/artifact/publisher.js';
import type {
  LspClient,
  LspServiceReinitializeResult,
  LspStatusSnapshot,
} from '../lsp/types.js';
import type { InstructionLoadReason } from '../hooks/types.js';
import {
  resolveAgentLoopSwitch,
  UNIFIED_SURFACE_DEFAULTS,
  EVENT_BUS_SURFACE_DEFAULTS,
  type AgentLoopSurface,
  type AgentLoopPath,
} from './agent-loop-rollout.js';
import { ApprovalMode } from './approval-mode.js';

// Other modules
import { ideContextStore } from '../ide/ideContext.js';
import { InputFormat, OutputFormat } from '../output/types.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { SkillManager } from '../skills/skill-manager.js';
import { clearCollectedSkillEntriesCache } from '../tools/skill-utils.js';
import { maybeRunAutoSkillCurator } from '../skills/skill-curator.js';
import {
  authoredSkillName,
  skillRestrictionNames,
  type SkillLevel,
} from '../skills/types.js';
import {
  PermissionManager,
  type ToolRegistrationStatus,
} from '../permissions/permission-manager.js';
import {
  type AutoModeDenialState,
  createDenialState,
  resetDenialState,
} from '../permissions/denialTracking.js';
import { parseRule } from '../permissions/rule-parser.js';
import { clearSessionCommits } from '../permissions/destructive-commands.js';
import { SubagentManager } from '../subagents/subagent-manager.js';
import type { SubagentConfig } from '../subagents/types.js';
import { BackgroundTaskRegistry } from '../agents/background-tasks.js';
import { MonitorRegistry } from '../services/monitorRegistry.js';
import { normalizeImageGenerationBaseUrl } from '../services/image-generation-service.js';
import { isImageGenerationCapable } from '../models/image-generation-capability.js';
import { BackgroundAgentResumeService } from '../agents/background-agent-resume.js';
import { BackgroundShellRegistry } from '../services/backgroundShellRegistry.js';
import { WorkflowRunRegistry } from '../agents/workflow-run-registry.js';
import { TurnBudget } from '../core/turn-budget.js';
import {
  isWorkflowSizeGuideline,
  resolveWorkflowSizeGuidelineSetting,
  type WorkflowSizeGuideline,
  type WorkflowSizeGuidelineSetting,
} from '../agents/runtime/workflow-size.js';
import { FileReadCache } from '../services/fileReadCache.js';
import { resolveStopHookBlockingCap } from '../hooks/stopHookCap.js';
import { buildContextUsage } from '../hooks/context-usage.js';
import {
  DEFAULT_OTLP_ENDPOINT,
  DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH,
  DEFAULT_TELEMETRY_TARGET,
  SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT,
  isValidSensitiveSpanAttributeMaxLength,
  isTelemetrySdkInitialized,
  addDaemonRequestAttribute,
  initializeTelemetry,
  shutdownTelemetry,
  refreshSessionContext,
  logStartSession,
  logSessionEnd,
  logRipgrepFallback,
  logGoalState,
  goalStateEventFromSnapshot,
  RipgrepFallbackEvent,
  StartSessionEvent,
  type TelemetryTarget,
} from '../telemetry/index.js';
import {
  ExtensionManager,
  type Extension,
} from '../extension/extensionManager.js';
import {
  HookSystem,
  createHookOutput,
  createInstructionsLoadedCallback,
} from '../hooks/index.js';
import { MessageBus } from '../confirmation-bus/message-bus.js';
import type { ManagedHookDispatcher } from '../hooks/hookEventHandler.js';
import {
  MessageBusType,
  type HookExecutionRequest,
  type HookExecutionResponse,
} from '../confirmation-bus/types.js';
import {
  PermissionMode,
  NotificationType,
  type PermissionDeniedReason,
  type PermissionSuggestion,
  type HookEventName,
  type HookDefinition,
  type PostToolBatchToolCall,
  type AgentType,
  type HookPhase,
  type InstructionMemoryType,
  type PostCompactTrigger,
  type PreCompactTrigger,
  type SessionEndReason,
  type SessionStartSource,
  type StopFailureErrorType,
  type TodoItem,
  type TodoStatus,
  type UserPromptSource,
} from '../hooks/types.js';
import { fireNotificationHook } from '../core/toolHookTriggers.js';
import {
  createGoalRuntime,
  GoalPersistenceUnavailableError,
  type GoalRuntime,
  type GoalTurnHost,
} from '../goals/goal-runtime.js';
import type { PendingGoalProposal } from '../goals/goal-tools.js';
import type { GoalRecoveryRecord } from '../goals/goal-persistence.js';
import { GOAL_DEFAULT_TOKEN_BUDGET } from '../goals/goal-protocol.js';
import { createGoalVerifier } from '../goals/goal-verifier.js';
import type { ToolInvocationGuard } from '../core/tool-invocation-guard.js';
import {
  createAgentHostToolInvocationGuard,
  createAgentToolInvocationGuard,
  createSessionAgentToolInvocationGuard,
} from '../agents/workspace-agents/capability.js';
import type {
  ExecutionSandboxPolicy,
  ResolvedExecutionSandboxPolicy,
} from '../sandbox/sandbox-execution.js';
import {
  admitShellSandbox,
  probeShellSandbox,
  assertShellSandboxCwd,
} from '../sandbox/runtime-shell-policy.js';

// Utils
import { shouldAttemptBrowserLaunch } from '../utils/browser.js';
import { FileExclusions } from '../utils/ignorePatterns.js';
import { shouldDefaultToNodePty } from '../utils/shell-utils.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import { isSubpath } from '../utils/paths.js';
import { type ToolName } from '../tools/tool-utils.js';
import { FatalConfigError, getErrorMessage } from '../utils/errors.js';
import { normalizeProxyUrl } from '../utils/proxyUtils.js';
import {
  loadUndici,
  setResolvedProxyUrlForRuntimeFetch,
  redactProxyError,
} from '../utils/runtimeFetchOptions.js';

// Local config modules
import {
  BUNDLED_GENERATED_UI_SERVER,
  BUNDLED_GENERATED_UI_SKILL,
  BUNDLED_GENERATED_UI_TOOL,
  type BundledGeneratedUiConfig,
  type BundledGeneratedUiStatus,
} from './generated-ui.js';
import { normalizeMcpToolName } from '../utils/tool-name-utils.js';
import type { FileFilteringOptions } from '../utils/file-filtering-options.js';
import {
  DEFAULT_FILE_FILTERING_OPTIONS,
  DEFAULT_MEMORY_FILE_FILTERING_OPTIONS,
} from '../utils/file-filtering-options.js';
import { DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES } from '../utils/qwenIgnoreParser.js';
import { DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD } from './clearContextDefaults.js';
import { DEFAULT_QWEN_EMBEDDING_MODEL } from './models.js';
import type {
  MCPServerConfig,
  McpServerUnavailableReason,
} from './mcp-server-config.js';
import { matchesAnyServerPattern } from './mcp-server-config.js';
import {
  registerSessionModel,
  registerSessionProjectDir,
  sessionIdContext,
  unregisterSessionModel,
  unregisterSessionProjectDir,
} from '../utils/sessionIdContext.js';
import { Storage } from './storage.js';
import {
  ChatRecordingService,
  type ChatRecordingFailureEvent,
  type ChatRecordingFailureListener,
  type ManagedSessionRecordWriter,
} from '../services/chatRecordingService.js';
import { CHARS_PER_TOKEN } from '../services/tokenEstimation.js';
import {
  clearRuntimeStatus,
  writeRuntimeStatus,
} from '../utils/runtimeStatus.js';
import {
  deriveSessionName,
  patchSessionRecord,
  SHARED_RECORD_SLOT,
  type SessionRecordSlot,
  type SessionRegistration,
  unregisterSession,
} from '../services/session-registry.js';
import { delay } from '../utils/retry.js';
import {
  SessionService,
  type ResumedSessionData,
} from '../services/sessionService.js';
import type {
  SessionRestoreProjection,
  SessionRuntimeResumeState,
} from '../services/session-transcript-reader.js';
import {
  assertSessionExecutionEngine,
  SessionExecutionEngineError,
  type SessionExecutionEngine,
} from '../services/session-execution-engine.js';
import {
  openManagedSession,
  type ManagedSession,
} from '../managed-runtime/managed-session-assembly.js';
import {
  EMPTY_COMMIT_PREFIX_HASH,
  LocalManagedSessionAuthority,
  ManagedSessionUncommittedTailError,
} from '../managed-runtime/managed-session-authority.js';
import { LocalJsonlManagedSessionJournalStore } from '../managed-runtime/local-jsonl-managed-session-journal-store.js';
import {
  acquireLocalManagedSessionWriter,
  prepareLocalManagedSessionWriter,
} from '../managed-runtime/local-managed-session-writer.js';
import { LocalManagedSessionResourceStore } from '../managed-runtime/managed-session-resources.js';
import {
  LocalManagedRuntimeOutcomes,
  unresolvedRuntimeWorkReason,
} from '../managed-runtime/managed-runtime-outcomes.js';
import { readManagedSessionRecords } from '../managed-runtime/managed-session-message-projection.js';
import {
  MANAGED_SESSION_FORMAT_VERSION,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
} from '../managed-runtime/managed-session-records.js';
import {
  isManagedSessionTranscriptSync,
  localManagedSessionKey,
  readManagedExecutionEvidenceSync,
} from '../utils/sessionStorageUtils.js';
import {
  SessionTranscriptChangedError,
  SessionWriterError,
  SessionWriterLease,
  SessionWriterLostError,
  SessionWriterUnavailableError,
  type SessionWriterCommitProof,
} from '../services/session-writer-lease.js';
import { createHash, randomUUID } from 'node:crypto';
import { loadServerHierarchicalMemory } from '../memory/memoryDiscovery.js';
import {
  ConditionalRulesRegistry,
  type ExtensionRuleSource,
} from './rulesDiscovery.js';
import {
  createDebugLogger,
  setDebugLogSession,
  type DebugLogger,
} from '../utils/debugLogger.js';
import {
  getAutoMemoryRoot,
  getAutoMemoryIndexPath,
  getMemoryBaseDir,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryIndexPath,
  getUserAutoMemoryRoot,
  type ProjectMemoryOwner,
} from '../memory/paths.js';
import {
  type AutoMemoryIndexRead,
  readAutoMemoryIndexWithStats,
  readUserAutoMemoryIndexWithStats,
} from '../memory/store.js';
import {
  rebuildAutoMemoryIndexAtRoot,
  rebuildManagedAutoMemoryIndex,
  rebuildTeamAutoMemoryIndex,
  rebuildUserAutoMemoryIndex,
  TeamMemoryRootSecurityError,
} from '../memory/indexer.js';
import { syncTeamMemory } from '../memory/team-memory-sync.js';
import { getTeamMemoryShareabilityWarning } from '../memory/team-memory-git-status.js';
import { MemoryManager } from '../memory/manager.js';
import {
  getProjectMetadataMigrationRoots,
  scanMemoryMetadataCorpusStatus,
  type MemoryMetadataCorpusStatus,
} from '../memory/metadata-migration.js';
import {
  buildAutoMemoryIndexContext,
  buildResidentAutoMemoryPrompt,
  buildStructuredAutoMemoryPrompt,
} from '../memory/prompt.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import { isSafeModeEnv } from '../utils/safe-mode.js';

const gitCoAuthorLogger = createDebugLogger('GIT_CO_AUTHOR');
const memoryPressureConfigLogger = createDebugLogger('MEMORY_PRESSURE');

const MEMORY_CONTEXT_WARNING_RATIO = 0.15;

export type MemoryRecallMode = 'legacy' | 'structured';

export interface PreparedMemoryRecallTransition {
  from: MemoryRecallMode;
  to: MemoryRecallMode;
  revision: string;
  autoMemoryPrompt: string;
  previousRevision: string;
  previousAutoMemoryPrompt: string;
}

// Absolute ceiling on the same warning: 15% of a 1M window is 150,000 tokens,
// so the ratio alone means a large-window session can carry an enormous
// always-on context and never be told. The cost of that context is the same on
// every model (#12029); the #12028 sample carried 15,400 tokens of it and drew
// no warning at all.
const MEMORY_CONTEXT_WARNING_MAX_TOKENS = 10_000;

/** Re-inject the active Todo reminder every Nth tool turn, not every turn. */
const ACTIVE_TODO_REMINDER_REFRESH_TURNS = 3;

// Default `tools.toolSearch.threshold` (percent of the context window):
// mirrors the settings-schema default in packages/cli. `0` keeps every
// deferred tool behind the bridge, which is now affordable because a bridge
// reveal never rewrites the declaration list.
const DEFAULT_TOOL_SEARCH_THRESHOLD = 0;

// Horizon a Managed session activation records; it is renewed at a third of
// it while the session is open. Liveness of a local session is its writer
// lock, so the horizon only bounds how long a reader treats an activation
// without a live lock as possibly current.
const MANAGED_ACTIVATION_LEASE_MS = 5 * 60 * 1000;

function normalizeVisionBridgeTimeoutMs(
  timeoutMs: number | undefined,
): number | undefined {
  return timeoutMs !== undefined &&
    Number.isInteger(timeoutMs) &&
    timeoutMs > 0 &&
    timeoutMs <= 2_147_483_647
    ? timeoutMs
    : undefined;
}

/** The recorder's view of a Managed Session log. */
function managedRecordWriter(
  managed: ManagedSession,
  log: { readonly transcriptPath: string; readonly runtimeBaseDir: string },
): ManagedSessionRecordWriter {
  return {
    canCarry: (record) => managed.sink.canCarry(record),
    write: (record) => managed.sink.write(record),
    // Every record the reader replays, not only messages: turn results, goal
    // state and the other records the chain passes through are parents too.
    project: () =>
      readManagedSessionRecords({
        transcriptPath: log.transcriptPath,
        runtimeBaseDir: log.runtimeBaseDir,
        sessionKey: managed.authority.sessionHeader.sessionKey,
      }),
    stopAdvancing: () => stopAdvancing(managed),
    commitProof: () => managedCommitProof(managed),
    logSize: () => {
      try {
        return fs.statSync(log.transcriptPath).size;
      } catch {
        return undefined;
      }
    },
  };
}

async function stopAdvancing(managed: ManagedSession): Promise<void> {
  // Stops renewing the activation. The lease was adopted, so the session's
  // own close, or the activation that failed, seals it afterwards.
  await managed.close();
  await managed.releaseActivation();
}

function managedCommitProof(managed: ManagedSession): SessionWriterCommitProof {
  const proof = managed.authority.commitProof;
  return {
    last_commit_sequence: proof.lastCommitSequence,
    committed_prefix_hash: proof.committedPrefixHash,
  };
}

import {
  ModelsConfig,
  type ModelProvidersConfig,
  type ProviderProtocolConfig,
  type AvailableModel,
  type ResolvedModelConfig,
  type RuntimeModelSnapshot,
  type AllowlistDroppedModel,
} from '../models/index.js';
import type { ModelSwitchOptions } from '../models/modelsConfig.js';
import { resolveModelId } from '../utils/modelId.js';
import type { WebSearchSettings } from '../tools/web-search.js';
import type { ClaudeMarketplaceConfig } from '../extension/claude-converter.js';

export function parseVisionModelSetting(setting: string | undefined):
  | {
      selector: string;
      baseUrl?: string;
    }
  | undefined {
  if (!setting) return undefined;
  const nullIdx = setting.indexOf('\0');
  if (nullIdx < 0) return { selector: setting };
  const selector = setting.slice(0, nullIdx);
  if (!selector) return undefined;
  return {
    selector,
    baseUrl: setting.slice(nullIdx + 1) || undefined,
  };
}

function formatVisionModelSettingForLog(setting: string): string {
  return setting.replace(/\0/g, '\\0');
}

export function isValidAdvisorMaxUses(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function normalizeAdvisorModel(model: string | undefined): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'off') return undefined;
  return trimmed;
}

// Re-export types
export type { AnyToolInvocation, FileFilteringOptions, MCPOAuthConfig };
export {
  DEFAULT_FILE_FILTERING_OPTIONS,
  DEFAULT_MEMORY_FILE_FILTERING_OPTIONS,
};

export type ModelInvocableCommandExecutorResult = string | { error: string };

export {
  ApprovalMode,
  APPROVAL_MODES,
  APPROVAL_MODE_INFO,
  type ApprovalModeInfo,
  type ApprovalModeValue,
} from './approval-mode.js';

/**
 * Thrown by `Config.setApprovalMode` when the requested mode would grant
 * privileged tool autonomy in a folder the user has not marked as trusted.
 *
 * Why: the daemon mutation route at `POST /session/:id/approval-mode` needs
 * to recognize this specific class of rejection and translate it into a
 * structured `errorKind: 'auth_env_error'` rather than a generic 500.
 * Using a named subclass lets the bridge match by `err.name` without
 * depending on the message text (which would drift across i18n).
 */
export class TrustGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrustGateError';
  }
}

/**
 * Why `Config.setApprovalMode` refuses a privileged mode in a session-agents
 * session: every write or command an agent runs there asks the person in the
 * chat session (see `Config.markSessionAgentSession`).
 */
const SESSION_AGENT_APPROVAL_MODE_ERROR =
  'A session agent always asks before writing or running commands; its approval mode stays "default".';

type ManualPlanExitNoticeEventKind = 'clear' | 'manual-exit';

interface ManualPlanExitNoticeEventState {
  version: number;
  kind: ManualPlanExitNoticeEventKind;
}

interface ManualPlanExitNoticeCursorState {
  seenVersion: number;
}

export interface ManualPlanExitNotice {
  version: number;
  currentMode: ApprovalMode;
}

/**
 * Settings for the AUTO approval mode classifier.
 *
 * `hints` and `environment` are natural-language strings injected additively
 * into the classifier's system prompt; they do NOT use rule-matching syntax.
 * Use `permissions.allow / ask / deny` for hard rules.
 */
export interface AutoModeSettings {
  classifier?: {
    timeouts?: {
      /** Stage-1 fast classifier timeout in milliseconds. */
      stage1Ms?: number;
      /** Stage-2 review classifier timeout in milliseconds. */
      stage2Ms?: number;
    };
    thinking?: {
      /** Whether stage 2 may use provider/API-level thinking. */
      stage2Enabled?: boolean;
    };
  };
  hints?: {
    /** Natural-language descriptions of actions the user wants AUTO mode to allow. */
    allow?: string[];
    /**
     * Natural-language descriptions of destructive / irreversible actions the
     * user wants AUTO mode to soft-block. Soft-block means the classifier
     * blocks the action unless the user's most recent explicit request
     * authorised that exact action and scope.
     */
    softDeny?: string[];
    /**
     * Natural-language descriptions of security-boundary actions the user
     * wants the AUTO classifier to hard-block. Hard-block applies inside the
     * classifier even when an autoMode allow hint or recent user request would
     * normally authorise the action. This does not override
     * `permissions.allow`; use `permissions.deny` for deterministic hard
     * permission rules.
     */
    hardDeny?: string[];
    /**
     * @deprecated Use `softDeny`. Kept as a backward-compatible alias —
     * entries here are merged into the SOFT BLOCK user section.
     */
    deny?: string[];
  };
  /** Environment / context lines injected into the classifier's system prompt. */
  environment?: string[];
  /**
   * When true, ALL shell commands are routed through the auto-mode
   * classifier, including read-only commands that would otherwise be
   * auto-approved. Default false.
   */
  classifyAllShell?: boolean;
  /** AUTO classifier controls for third-party MCP tools. */
  mcp?: {
    /**
     * Forward MCP tool arguments (bounded and truncated) to the AUTO
     * classifier so it can judge what the agent is about to send to the
     * server. Default true. When false the classifier sees only the tool
     * name, which usually results in a conservative block.
     */
    forwardArguments?: boolean;
  };
}

export interface AccessibilitySettings {
  enableLoadingPhrases?: boolean;
  screenReader?: boolean;
}

export interface BugCommandSettings {
  urlTemplate: string;
}

export interface ChatCompressionSettings {
  /**
   * Estimated tokens for a single inline image / document part when
   * apportioning chars across history during compression size estimation.
   * Also used as the placeholder budget when stripping inline media
   * out of the side-query compaction prompt. Default 1600.
   * Env override: `QWEN_IMAGE_TOKEN_ESTIMATE`.
   */
  imageTokenEstimate?: number;
  /**
   * Number of most-recently-touched files whose current content is
   * restored (embedded or referenced) after auto-compaction. Default 5.
   * Env override: `QWEN_COMPACT_MAX_RECENT_FILES`.
   */
  maxRecentFilesToRetain?: number;
  /**
   * Number of most-recent images (tool screenshots / user pastes)
   * restored after auto-compaction. Default 3.
   * Env override: `QWEN_COMPACT_MAX_RECENT_IMAGES`.
   */
  maxRecentImagesToRetain?: number;
  /**
   * When true, auto-compaction also fires once the number of
   * tool-returned images accumulated in history reaches
   * `screenshotTriggerThreshold`, independent of token usage. Aimed at
   * computer-use sessions where frequent screenshots dilute model
   * attention without necessarily exceeding the token budget. Default true.
   * Env override: `QWEN_COMPACT_SCREENSHOT_TRIGGER` (`1`/`true`/`0`/`false`).
   */
  enableScreenshotTrigger?: boolean;
  /**
   * Tool-returned image count at or above which the screenshot trigger
   * fires (only when `enableScreenshotTrigger`). Default 20.
   * Env override: `QWEN_COMPACT_SCREENSHOT_THRESHOLD`.
   */
  screenshotTriggerThreshold?: number;
  /**
   * Inline image count at or above which historical image payloads are
   * replaced with text references and only recent images are reattached.
   * Below this threshold images stay in-place untouched. Default 20.
   * Env override: `QWEN_IMAGE_PAYLOAD_THRESHOLD`.
   */
  imagePayloadThreshold?: number;
}

export { DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD } from './clearContextDefaults.js';

/**
 * Settings for clearing stale or oversized tool-result context.
 * Threshold values of -1 mean "never clear" (disabled).
 */

export interface ClearContextOnIdleSettings {
  /** Minutes idle before clearing old tool results. Default 60. Use -1 to disable. */
  toolResultsThresholdMinutes?: number;
  /** Number of most-recent tool results to preserve. Default 5. */
  toolResultsNumToKeep?: number;
  /**
   * Total compactable tool result output chars before clearing old results.
   * Default 500000. Use -1 to disable.
   */
  toolResultsTotalCharsThreshold?: number;
}

export interface TelemetrySettings {
  enabled?: boolean;
  target?: TelemetryTarget;
  otlpEndpoint?: string;
  otlpProtocol?: 'grpc' | 'http';
  /** Per-signal endpoint override for traces (HTTP only). Used as-is without path appending. */
  otlpTracesEndpoint?: string;
  /** Per-signal endpoint override for logs (HTTP only). Used as-is without path appending. */
  otlpLogsEndpoint?: string;
  /** Per-signal endpoint override for metrics (HTTP only). Used as-is without path appending. */
  otlpMetricsEndpoint?: string;
  logPrompts?: boolean;
  /**
   * Stable end-user identifier written to GenAI spans as `gen_ai.user.id`.
   * This is an ARMS extension and may contain linkable personal data.
   */
  userId?: string;
  includeSensitiveSpanAttributes?: boolean;
  sensitiveSpanAttributeMaxLength?: number;
  outfile?: string;
  /**
   * Static resource attributes attached to every span/log/metric the SDK
   * exports (OTLP or file outfile — they share the same Resource).
   * Merged with `OTEL_RESOURCE_ATTRIBUTES`; settings win on key conflict.
   * Reserved keys (`service.version`, `session.id`) are dropped with a
   * `diag.warn`.
   */
  resourceAttributes?: Record<string, string>;
  /** Per-signal cardinality controls. */
  metrics?: TelemetryMetricsSettings;
  /**
   * Human-readable diagnostics produced while resolving
   * `resourceAttributes` (drops, coercions, reserved-key strips).
   * Populated by `resolveTelemetrySettings()`; the SDK emits a one-time
   * console summary at startup when this is non-empty so users notice
   * silent drops without scanning the OTel debug log.
   *
   * Not a user-settable field — operators should leave it unset.
   */
  resourceAttributeWarnings?: string[];
}

export type ResolvedTelemetrySettings = TelemetrySettings & {
  sensitiveSpanAttributeMaxLength: number;
};

export interface TelemetryMetricsSettings {
  /**
   * Include `session.id` on every metric data point. Default: false.
   *
   * WARNING: each CLI session creates a new value, causing unbounded
   * metric time-series fan-out at the backend. Only enable for
   * short-term debugging — spans and logs still carry session.id.
   */
  includeSessionId?: boolean;
}

/**
 * Security-relevant settings controlling what client-side correlation
 * data qwen-code writes into outbound LLM API requests.
 *
 * **Why this is a separate namespace from `telemetry.*`:** telemetry
 * controls data flow into the user's OWN observability backend (OTLP
 * collector / file outfile). The settings here control data flow OUT of
 * the qwen-code process and INTO third-party LLM provider request
 * streams (DashScope, OpenAI, Anthropic, etc.). Different recipients =
 * different consent decision, so a different settings tree.
 *
 * All values default to off / no propagation. Operators who want to
 * propagate trace context for server-side trace stitching (e.g. ARMS
 * Tracing + DashScope) opt in explicitly.
 */
export interface OutboundCorrelationSettings {
  /**
   * Inject W3C `traceparent` header on outbound HTTP requests
   * originated by undici / global `fetch` (LLM SDK calls, MCP
   * StreamableHTTP clients, WebFetch tool, etc.). Default: `false`.
   *
   * When `false`, the SDK is configured with a no-op
   * `TextMapPropagator` so trace context stays internal to the user's
   * OTLP collector (operator still gets client HTTP spans, but the
   * trace id is not written onto third-party request streams).
   *
   * When `true`, the OTel default W3C composite propagator
   * (`tracecontext` + `baggage`) is installed and `traceparent` is
   * written on every outbound `fetch`. Useful when the LLM provider
   * also reports into the operator's OTel collector — e.g. ARMS
   * Tracing + DashScope — for cross-process trace stitching.
   */
  propagateTraceContext?: boolean;
  /**
   * Allow `modelProviders[].generationConfig.customHeaders` values to
   * carry runtime placeholders such as `${session_id}`, expanded per
   * request. Default: disabled — a value with a placeholder is dropped
   * rather than sent.
   *
   * This is the consent decision, and it is the only part of the feature
   * that is global: *which* hosts may receive the value, and *what* the
   * header is called, are already answered by the provider entry the
   * header is attached to. It controls only `${session_id}` expansion and
   * cannot recover a header's provenance after settings are merged.
   */
  allowDynamicHeaderValues?: boolean;
}

export interface OutputSettings {
  format?: OutputFormat;
}

export interface GitCoAuthorSettings {
  commit: boolean;
  pr: boolean;
  name?: string;
  email?: string;
}

/**
 * Shape accepted by the Config constructor for the `gitCoAuthor` param.
 *
 * A plain `boolean` is accepted for backward compatibility: older settings
 * (shipped before commit and PR attribution were split) stored this field as
 * a single boolean, and we treat that as applying to both sub-toggles so
 * nobody's stored preference silently flips.
 */
export type GitCoAuthorParam = boolean | { commit?: boolean; pr?: boolean };

function normalizeGitCoAuthor(value: GitCoAuthorParam | undefined): {
  commit: boolean;
  pr: boolean;
} {
  if (typeof value === 'boolean') {
    return { commit: value, pr: value };
  }
  // Default to `true` (the schema default) ONLY when the sub-field
  // is genuinely absent. For PRESENT-but-non-boolean values, honor
  // common string forms (`"true"`/`"yes"`/`"on"`/`"1"` → true,
  // `"false"`/`"no"`/`"off"`/`"0"`/`""` → false) and treat anything
  // else as opt-out. settings.json is user-editable, and the previous
  // "default-to-true on mismatch" policy meant a hand-edited
  // `{ "commit": "false" }` silently activated attribution against
  // the user's clear intent. Safer-by-default: ambiguous values
  // disable rather than enable.
  const pickBool = (v: unknown, fieldName: string): boolean => {
    if (v === undefined) return true;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') {
      const lowered = v.trim().toLowerCase();
      if (
        lowered === 'true' ||
        lowered === 'yes' ||
        lowered === 'on' ||
        lowered === '1'
      ) {
        return true;
      }
      // Known disable-intent forms — silent (matches user intent).
      const knownDisable = ['false', 'no', 'off', '0', 'disabled', ''];
      if (!knownDisable.includes(lowered)) {
        // Unrecognised string — disable (safer-by-default) but log
        // so a user wondering "why is my setting being ignored?"
        // can see the actual coercion in QWEN_DEBUG_LOG_FILE.
        gitCoAuthorLogger.warn(
          `Unrecognized string value for general.gitCoAuthor.${fieldName}: ${JSON.stringify(v)}; treating as false. Accepted forms: true/yes/on/1, false/no/off/0/empty.`,
        );
      }
      return false;
    }
    if (typeof v === 'number') return v === 1;
    return false;
  };
  return {
    commit: pickBool(value?.commit, 'commit'),
    pr: pickBool(value?.pr, 'pr'),
  };
}

export type ExtensionOriginSource =
  | 'QwenCode'
  | 'Claude'
  | 'Gemini'
  | 'Qoder'
  | 'AgentPlugins';
export type ExtensionNetworkPolicy = 'public';

export interface ExtensionInstallMetadata {
  source: string;
  type:
    | 'git'
    | 'local'
    | 'link'
    | 'github-release'
    | 'npm'
    | 'archive-url'
    | 'snapshot';
  installId?: string;
  credentialPersistence?: 'stored';
  originSource?: ExtensionOriginSource;
  releaseTag?: string; // Only present for github-release and npm installs.
  gitCommit?: string; // Commit recorded when the installation source was cloned.
  externalContent?: boolean; // Installed content came from a source nested outside the recorded source.
  registryUrl?: string; // Only present for npm installs.
  ref?: string;
  autoUpdate?: boolean;
  allowPreRelease?: boolean;
  marketplaceConfig?: ClaudeMarketplaceConfig;
  pluginName?: string;
  networkPolicy?: ExtensionNetworkPolicy;
}

export const DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD = 25_000;
export const DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES = 1000;
/**
 * Per-message budget (chars) for the combined model-facing output of one
 * batch of tool calls. When a batch's total output exceeds this, the largest
 * results are offloaded to disk (with a recoverable pointer). `<= 0` disables.
 */
export const DEFAULT_TOOL_OUTPUT_BATCH_BUDGET = 200_000;

export type {
  McpServerScope,
  McpServerUnavailableReason,
} from './mcp-server-config.js';
export {
  isGatedMcpScope,
  matchesServerPattern,
  matchesAnyServerPattern,
  MCPServerConfig,
  isSdkMcpServerConfig,
  AuthProviderType,
} from './mcp-server-config.js';

export interface SandboxConfig {
  command: 'docker' | 'podman' | 'sandbox-exec' | 'bwrap';
  /**
   * Container image, required by `docker` and `podman`. The in-place backends
   * (`sandbox-exec`, `bwrap`) confine the current process instead of starting a
   * container, so `loadSandboxConfig` leaves this unset for them.
   */
  image?: string;
}

/**
 * General-purpose worktree settings (Phase D-2). Distinct from
 * {@link AgentsCollabSettings.arena.worktreeBaseDir}, which only governs
 * Arena multi-model worktrees.
 */
export interface WorktreeSettings {
  /**
   * Repository-relative directory where general-purpose and Web Shell
   * managed worktrees are created (default: `.qwen/worktrees`).
   * Must stay inside the repository: absolute paths, `..`, `.git`,
   * and `.qwen` directly are rejected.
   */
  root?: string;
  /**
   * Directories under the main repository to symlink into every
   * general-purpose worktree on creation (the `enter_worktree` tool,
   * `agent isolation: "worktree"`, and the `--worktree` startup flag).
   *
   * Paths must be relative to the repo root; absolute paths and any
   * entry containing `..` are rejected by the service. Entries that
   * resolve to git-internal paths (`.git`, `.qwen`) or overlap the
   * configured `worktree.root` are also rejected — symlinking those
   * would either break git inside the worktree or create a
   * worktrees-inside-worktrees loop. Missing source dirs and
   * pre-existing destinations are silently skipped.
   */
  symlinkDirectories?: readonly string[];
}

/** Settings shared across agents and multi-agent collaboration features. */
export interface AgentsCollabSettings {
  /** Built-in subagent settings */
  builtin?: {
    /** Model selector for the built-in Explore subagent (default: inherit). */
    exploreModel?: string;
  };
  /** Maps model grade names exposed to the Agent tool to model selectors. */
  modelGrades?: Record<string, string>;
  /** Optional whitelist of model grades exposed to the Agent tool. */
  allowedGrades?: string[];
  /** Default background mode for top-level regular subagents (default: true). */
  defaultBackground?: boolean;
  /**
   * Global maximum number of background sub-agents running concurrently.
   * When the cap is reached, additional launches wait for a slot.
   */
  maxParallelAgents?: number;
  /**
   * Per-model maximum number of top-level sub-agents running concurrently,
   * keyed by concrete model ID. Bounds both background and foreground
   * launches. For background launches the tighter of this cap and the global
   * `maxParallelAgents` binds; foreground launches are bounded by this cap
   * alone. Applies to top-level launches only — nested sub-agents, teammate
   * fan-out, foreground interactive forks, external-executor subagents, and
   * agents dispatched by a workflow script are not capped. Models not listed
   * here fall back to the global limit for background launches and are
   * uncapped for foreground launches — list a model here to bound its
   * foreground fan-out. Useful when a model has a lower concurrency capacity
   * than the rest.
   */
  maxParallelAgentsByModel?: Record<string, number>;
  /** Display mode for multi-agent sessions ('in-process' | 'tmux' | 'iterm2') */
  displayMode?: string;
  /** Arena-specific settings */
  arena?: {
    /** Custom base directory for Arena worktrees (default: ~/.qwen/arena) */
    worktreeBaseDir?: string;
    /** Preserve worktrees and state files after session ends */
    preserveArtifacts?: boolean;
    /** Maximum rounds (turns) per agent. No limit if unset. */
    maxRoundsPerAgent?: number;
    /** Total timeout in seconds for the Arena session. No limit if unset. */
    timeoutSeconds?: number;
  };
  /** Team-specific settings */
  team?: {
    /** Maximum number of teammates (default: 10). */
    maxTeammates?: number;
  };
}

export interface SessionWorkflowPlanRevision {
  planId: string;
  sourceCallId: string;
  todoIds: readonly string[];
  /**
   * Stamped when the bound plan exits PLAN mode through an approved
   * exit_plan_mode (Config.approveSessionWorkflowPlanRevision). The
   * approved/pending status lives on the session-global revision instead of
   * being derived from `getApprovalMode()`: per-agent Config wrappers carry
   * their OWN approvalMode (e.g. an `approvalMode: plan` subagent frontmatter)
   * while the revision is session-global, so a mode-based read would
   * misjudge an already-approved revision as a pending draft inside such a
   * wrapper.
   */
  approved?: boolean;
}

/** `goals.modelProposed`: whether the model may propose a Goal for approval. */
export type ModelProposedGoalsMode = 'alwaysAsk' | 'disabled';

export type WorkflowAncestorTrustProvider = (
  ancestorDirs: readonly string[],
  canonicalTargetDir: string,
) => Promise<readonly boolean[]>;

export interface ConfigParameters {
  userSettingsPath?: string;
  agentExecutionBackend?: 'container';
  executionEnvironmentFactory?: ExecutionEnvironmentFactory;
  executionEnvironment?: ExecutionEnvironment;
  sessionId?: string;
  sessionData?: ResumedSessionData;
  workflowMode?: boolean;
  sessionRestoreProjection?: SessionRestoreProjection;
  sessionRestoreProjectionSource?: () => Promise<
    SessionRestoreProjection | undefined
  >;
  /**
   * Engine a paired host selected for this session. Initialization records it
   * as the owner of a new transcript, or requires the restored transcript to
   * prove it, before hooks, MCP or tools start.
   */
  sessionExecutionEngine?: SessionExecutionEngine;
  /**
   * Builds the environment of a Managed session's Runtime-backed tools: each
   * call is prepared and permission-checked in this process and executed in
   * the session's Runtime worker. Ignored for any other engine. Without it a
   * Managed session has no tools.
   */
  managedRuntimeEnvironment?: (config: Config) => ExecutionEnvironment;
  /**
   * Called by a Managed session's Runtime machinery when a worker's stop
   * could not be proven (`quarantined: true`) and when the reaper proves it
   * (`false`, with the same reason). The host quarantines the engine on the
   * first and lifts it on the second. Ignored for any other engine.
   */
  onManagedEngineQuarantine?: (quarantined: boolean, reason: Error) => void;
  embeddingModel?: string;
  sandbox?: SandboxConfig;
  targetDir: string;
  /**
   * Internal host-only bootstrap mode for a managed workspace whose exact
   * directory is bound after session registration. It is not a user setting.
   */
  provisionalWorkspace?: boolean;
  debugMode: boolean;
  includePartialMessages?: boolean;
  question?: string;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  outputStyle?: OutputStyleDefinition;
  coreTools?: string[];
  allowedTools?: string[];
  excludeTools?: string[];
  /**
   * Pre-merged list of slash command names that should be hidden from the
   * CLI surface. Matched case-insensitively on the final (post-rename)
   * command name. Sourced from settings (`slashCommands.disabled`, UNION
   * merged across scopes), the `--disabled-slash-commands` CLI flag, and
   * the `QWEN_DISABLED_SLASH_COMMANDS` environment variable.
   */
  disabledSlashCommands?: string[];
  /**
   * Live-read provider for the set of skill names that should be hidden
   * from `<available_skills>` and the `/<skill-name>` slash-command
   * surface. Unlike `disabledSlashCommands` (which is a frozen snapshot),
   * this is a function so the CLI layer can close over `LoadedSettings`
   * and have post-`setValue` toggles take effect without restart.
   *
   * Must be attached at construction time — `Config.initialize()` calls
   * `toolRegistry.warmAll()` which instantiates `SkillTool`, and that
   * tool's constructor immediately calls `refreshSkills()`. A late-attach
   * provider would let persisted disabled skills leak into the first
   * `<available_skills>` build.
   *
   * Names returned must be lower-cased; consumers compare case-insensitively.
   */
  disabledSkillNamesProvider?: () => ReadonlySet<string>;
  enabledSkillNamesProvider?: () => ReadonlySet<string>;
  /**
   * Raw normalized skills lists, as written, for the startup migration
   * warnings: unlike the resolved disablement set, the raw lists let the
   * warnings tell load-bearing entries (a bare opt-in pair) from stale ones.
   */
  skillSettingsListsProvider?: () => SkillSettingsLists;
  terminalImageRenderSupportProvider?: () => Promise<TerminalImageRenderSupport>;
  /**
   * Skill discovery levels that should not be loaded. Sourced from
   * `settings.skills.disabledLevels`.
   */
  disabledSkillLevels?: readonly SkillLevel[];
  /**
   * Additional directories to scan for skills (SKILL.md files).
   * Sourced from `settings.skills.directories`. Paths are raw
   * (unexpanded); `SkillManager.getSkillsBaseDirs` handles `~` expansion.
   */
  customSkillDirs?: readonly string[];
  /**
   * Tool names hidden from the registry at construction time. Tools listed
   * here are not registered at all and never appear in `/tools`,
   * `getAllTools()`, or function-call discovery. A `permissions.deny` rule
   * without a specifier has the same effect on built-in tools; a rule with
   * a specifier keeps the tool registered and rejects matching calls.
   * Sourced from `settings.tools.disabled` and the daemon mutation route
   * `POST /workspace/tools/:name/enable {enabled:false}`. Active sessions retain already-registered tools — the disabled
   * set is consulted at register time, so toggling takes effect on the
   * next ACP child spawn or `ToolRegistry.refresh()`.
   */
  disabledTools?: string[];
  /**
   * Deferred tool names that bypass the `shouldDefer` behaviour and
   * are made visible in function declarations from session start,
   * without requiring the model to call `tool_search`.
   * Sourced from `settings.tools.visible`. Non-existent names are
   * silently ignored (they don't cause config errors).
   */
  visibleTools?: string[];
  /**
   * Eager-by-default built-in tool names whose schemas remain eligible for
   * the initial model request. Unlisted non-exempt tools are demoted to
   * deferred but stay registered and loadable via `tool_search`. Tools
   * already deferred by default stay deferred even when listed; use
   * `visibleTools` to surface one at startup (#9827).
   *
   * `undefined` means no restriction; an explicitly empty array is an
   * active allowlist naming nothing, which defers every non-exempt tool.
   *
   * Deliberately separate from `permissions.allow`, which is pure
   * auto-approval and never affects registration (#10075).
   */
  eagerTools?: string[];
  toolMode?: ToolExecutionMode;
  /** @deprecated Use toolMode. */
  codeModeOnly?: boolean;
  /** Use Responses Custom Tool text input for exec in Code Mode Only. */
  freeform?: boolean;
  /**
   * Percentage of the model's context window used as the session-start
   * budget for preloading deferred tools. When the combined estimated
   * schema size of every eligible deferred tool — bundled built-ins and MCP
   * alike — fits within the budget, they are revealed upfront for direct calls instead of being invoked through
   * the `tool_search` + `tool_call` bridge. Tools demoted by `tools.eager` are
   * excluded from this preload. `0` disables preloading.
   */
  toolSearchThreshold?: number;
  /** Merged permission rules from all sources (settings + CLI args). */
  permissions?: {
    allow?: string[];
    ask?: string[];
    deny?: string[];
    /** Settings consumed by the AUTO approval mode classifier. */
    autoMode?: AutoModeSettings;
  };
  /**
   * Optional host policy evaluated with final tool arguments immediately
   * before execution. A configured guard fails closed.
   */
  toolInvocationGuard?: ToolInvocationGuard;
  workflowAncestorTrustProvider?: WorkflowAncestorTrustProvider;
  /** Internal trusted-host integration; never loaded from workspace settings. */
  shellExecutionSandbox?: Readonly<ShellExecutionSandboxPolicy>;
  toolDiscoveryCommand?: string;
  toolCallCommand?: string;
  mcpServerCommand?: string;
  mcpServers?: Record<string, MCPServerConfig>;
  /**
   * Session-injected (ACP/IDE) + `--mcp-config` servers that sit above the
   * settings layer and `.mcp.json` and are never gated (#4615). Retained so the
   * hot-reload subscriber (sub-task 3) can re-assemble the effective map the
   * same way boot did. See `assembleMcpServers`.
   */
  topTierMcpServers?: Record<string, MCPServerConfig>;
  bundledGeneratedUi?:
    | BundledGeneratedUiConfig
    | ((workspaceTrusted: boolean) => BundledGeneratedUiConfig);
  lsp?: {
    enabled?: boolean;
  };
  lspClient?: LspClient;
  userMemory?: string;
  memoryFileCount?: number;
  /** @deprecated Use `memoryFileCount`; retained until a future major release. */
  geminiMdFileCount?: number;
  approvalMode?: ApprovalMode;
  contextFileName?: string | string[];
  accessibility?: AccessibilitySettings;
  showResponseTokensPerSecond?: boolean;
  telemetry?: TelemetrySettings;
  /**
   * Delay SDK startup for interactive render paths. Telemetry settings still
   * remain readable from Config; only the global SDK side effect is deferred.
   */
  deferTelemetryInitialization?: boolean;
  outboundCorrelation?: OutboundCorrelationSettings;
  gitCoAuthor?: GitCoAuthorParam;
  usageStatisticsEnabled?: boolean;
  /** Whether to refresh the models.dev catalog during initialization. */
  modelCatalogRefreshEnabled?: boolean;
  /**
   * If true, disables the per-session FileReadCache short-circuit
   * (file_unchanged placeholder). Useful for sessions that may undergo
   * context compaction or transcript transformation, where the model
   * cannot reliably retrieve a previously-emitted full file content
   * from prior tool results. Defaults to false (cache active).
   */
  fileReadCacheDisabled?: boolean;
  fileFiltering?: {
    respectGitIgnore?: boolean;
    respectQwenIgnore?: boolean;
    customIgnoreFiles?: string[];
    enableRecursiveFileSearch?: boolean;
    enableFuzzySearch?: boolean;
  };
  fileCheckpointingEnabled?: boolean;
  /** Directory where approved plan files are stored. Must resolve inside targetDir. */
  plansDirectory?: string;
  proxy?: string;
  /**
   * Whether construction installs the process-global undici proxy
   * dispatcher (and the runtime-fetch proxy slot) when `proxy` resolves.
   * Defaults to `true`. Throwaway Configs that exist only to route
   * telemetry events must pass `false`: they still expose the proxy via
   * `getProxy()` for the RUM logger's own agent, but must not rewrite the
   * host process's global network state — in `qwen serve` one long-lived
   * process hosts many workspaces, and nothing ever restores the
   * dispatcher (#12770).
   */
  installProxyDispatcher?: boolean;
  cwd: string;
  fileDiscoveryService?: FileDiscoveryService;
  includeDirectories?: string[];
  bugCommand?: BugCommandSettings;
  model?: string;
  outputLanguageFilePath?: string;
  maxSessionTurns?: number;
  /**
   * Autonomous spend window armed on each new Goal, in `tokensUsed` tokens
   * (`totalTokenCount` summed per Goal-turn model call). `0` runs Goals with
   * no budget, and `-1` is accepted as an alias for `0`, matching the sibling
   * settings where `-1` means unlimited; absent or invalid falls back to
   * `GOAL_DEFAULT_TOKEN_BUDGET`. See `normalizeGoalTokenBudget`.
   */
  goalTokenBudget?: number;
  /**
   * Goal-turn window armed on each new Goal, in finished Goal turns including
   * user-driven turns. Absent runs Goals with no turn ceiling, and `-1` says
   * so explicitly. See `normalizeGoalMaxTurns`.
   */
  goalMaxTurns?: number;
  /**
   * Active-time window armed on each new Goal, in minutes of wall time while
   * the Goal stays `active` in this process, including waits and idle time.
   * Absent runs Goals with no time ceiling, and `-1` says so explicitly. See
   * `normalizeGoalMaxActiveMinutes`.
   */
  goalMaxActiveMinutes?: number;
  /**
   * Maximum number of nested sub-agent levels (1-based). `1` reproduces the
   * pre-nesting behavior — level-1 sub-agents exist but cannot themselves
   * spawn sub-agents. The default `5` lets a sub-agent spawn sub-agents up to
   * five levels deep. Values `< 1` are clamped to `1`. This governs *nesting*
   * only; it never disables sub-agents. Teammates, forks, and
   * workflow-spawned agents are excluded from nesting in v1.
   */
  maxSubagentDepth?: number;
  /**
   * Wall-clock budget for an unattended run, in seconds. `-1` (default)
   * means no limit. Enforced by the CLI's non-interactive run loop
   * see `RunBudgetEnforcer` in `packages/cli/src/utils/runBudget.ts`.
   * Issue: QwenLM/qwen-code#4103.
   */
  maxWallTimeSeconds?: number;
  /**
   * Cumulative tool-call budget across the entire run. `-1` means no
   * limit. Counts every `executeToolCall` invocation (incl. failed
   * tools, since the model is still consuming tokens reading the error).
   */
  maxToolCalls?: number;
  clearContextOnIdle?: ClearContextOnIdleSettings;
  sessionTokenLimit?: number;
  experimentalZedIntegration?: boolean;
  /**
   * When true, daemon `session/load` and `session/resume` re-hang a trailing
   * unanswered `ask_user_question` instead of synthesizing a failed tool
   * result. Default false. CLI: `--restore-ask-user-question`.
   */
  restoreAskUserQuestion?: boolean;
  sessionWriterLeaseEnabled?: boolean;
  cronEnabled?: boolean;
  /**
   * Days a recurring cron job lives before auto-expiring. `0` disables
   * expiry. Unset or invalid falls back to the 7-day default.
   */
  cronRecurringMaxAgeDays?: number;
  /**
   * Opt-in flag for the built-in `list_directory` tool, which is disabled
   * by default (glob covers directory listing in most cases). Explicitly
   * listing the tool in the `coreTools` allowlist also re-enables it.
   */
  lsToolEnabled?: boolean;
  /** Opt-in flag for the built-in `todo_write` tool. */
  todoWriteEnabled?: boolean;
  agentTeamEnabled?: boolean;
  /** Experimental: run migrated surfaces on the shared agent loop. */
  unifiedAgentLoopEnabled?: boolean;
  /** Experimental: run the shared agent loop on the event bus. */
  eventBusAgentLoopEnabled?: boolean;
  /** Experimental: track model health across requests for the fallback chain. */
  modelAvailabilityTracking?: boolean;
  /**
   * Opt-in for persistent workspace Agents answering @-mentions in chat
   * sessions. Separate from `agentTeamEnabled`: neither implies the other.
   */
  agentCollaborationEnabled?: boolean;
  workflowsEnabled?: boolean;
  workflowKeywordTriggerEnabled?: boolean;
  /** Enable the opt-in ACP/Web Shell Session Workflow gate. */
  sessionWorkflowEnabled?: boolean;
  /** Consent gate for the propose_goal tool; see ProposeGoalTool. */
  modelProposedGoals?: ModelProposedGoalsMode;
  artifactEnabled?: boolean;
  /**
   * False for hosts that expose no `record_artifact` tool and forward no
   * artifact metadata, such as tool workers. Unlike `artifactEnabled`, the
   * artifact env flags cannot turn recording back on.
   */
  artifactRecordingSupported?: boolean;
  artifactAutoOpen?: boolean;
  artifactPublisher?: 'local' | 'host' | 'oss';
  artifactHost?: ArtifactHostConfig;
  artifactOss?: ArtifactOssConfig;
  /** Omni multimodal experiment: enable the upload-based media delivery
   * pipeline (omni-experiment branch). */
  omniEnabled?: boolean;
  /** Per-file byte ceiling for omni media uploads (default 1 GiB). */
  omniMaxUploadFileBytes?: number;
  /** Estimated-token ceiling for omni media (0/unset = guard disabled). */
  omniMaxEstimatedTokens?: number;
  omniMaxDurationSeconds?: number;
  /** Byte ceiling for omni URL downloads (unset = follow upload cap). */
  omniUrlDownloadMaxFileBytes?: number;
  /** Upload URL TTL in hours (0 disables the cache; default 47). */
  omniUploadUrlTtlHours?: number;
  /** Dedicated DashScope upload endpoint, independent of inference. */
  omniUploadBaseUrl?: string;
  /** Environment variable containing the dedicated upload API key. */
  omniUploadApiKeyEnv?: string;
  /** Model sent to the DashScope upload-policy endpoint. */
  omniUploadModel?: string;
  /** Raw `omni.processing.policyTools` map (per-tool settings/runtime/
   * modelAccess). Normalized lazily by the omni policy modules. */
  omniPolicyTools?: OmniPolicyToolsSettings;
  /** Raw `omni.processing.fixedPolicies` map (id → policy | null
   * tombstone). Normalized at startup against system defaults. */
  omniFixedPolicies?: Record<string, unknown>;
  /** Raw `omni.processing.transportGuard.policies` map. */
  omniTransportGuardPolicies?: Record<string, unknown>;
  /** Raw `omni.processing.limits` per-root derivation budgets. */
  omniProcessingLimits?: Record<string, unknown>;
  /** `omni.storage.quarantine.retentionDays` (default 7). */
  omniQuarantineRetentionDays?: number;
  /** `omni.storage.quarantine.maxBytes` (default 5 GiB). */
  omniQuarantineMaxBytes?: number;
  /** `omni.storage.retentionDays` — days an unreferenced object survives
   * before GC may sweep it (default 14). */
  omniStorageRetentionDays?: number;
  /** `omni.storage.maxTotalBytes` — soft byte budget for the object
   * store (default 20 GiB). */
  omniStorageMaxTotalBytes?: number;
  /** Raw `omni.memory` settings (collection/recall). Normalized at
   * startup; invalid configuration aborts startup. */
  omniMemory?: Record<string, unknown>;
  /** Image generation model selected through `/model --image`. */
  imageModel?: string;
  /**
   * P5 T7: suppress the one-time `Workflow` tool usage-warning banner.
   * When `true`, the registry-side warning latch is bypassed and the
   * banner is not prepended to the run's display payload. Defaults to
   * `false`. The banner itself is per-session (registry-scoped), so
   * even when unset it fires at most once per process.
   */
  skipWorkflowUsageWarning?: boolean;
  /**
   * Advisory size guideline for dynamic workflows
   * (`tools.workflowSizeGuideline`). Unset or unrecognised means the default.
   */
  workflowSizeGuideline?: string;
  /**
   * Restrict the model's Workflow calls to named workflows
   * (`tools.workflowNameOnly`). `QWEN_CODE_WORKFLOW_NAME_ONLY=1` turns it on
   * too.
   */
  workflowNameOnly?: boolean;
  emitToolUseSummaries?: boolean;
  listExtensions?: boolean;
  overrideExtensions?: string[];
  /** Locale code for resolving localizable extension fields (e.g., 'en', 'zh'). */
  locale?: string;
  allowedMcpServers?: string[];
  /**
   * The startup `--allowed-mcp-server-names` CLI flag value, if passed (the
   * flag only — NOT the settings-derived allow-list). When present it is an
   * immutable upper bound on MCP admission: a hot-reload may narrow within it
   * but never widen beyond it. Undefined when the flag was not passed (then
   * settings fully drive admission). See issue #3696 sub-task 3.
   */
  cliAllowedMcpServerNames?: string[];
  excludedMcpServers?: string[];
  /**
   * Idle timeout in milliseconds for MCP tool calls. If the MCP server does
   * not produce any response or progress update within this time, the call
   * is aborted. Default: 300000 (5 minutes). Can be overridden via
   * QWEN_CODE_MCP_TOOL_IDLE_TIMEOUT_MS environment variable.
   */
  mcpToolIdleTimeoutMs?: number;
  /**
   * Names of project-scoped (`.mcp.json`) servers that are NOT yet approved
   * (pending or rejected). These are loaded so they can be listed, but the
   * discovery layer must not connect them. See issue #4615.
   */
  pendingMcpServers?: string[];
  /**
   * Settings-file project hooks have no approval bound to their current
   * configuration (pending or rejected); `getProjectHooks()` withholds them
   * until `setProjectHooksPendingApproval(false)`. `undefined` means the
   * session does not gate them (bare, safe, all hooks off).
   */
  projectHooksPendingApproval?: boolean;
  /** The withheld block was rejected, not just left undecided. */
  projectHooksRejected?: boolean;
  /**
   * The current project hooks block carries a stored approval. Unlike
   * `projectHooksPendingApproval === false`, this never doubles as "nothing
   * to approve": callers set it only for a genuine `approved` decision, so
   * execution authority survives the YOLO exemption (where the pending flag
   * is undefined) without mistaking an empty workspace for an approval.
   */
  projectHooksApproved?: boolean;
  /**
   * The raw workspace hooks block for display only, supplied when the
   * settings layer withheld the workspace scope (feature on, folder
   * untrusted). Never reaches the registry: `getProjectHooks()` reads
   * `projectHooks`, this feeds only `getTrustWithheldProjectHooks()`.
   */
  projectHooksDisplayOnly?: Record<string, unknown>;
  /**
   * The exact hooks block this session's approval gate covers, with the
   * workspace env that can change what those hooks do. Lets an embedder
   * hash the reviewed subject itself (the approval store lives outside
   * core) instead of trusting a block re-read later.
   */
  projectHooksApprovalSubject?: {
    hooks: Record<string, unknown>;
    env: { files: Record<string, unknown>; settings: unknown };
  };
  /** Started with `--yolo`: the gate is off only while the mode stays YOLO. */
  projectHooksYoloExempt?: boolean;
  noBrowser?: boolean;
  folderTrustFeature?: boolean;
  folderTrust?: boolean;
  ideMode?: boolean;
  authType?: AuthType;
  generationConfig?: Partial<ContentGeneratorConfig>;
  /** Exact initial model registry baseUrl; null selects an implicit route. */
  initialModelRegistryBaseUrl?: string | null;
  /**
   * Optional source map for generationConfig fields (e.g. CLI/env/settings attribution).
   * This is used to produce per-field source badges in the UI.
   */
  generationConfigSources?: ContentGeneratorConfigSources;
  cliVersion?: string;
  loadMemoryFromIncludeDirectories?: boolean;
  importFormat?: 'tree' | 'flat';
  chatRecording?: boolean;
  chatCompression?: ChatCompressionSettings;
  autoCompactThreshold?: number;
  interactive?: boolean;
  trustedFolder?: boolean;
  /**
   * The trust file's decision for `dir` when a rule set strictly inside the
   * IDE workspace root `ideRoot` decides it; such a rule wins over the IDE.
   */
  trustFileDecisionBelowIdeRoot?: (
    dir: string,
    ideRoot: string,
  ) => boolean | undefined;
  defaultFileEncoding?: FileEncodingType;
  useRipgrep?: boolean;
  useBuiltinRipgrep?: boolean;
  shouldUseNodePtyShell?: boolean;
  /** Prevent the system from sleeping while model or tool work is in flight. */
  preventSystemSleep?: boolean;
  skipNextSpeakerCheck?: boolean;
  shellExecutionConfig?: ShellExecutionConfig;
  /** Per-turn tool-call cap; unset or <= 0 means no cap. */
  maxToolCallsPerTurn?: number;
  truncateToolOutputThreshold?: number;
  truncateToolOutputLines?: number;
  toolOutputBatchBudget?: number;
  /**
   * Default timeout, in ms, for foreground shell commands. A per-call
   * timeout on the shell tool takes precedence; when both are unset the
   * shell tool falls back to its built-in default. See
   * getShellDefaultTimeoutMs.
   */
  shellDefaultTimeoutMs?: number;
  /**
   * Interval, in ms, between liveness heartbeats emitted while a foreground
   * shell command produces no output. 0 disables heartbeats; unset falls
   * back to the shell tool's built-in default. See
   * getShellHeartbeatIntervalMs.
   */
  shellHeartbeatIntervalMs?: number;
  eventEmitter?: EventEmitter;
  output?: OutputSettings;
  inputFormat?: InputFormat;
  outputFormat?: OutputFormat;
  skipStartupContext?: boolean;
  bareMode?: boolean;
  sdkMode?: boolean;
  sessionSubagents?: SubagentConfig[];
  channel?: string;
  /**
   * File descriptor number for structured JSON event output (dual output mode).
   * When set, Qwen Code outputs structured JSON events to this fd while
   * continuing to render the TUI on stdout. The caller must provide this fd
   * via spawn stdio configuration.
   * Mutually exclusive with jsonFile.
   */
  jsonFd?: number;
  /**
   * File path for structured JSON event output (dual output mode).
   * Can be a regular file, FIFO (named pipe), or /dev/fd/N.
   * Mutually exclusive with jsonFd.
   */
  jsonFile?: string;
  /**
   * JSON Schema that the model's final output must conform to. When set, a
   * synthetic `structured_output` tool is registered and the non-interactive
   * CLI ends the session the first time the model calls it with valid args.
   * Only meaningful in headless mode (`qwen -p`).
   */
  jsonSchema?: Record<string, unknown>;
  /**
   * File path for receiving remote input commands (bidirectional sync mode).
   * An external process writes JSONL commands to this file, and the TUI
   * watches it to process messages as if the user typed them.
   */
  inputFile?: string;
  /** Model providers configuration grouped by provider id */
  modelProvidersConfig?: ModelProvidersConfig;
  modelPreferences?: ModelPreferences;
  modelPreferenceDefaultEffort?: string;
  workspaceModelPreferences?: boolean;
  /** Maps custom provider ids to their SDK protocol (AuthType) */
  providerProtocolConfig?: ProviderProtocolConfig;
  /**
   * Managed endpoint allowlist (`model.allowedBaseUrls`). Only models whose
   * resolved baseUrl matches an entry register; `undefined` disables the
   * filter.
   */
  allowedModelBaseUrls?: readonly string[];
  /**
   * Whether the built-in Qwen OAuth (personal Qwen login) models are
   * disabled by `model.qwenOAuthBuiltinsDisabled` in System, User, or
   * SystemDefaults settings (issue #12805). `undefined`/`false` = enabled.
   */
  qwenOAuthBuiltinsDisabled?: boolean;
  /**
   * True when the allowlist above was set ONLY in workspace scope (no
   * operator scope). The list still narrows configured provider endpoints,
   * but the registry must exempt the Qwen OAuth built-ins from the filter —
   * their dynamic endpoint cannot be listed, and disabling personal login
   * is an operator decision (issue #12805).
   */
  allowedBaseUrlsWorkspaceOnly?: boolean;
  /**
   * Environment snapshot the model registry judges against for the
   * AUTH_ENV_MAPPINGS baseUrl layer of baseUrl-less models (issue #12805).
   * Passed in by the host (the CLI passes process.env); core never reads
   * process.env for policy decisions.
   */
  env?: Record<string, string | undefined>;
  /** Agent and multi-agent collaboration settings */
  agents?: AgentsCollabSettings;
  /** General-purpose worktree settings (Phase D-2). */
  worktree?: WorktreeSettings;
  /** Enable managed auto-memory background extraction and dream. Defaults to true. */
  enableManagedAutoMemory?: boolean;
  /** Enable managed auto-dream consolidation separately from extraction. Defaults to true. */
  enableManagedAutoDream?: boolean;
  /**
   * Enable the git-shared team memory tier. Defaults to false (opt-in).
   * Overridable at runtime by `QWEN_CODE_MEMORY_TEAM` ('0'/'1') via
   * {@link Config.getTeamMemoryEnabled}.
   */
  enableTeamMemory?: boolean;
  enableTeamMemorySync?: boolean;
  /**
   * Enable the structured on-demand memory recall protocol. Defaults to false
   * (opt-in): while it is off the corpus stays on the legacy flat-MEMORY.md
   * protocol and the metadata migration that would make it structured-ready is
   * never scheduled. Overridable at runtime by
   * `QWEN_CODE_MEMORY_STRUCTURED_RECALL` ('0'/'1') via
   * {@link Config.getStructuredMemoryRecallEnabled}.
   */
  enableStructuredMemoryRecall?: boolean;
  /** Enable automatic project skill review after tool-heavy sessions. Defaults to false. */
  enableAutoSkill?: boolean;
  /** Require user confirmation before persisting an auto-activated skill. Defaults to true. */
  autoSkillConfirm?: boolean;
  /**
   * Max runtime in minutes for background memory agents (extraction, dream,
   * remember, skill review). Unset → per-agent defaults; 0 → no time limit.
   */
  memoryAgentTimeoutMinutes?: number;
  /**
   * Max turns for background memory agents (extraction, dream, remember, and
   * skill review). Unset means each agent uses its built-in default; 0
   * disables the turn limit.
   */
  memoryAgentMaxTurns?: number;
  /**
   * Lightweight model for background tasks (memory extraction, dream, /btw side questions).
   * When set and valid for the current auth type, forked agents use this model instead of
   * the main session model, reducing latency and cost.
   * Corresponds to the `fastModel` setting (configurable via `/model --fast`).
   */
  fastModel?: string;
  /**
   * Explicit model selector for the native Advisor tool. Empty, whitespace,
   * and "off" disable Advisor and do not fall back to the primary model.
   */
  advisorModel?: string;
  advisorMaxUses?: number;
  /**
   * Built-in WebSearch settings. `enabled: false` disables the tool; when the
   * setting is omitted, the tool may derive a backend from the active provider
   * at startup. An explicit model or env-declared backend takes precedence.
   */
  webSearch?: WebSearchSettings;
  /**
   * Safe mode: disables all user customizations (context files, hooks,
   * extensions, skills, MCP servers, rules) for troubleshooting.
   * Activated via `--safe-mode` CLI flag or `QWEN_CODE_SAFE_MODE=true` env var.
   */
  safeMode?: boolean;
  /**
   * Explicit vision model for the vision bridge. When a text-only primary model
   * receives an image, the bridge transcribes it through this model instead of
   * auto-picking a same-provider one. Corresponds to the `visionModel` setting
   * (configurable via `/model --vision`).
   */
  visionModel?: string;
  /**
   * Dedicated model for chat compression (auto-compaction). Falls back to
   * the main model. Corresponds to the `compactionModel` setting
   * (configurable via `/model --compaction`).
   */
  compactionModel?: string;
  /**
   * Per-attempt timeout in milliseconds for the vision bridge transcription
   * call. Unset → built-in 30s. Corresponds to the `visionBridgeTimeoutMs`
   * setting; useful for slow or proxied vision endpoints.
   */
  visionBridgeTimeoutMs?: number;
  /**
   * Ordered list of fallback model IDs to try when the primary model hits
   * capacity errors (429/503/529). At most 3 entries; duplicate fallback
   * entries are filtered during normalization, and primary/current model
   * matches are skipped at runtime.
   * Configurable via the `modelFallbacks` setting or `--fallback-model` CLI flag.
   */
  modelFallbacks?: string[];
  /**
   * Disable all hooks (default: false, hooks enabled).
   * Migration note: This replaces the deprecated hooksConfig.enabled setting.
   * Users with old settings.json containing hooksConfig.enabled should migrate
   * to use disableAllHooks instead (note: inverted logic - enabled:true → disableAllHooks:false).
   */
  disableAllHooks?: boolean;
  /**
   * Maximum consecutive blocking Stop/SubagentStop hook decisions before the
   * runtime overrides the hook loop and allows the turn to end.
   */
  stopHookBlockingCap?: number;
  /**
   * System-level hooks configuration (from the System and SystemDefaults
   * settings files). Administrator configuration, so these hooks are loaded
   * regardless of folder trust status.
   */
  systemHooks?: Record<string, unknown>;
  /**
   * User-level hooks configuration (from user settings).
   * These hooks are always loaded regardless of folder trust status.
   */
  userHooks?: Record<string, unknown>;
  /**
   * Project-level hooks configuration (from workspace settings).
   * These hooks are only loaded in trusted folders.
   * When undefined or the folder is untrusted, project hooks are skipped.
   */
  projectHooks?: Record<string, unknown>;

  /**
   * Legacy merged hooks, read only when none of `systemHooks`, `userHooks`
   * and `projectHooks` is supplied (a Config built straight from merged
   * settings). It carries no scope, so it never counts as system hooks.
   */
  hooks?: Record<string, unknown>;
  /** Glob patterns to exclude from .qwen/rules/ loading. */
  contextRuleExcludes?: string[];
  /** Warnings generated during configuration resolution */
  warnings?: string[];
  /** Allowed HTTP hook URLs whitelist (from security.allowedHttpHookUrls) */
  allowedHttpHookUrls?: string[];
  /**
   * When true, HTTP hooks may target private/link-local IP ranges
   * (from security.allowPrivateNetworkHooks; trusted scopes only).
   */
  allowPrivateNetworkHooks?: boolean;
  /**
   * Callback for persisting a permission rule to settings.
   * Injected by the CLI layer to write allow/ask/deny rules for an approved
   * tool call.
   *
   * @param scope - 'project' for workspace settings, 'user' for user settings.
   * @param ruleType - 'allow' | 'ask' | 'deny'.
   * @param rule - The raw rule string, e.g. "Bash(git *)" or "Edit".
   * @param workspaceDir - The project root of the Config that owns the call.
   */
  onPersistPermissionRule?: (
    scope: 'project' | 'user',
    ruleType: 'allow' | 'ask' | 'deny',
    rule: string,
    workspaceDir: string,
  ) => Promise<void>;
  /** Lifecycle handle for an external settings file watcher. Stopped during shutdown. */
  settingsWatcher?: { stopWatching(): void };
}

export type ShellExecutionSandboxPolicy = ExecutionSandboxPolicy;

export type TerminalImageRenderSupport =
  | { available: true }
  | { available: false; reason: string };

export interface ImageGenerationConfig {
  model: string;
  baseUrl: string;
  apiKeyEnv?: string;
  authType?: AuthType.QWEN_SUBSCRIPTION;
}

function normalizeConfigOutputFormat(
  format: OutputFormat | undefined,
): OutputFormat | undefined {
  if (!format) {
    return undefined;
  }
  switch (format) {
    case 'stream-json':
      return OutputFormat.STREAM_JSON;
    case 'json':
    case OutputFormat.JSON:
      return OutputFormat.JSON;
    case 'text':
    case OutputFormat.TEXT:
    default:
      return OutputFormat.TEXT;
  }
}

function loadMemoryPressureConfig(): MemoryPressureConfig {
  const config: MemoryPressureConfig = { ...DEFAULT_PRESSURE_CONFIG };

  try {
    config.softPressureRatio = readMemoryPressureRatioEnv(
      'QWEN_MEMORY_PRESSURE_SOFT',
      config.softPressureRatio,
    );
    config.hardPressureRatio = readMemoryPressureRatioEnv(
      'QWEN_MEMORY_PRESSURE_HARD',
      config.hardPressureRatio,
    );
    config.criticalRatio = readMemoryPressureRatioEnv(
      'QWEN_MEMORY_PRESSURE_CRITICAL',
      config.criticalRatio,
    );

    const enableGC = process.env['QWEN_MEMORY_ENABLE_GC'];
    if (
      enableGC &&
      ['0', 'false', 'off', 'no'].includes(enableGC.trim().toLowerCase())
    ) {
      config.enableExplicitGC = false;
    }

    validateMemoryPressureConfig(config);
  } catch (err) {
    const fallbackMsg =
      '[QWEN] WARNING: Invalid memory pressure config; using defaults. ' +
      `Error: ${getErrorMessage(err)}`;
    process.stderr.write(`${fallbackMsg}\n`);
    memoryPressureConfigLogger.warn(fallbackMsg);
    return { ...DEFAULT_PRESSURE_CONFIG };
  }

  return config;
}

/** Default sub-agent nesting cap (1-based levels). */
export const DEFAULT_MAX_SUBAGENT_DEPTH = 5;
/** Ceiling for the nesting cap — catches typos the way maxToolCalls' does. */
export const MAX_SUBAGENT_DEPTH_LIMIT = 100;

/**
 * Normalizes a maxSubagentDepth value: absent or non-finite values fall back
 * to the default (NaN would silently block all nesting, Infinity — e.g.
 * JSON `1e309` — would unbound the recursion cap), and finite values floor
 * and clamp to the 1–{@link MAX_SUBAGENT_DEPTH_LIMIT} range. Values below 1
 * clamp up so the knob never disables sub-agents outright — it only bounds
 * nesting.
 *
 * Shared by the Config constructor and the resume path that restores
 * persisted launch flags, so a malformed or tampered agent sidecar cannot
 * bypass the nesting cap.
 */
export function normalizeMaxSubagentDepth(
  value: number | null | undefined,
): number {
  return value == null || !Number.isFinite(value)
    ? DEFAULT_MAX_SUBAGENT_DEPTH
    : Math.min(MAX_SUBAGENT_DEPTH_LIMIT, Math.max(1, Math.floor(value)));
}

/**
 * Validates the session-turn limit at config and persisted-agent boundaries.
 */
export function validateMaxSessionTurns(value: number | undefined): number {
  const resolved = value ?? -1;
  if (!Number.isInteger(resolved)) {
    throw new FatalConfigError(
      `Invalid maxSessionTurns: must be an integer, got ${String(resolved)}`,
    );
  }
  return resolved;
}

/**
 * Resolves the operator's Goal token budget setting to the grant the Goal
 * runtime arms on each new Goal.
 *
 * A positive integer is the grant. `0` opts out -- the runtime treats a
 * non-finite grant as "arm nothing", and a Goal with no `tokenBudget` field
 * runs unbounded, so the opt-out never has to persist `Infinity`. `-1` is an
 * alias for `0`, matching the sibling budget settings where `-1` means
 * unlimited. Anything else (absent, other negative, fractional, NaN,
 * non-number) is the default; the caller decides whether that deserves a
 * warning via `isValidGoalTokenBudget`.
 */
export function normalizeGoalTokenBudget(value: unknown): number {
  if (value === 0 || value === -1) return Number.POSITIVE_INFINITY;
  return isValidGoalTokenBudget(value) ? value : GOAL_DEFAULT_TOKEN_BUDGET;
}

/**
 * Largest accepted `model.goalTokenBudget`: 10x the built-in default.
 *
 * The bound is a typo guard, not a policy on long runs. The population for
 * this setting is exactly "people typing zeros into a safety bound", and a
 * silent extra zero disarms the runaway-spend guard the setting exists for;
 * an operator who genuinely wants more autonomy than 300M tokens per window
 * has the explicit opt-out (`0`/`-1`) instead. Values above the cap fall
 * back to the default and land in the debug log like every other invalid
 * value.
 */
export const GOAL_TOKEN_BUDGET_CAP = 10 * GOAL_DEFAULT_TOKEN_BUDGET;

/**
 * True for the values `normalizeGoalTokenBudget` honours (`-1` as the
 * opt-out alias for `0`, positives up to `GOAL_TOKEN_BUDGET_CAP`); false for
 * the values that fall back to the default.
 */
export function isValidGoalTokenBudget(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    (value === -1 || (value >= 0 && value <= GOAL_TOKEN_BUDGET_CAP))
  );
}

/**
 * Largest accepted `model.goalMaxTurns`.
 *
 * A typo guard on the same reasoning as `GOAL_TOKEN_BUDGET_CAP`, sized well
 * above any cadence a user would ask for by hand: a Goal that genuinely
 * wants more turns than this wants no turn ceiling, which is the default.
 */
export const GOAL_MAX_TURNS_CAP = 10_000;

/**
 * Largest accepted `model.goalMaxActiveMinutes`: one week of active time.
 *
 * Active time accrues while the Goal stays active in a running process, so a
 * week of it is already far past any single authorization a user would grant
 * deliberately.
 */
export const GOAL_MAX_ACTIVE_MINUTES_CAP = 7 * 24 * 60;

/**
 * True for the values `normalizeGoalMaxTurns` honours: `0` and its alias `-1`
 * for no ceiling, or a positive integer up to `GOAL_MAX_TURNS_CAP`.
 */
export function isValidGoalMaxTurns(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    (value === -1 || (value >= 0 && value <= GOAL_MAX_TURNS_CAP))
  );
}

/**
 * Resolves the operator's Goal turn budget to the grant the runtime arms.
 *
 * Unlike the token budget, the default is no ceiling: a turn budget is a
 * cadence a user asks for, not a runaway-spend guard every Goal needs, so an
 * absent or invalid setting arms nothing rather than falling back to a
 * number nobody chose. Direct Config embedders may use `0` or `-1` as an
 * opt-out; the CLI rejects `0` as a likely typo before this layer. The runtime
 * spells "arm nothing" as a non-finite grant.
 */
export function normalizeGoalMaxTurns(value: unknown): number {
  if (!isValidGoalMaxTurns(value) || value === -1 || value === 0) {
    return Number.POSITIVE_INFINITY;
  }
  return value;
}

/**
 * True for the values `normalizeGoalMaxActiveMinutes` honours: `0` and its
 * alias `-1` for no ceiling, or a positive integer up to
 * `GOAL_MAX_ACTIVE_MINUTES_CAP`.
 */
export function isValidGoalMaxActiveMinutes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    (value === -1 || (value >= 0 && value <= GOAL_MAX_ACTIVE_MINUTES_CAP))
  );
}

/**
 * Resolves the host's Goal active-time budget to the grant the runtime arms,
 * in milliseconds. Defaults to no ceiling, exactly like
 * `normalizeGoalMaxTurns`.
 */
export function normalizeGoalMaxActiveMinutes(value: unknown): number {
  if (!isValidGoalMaxActiveMinutes(value) || value === -1 || value === 0) {
    return Number.POSITIVE_INFINITY;
  }
  return value * 60_000;
}

function validateMaxToolCallsPerTurn(value: number | undefined): number {
  if (value == null) return 0;
  if (!Number.isInteger(value)) {
    throw new FatalConfigError(
      `Invalid maxToolCallsPerTurn: must be an integer, got ${String(value)}`,
    );
  }
  return value;
}

/** Maximum number of fallback models allowed in the chain. */
const MAX_MODEL_FALLBACKS = 3;

/**
 * Normalize model fallback entries: deduplicate, trim, remove blanks,
 * and cap at {@link MAX_MODEL_FALLBACKS}.
 *
 * @param raw - Raw fallback model IDs, or undefined.
 * @returns A deduplicated, capped array of model IDs (may be empty).
 */
function normalizeModelFallbacks(raw: string[] | undefined): string[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= MAX_MODEL_FALLBACKS) break;
  }
  return result;
}

/**
 * Startup warnings for `skills.enabled` entries written before extension
 * skills carried their owner: a bare entry that matches an extension skill's
 * authored name — but no registry identity — enables nothing, and the user
 * editing settings.json has no other surface that names the qualified
 * replacement.
 */
export interface SkillSettingsLists {
  enabled: ReadonlySet<string>;
  defaultDisabled: ReadonlySet<string>;
  hardDisabled: ReadonlySet<string>;
}

export function bareEnabledGrantWarnings(
  lists: SkillSettingsLists,
  skills: ReadonlyArray<{ name: string; authoredName?: string }>,
  defaultOffNames: ReadonlySet<string> = new Set(),
): string[] {
  if (lists.enabled.size === 0) return [];
  const registry = new Set(
    skills.map((skill) => skill.name.trim().toLowerCase()),
  );
  // One bare entry names every same-authored extension skill, and editing
  // it acts on all of them at once, so advise per entry: a per-skill warning
  // for a shared entry goes silent for the siblings the moment one piece of
  // advice is applied.
  const registryNamesByAuthored = new Map<string, string[]>();
  for (const skill of skills) {
    const authored = authoredSkillName(skill).trim().toLowerCase();
    const registryName = skill.name.trim().toLowerCase();
    if (authored === registryName) continue;
    const group = registryNamesByAuthored.get(authored) ?? [];
    group.push(registryName);
    registryNamesByAuthored.set(authored, group);
  }
  const warnings: string[] = [];
  for (const [authored, registryNames] of registryNamesByAuthored) {
    // A bare entry that IS some registry identity enables that skill; the
    // shadowing is a separate, pre-existing concern, not a stale grant.
    if (registry.has(authored)) continue;
    if (!lists.enabled.has(authored)) continue;
    const plural = registryNames.length > 1;
    const names = registryNames.map((name) => `'${name}'`).join(', ');
    const skillWord = plural ? 'skills' : 'skill';
    const hardNote = lists.hardDisabled.has(authored)
      ? ` A bare '${authored}' in skills.disabled also blocks ` +
        `${plural ? 'them' : 'it'} under either spelling, so replacing the ` +
        `grant alone will not enable anything: remove that entry too.`
      : '';
    // A bare entry identical to a defaultDisabled entry is load-bearing: it
    // cancels that entry, so the pair is a working opt-in, not a stale grant.
    if (lists.defaultDisabled.has(authored)) {
      // For a default-off extension skill the pair no longer enables
      // anything: pre-rename the enable beat the defaultDisabled entry, now
      // the bare grant is void and the declared default decides. Name only
      // the members that really default off: a default-on sibling stays
      // enabled under the cancelled pair, and naming it would send the user
      // to rewrite a grant that sibling never needed.
      const offNames = registryNames.filter((name) =>
        defaultOffNames.has(name),
      );
      // A qualified grant in skills.enabled already enables its skill (the
      // pair cancels the bare disablement) unless a hard entry blocks it
      // under either spelling: calling such a skill default-off would
      // contradict the panel on the same boot, so advise cleanup only.
      const onNames = offNames.filter(
        (name) =>
          lists.enabled.has(name) &&
          !lists.hardDisabled.has(name) &&
          !lists.hardDisabled.has(authored),
      );
      const stillOff = offNames.filter((name) => !onNames.includes(name));
      if (stillOff.length) {
        const offPlural = stillOff.length > 1;
        const offList = stillOff.map((name) => `'${name}'`).join(', ');
        // A qualified hard entry blocks only its own member, so the bare
        // note above cannot see it: name it per blocked member or the
        // replacement advice promises an enable the entry silently vetoes.
        const hardQualified = stillOff.filter((name) =>
          lists.hardDisabled.has(name),
        );
        const qualifiedNote = hardQualified.length
          ? ` ${hardQualified.map((name) => `'${name}'`).join(', ')} in ` +
            `skills.disabled also blocks ` +
            `${hardQualified.length > 1 ? 'them' : 'it'} under either ` +
            `spelling, so replacing the grant alone will not enable ` +
            `anything: remove ` +
            `${hardQualified.length > 1 ? 'those entries' : 'that entry'} too.`
          : '';
        warnings.push(
          `Warning: skills.enabled and skills.defaultDisabled both list ` +
            `'${authored}' by bare name. The pair cancels the disablement ` +
            `but no longer enables the extension ` +
            `${offPlural ? 'skills' : 'skill'} ${offList}, which ` +
            `${offPlural ? 'default' : 'defaults'} off. Replace the bare ` +
            `'${authored}' with ${offList} in both skills.enabled and ` +
            `skills.defaultDisabled to enable ` +
            `${offPlural ? 'them' : 'it'}.` +
            hardNote +
            qualifiedNote,
        );
      }
      if (onNames.length) {
        const onPlural = onNames.length > 1;
        const onList = onNames.map((name) => `'${name}'`).join(', ');
        warnings.push(
          `Warning: skills.enabled and skills.defaultDisabled both list ` +
            `'${authored}' by bare name, but the qualified ` +
            `${onPlural ? 'grants' : 'grant'} ` +
            `${onList} in skills.enabled already ` +
            `${onPlural ? 'enable' : 'enables'} ` +
            `${onPlural ? 'them' : 'it'}, so the bare pair changes ` +
            `nothing. Replace the bare '${authored}' with ${onList} in ` +
            `both skills.enabled and skills.defaultDisabled to drop ` +
            `the dead entries.`,
        );
      }
      continue;
    }
    warnings.push(
      `Warning: skills.enabled lists '${authored}' by bare name, which no ` +
        `longer enables the extension ${skillWord} ${names}. Replace it ` +
        `with ${names}.` +
        hardNote,
    );
  }
  return warnings;
}

/**
 * Startup warnings for the mirror trap: a qualified opt-in that a bare
 * disable entry still blocks. Disable entries match a skill under either
 * spelling, so `skills.enabled: ['rust:pdf']` does not get past a bare `pdf`
 * in `skills.disabled` or `skills.defaultDisabled`; a defaultDisabled entry
 * is cancelled only by the identical spelling, a disabled entry never. Left
 * unwarned, the pair reads as if the enable wins.
 */
export function bareDisablementBlocksQualifiedGrantWarnings(
  lists: SkillSettingsLists,
  disabledNames: ReadonlySet<string>,
  skills: ReadonlyArray<{ name: string; authoredName?: string }>,
): string[] {
  if (lists.enabled.size === 0 || disabledNames.size === 0) return [];
  const warnings: string[] = [];
  for (const skill of skills) {
    const authored = authoredSkillName(skill).trim().toLowerCase();
    const registryName = skill.name.trim().toLowerCase();
    if (authored === registryName) continue;
    if (!lists.enabled.has(registryName)) continue;
    if (!disabledNames.has(authored)) continue;
    // The advice follows the block's reason: a hard entry can only be
    // removed (rewriting it to the qualified spelling would keep blocking
    // and silence this warning), a defaultDisabled entry is cancelled by
    // the identical spelling.
    if (lists.hardDisabled.has(authored)) {
      // Removing the bare entry re-enables every skill it blocks. Only a
      // skill whose registry name differs from the bare entry can be
      // re-blocked on its own afterwards; a skill whose registry identity
      // IS the bare entry shares every matching entry with the opt-in, so
      // advising the user to add it back would re-block the opt-in too and
      // reprint this same warning, a fixed point.
      const unlocked = [
        ...new Set(
          skills
            .filter((other) => {
              const name = other.name.trim().toLowerCase();
              return (
                name !== registryName &&
                (name === authored ||
                  authoredSkillName(other).trim().toLowerCase() === authored)
              );
            })
            .map((other) => other.name.trim().toLowerCase()),
        ),
      ];
      const names = (list: string[]) =>
        list.map((name) => `'${name}'`).join(', ');
      const reBlockable = unlocked.filter((name) => name !== authored);
      const notAlone = unlocked.filter((name) => name === authored);
      let sideEffect = '';
      if (unlocked.length) {
        sideEffect = ` The removal also re-enables ${names(unlocked)}.`;
        if (reBlockable.length) {
          sideEffect +=
            ` Add ${names(reBlockable)} to skills.disabled to ` +
            `keep ${reBlockable.length > 1 ? 'them' : 'it'} blocked.`;
        }
        if (notAlone.length) {
          sideEffect +=
            ` ${names(notAlone)} cannot be blocked on ` +
            `${notAlone.length > 1 ? 'their' : 'its'} own while ` +
            `'${registryName}' stays enabled, because any entry matching ` +
            `${names(notAlone)} also matches '${registryName}'.`;
        }
      }
      warnings.push(
        `Warning: skills.enabled opts in '${registryName}' but ` +
          `'${authored}' in skills.disabled still blocks it — hard entries ` +
          `are never cancelled by skills.enabled. Remove '${authored}' ` +
          `from skills.disabled to enable the skill.` +
          sideEffect,
      );
      continue;
    }
    warnings.push(
      `Warning: skills.enabled opts in '${registryName}' but a bare ` +
        `'${authored}' entry still blocks it — disable entries match ` +
        `under either spelling; a skills.defaultDisabled entry is ` +
        `cancelled only by the identical spelling. Write ` +
        `'${registryName}' in both lists, or remove '${authored}'.`,
    );
  }
  return warnings;
}

function readMemoryPressureRatioEnv(envName: string, fallback: number): number {
  const raw = process.env[envName];
  if (!raw) {
    return fallback;
  }

  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${envName} must be a finite number`);
  }
  return parsed;
}

/**
 * Options for Config.initialize()
 */
export interface ConfigInitializeOptions {
  /** Cancels request-scoped initialization without becoming a session signal. */
  signal?: AbortSignal;
  /**
   * Callback for sending MCP messages to SDK servers via control plane.
   * Required for SDK MCP server support in SDK mode.
   */
  sendSdkMcpMessage?: SendSdkMcpMessage;
  /**
   * Skip LLM client chat initialization. Useful for bootstrap paths that
   * need config services (hooks, tools, MCP) before a real session exists.
   */
  skipLlmInitialization?: boolean;
  /** Load hooks without starting a filesystem subscription for bootstrap configs. */
  skipFileWatching?: boolean;
  /** @deprecated Use `skipLlmInitialization`; retained until a future major release. */
  skipGeminiInitialization?: boolean;
  /**
   * skip MCP
   * discovery entirely (both inline tool-registry-time discovery AND
   * the post-`createToolRegistry` background `startMcpDiscoveryInBackground`).
   * The bootstrap config in ACP daemon mode uses this to AVOID spawning
   * MCP servers under the bootstrap's pool-less McpClientManager.
   * Pre-fix every stdio MCP server was spawned twice — once by the
   * bootstrap (legacy per-server path, invisible to pool / budget /
   * drainAll / pid-sweep) and once by each session's pool-routed
   * discovery — silently violating the workspace budget contract.
   * The bootstrap's MCP clients were never actually used to serve a
   * session (each session builds its own per-session Config and runs
   * its own discovery), so skipping at the bootstrap layer is safe
   * AND closes the 2N subprocess leak.
   */
  skipMcpDiscovery?: boolean;
  disableBundledGeneratedUi?: boolean;
  /**
   * Skip hook system and hook MessageBus initialization. Read-only replay
   * helpers use this to avoid loading or subscribing user/workspace hooks.
   */
  skipHooks?: boolean;
  managedHookDispatcher?: ManagedHookDispatcher;
  /**
   * Skip SkillManager creation and file watching. Read-only replay helpers do
   * not need skill discovery and must not start long-lived watchers.
   */
  skipSkillManager?: boolean;
  /**
   * Force file checkpointing off for read-only replay helpers, even when the
   * Config was constructed with checkpointing enabled.
   */
  skipFileCheckpointing?: boolean;
  /**
   * Warm the tool registry in best-effort (non-strict) mode. Read-only replay
   * Configs set this so a tool whose constructor requires a subsystem this
   * Config deliberately skipped (e.g. `SkillTool` needs the `SkillManager` that
   * `skipSkillManager` omits) is logged and skipped instead of aborting
   * `initialize()`. Replay only needs optional tool_call metadata, and
   * `ToolCallEmitter` already falls back to the recorded tool name when a tool
   * is absent from the registry.
   */
  lenientToolWarmup?: boolean;
}

const DEFAULT_BARE_CORE_TOOLS = [
  ToolNames.READ_FILE,
  ToolNames.EDIT,
  ToolNames.NOTEBOOK_EDIT,
  ToolNames.SHELL,
];

// Shared empty set returned by `Config.getDisabledSkillNames()` when no
// provider was attached. Frozen so callers cannot accidentally mutate the
// shared instance and leak state across Config instances.
const EMPTY_DISABLED_SKILL_NAMES: ReadonlySet<string> = Object.freeze(
  new Set<string>(),
);

// Tracks whether the first Config in this process has claimed the global
// QWEN_CODE_SESSION_ID env var. Prevents throwaway Config instances from
// overwriting the real session's ID while still allowing nested qwen-code
// processes to claim their own (they start with a fresh module scope).
let sessionEnvClaimed = false;
let projectDirEnvClaimed = false;
let modelEnvClaimed = false;

function resolveSensitiveSpanAttributeMaxLength(
  value: number | undefined,
): number {
  if (value === undefined) {
    return DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH;
  }

  if (!isValidSensitiveSpanAttributeMaxLength(value)) {
    throw new FatalConfigError(
      `Invalid telemetry.sensitiveSpanAttributeMaxLength: must be a positive integer no greater than ${SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT}, got ${String(
        value,
      )}`,
    );
  }

  return value;
}

/**
 * Resolves the recurring cron max age (in days) once at Config
 * construction — the setting declares `requiresRestart`, so re-reading
 * the environment per call could let the tool description, tool output,
 * and scheduler each report a different expiry if the env var changed
 * mid-session. The QWEN_CODE_CRON_MAX_AGE_DAYS environment variable
 * overrides the settings value (convenient for cloud/container
 * deployments). `normalizeRecurringMaxAge` owns the `0 → Infinity`
 * (no expiry) contract shared with the CronScheduler constructor.
 * Negative or unparseable values fall back to the 7-day default with a
 * console warning — debug file logging is usually off in the daemon
 * deployments this knob targets, and the misconfiguration would
 * otherwise surface only as "jobs stopped firing after 7 days".
 */
function resolveCronRecurringMaxAgeDays(setting: number | undefined): number {
  const env = process.env['QWEN_CODE_CRON_MAX_AGE_DAYS'];
  const fromEnv = env !== undefined && env.trim() !== '';
  const raw = fromEnv ? Number(env) : setting;
  if (raw === undefined || !Number.isFinite(raw) || raw < 0) {
    if (raw !== undefined) {
      // eslint-disable-next-line no-console -- operator-facing misconfiguration breadcrumb; debug file logging is usually off in daemon deployments
      console.warn(
        (fromEnv
          ? `QWEN_CODE_CRON_MAX_AGE_DAYS="${env}" is invalid`
          : `cronRecurringMaxAgeDays=${setting} is invalid`) +
          `; recurring cron jobs will expire after the ` +
          `${DEFAULT_RECURRING_MAX_AGE_DAYS}-day default.`,
      );
    }
    return DEFAULT_RECURRING_MAX_AGE_DAYS;
  }
  return normalizeRecurringMaxAge(raw, DEFAULT_RECURRING_MAX_AGE_DAYS);
}

/** Request from the `create_sub_session` tool to spawn a fresh top-level
 * sub-session and run a prompt in it. */
export interface SubSessionSpawnRequest {
  prompt: string;
  /** `'sent'` = resolve as soon as the prompt is dispatched; `'first-turn'` =
   * resolve after the sub-session's first turn finishes (result returned). */
  completion: 'sent' | 'first-turn';
  /** Optional model service id for the sub-session. */
  model?: string;
  /** Optional display name for the sub-session in the session list. */
  name?: string;
  /** Registered workspace (absolute path or id) to run the sub-session in;
   * absent means the caller's workspace. */
  workspace?: string;
  workspaceGeneration?: string;
  /** The named workspace was selected under YOLO without one-time approval. */
  requiresYolo?: true;
  /** The authorization was automatic under AUTO and requires that mode still. */
  requiresAutoMode?: true;
  /** An existing session in `workspace` to send the prompt to. */
  sessionId?: string;
}

export interface SubSessionWorkspaceBinding {
  workspaceId: string;
  workspaceCwd: string;
  workspaceGeneration: string;
  /** Derived from launcher identity; used for approval, not launch authorization. */
  sameWorkspace: boolean;
}

export type SubSessionWorkspaceResolver = (
  workspace: string,
) => Promise<SubSessionWorkspaceBinding>;

/** Result returned to the `create_sub_session` tool. `result` (the sub-session's
 * first-turn output) is present only for `completion: 'first-turn'`. */
export interface SubSessionSpawnResult {
  sessionId: string;
  /** Canonical destination for a cross-workspace session link. */
  workspaceCwd?: string;
  result?: string;
  stopReason?: string;
  /** Whether the parent lineage was durably persisted to the sub-session's
   * transcript. `false` = live-only (the parent link disappears from the
   * persisted session list after a daemon restart). Absent when unknown. */
  parentSessionPersisted?: boolean;
}

/**
 * Injected capability that spawns a sub-session. Used by the `create_sub_session`
 * tool. Wired ONLY by the daemon/ACP session layer (`Session.ts` →
 * `this.client.extMethod`); absent in interactive TUI / headless (no bridge),
 * which is precisely the tool's daemon-only gate.
 */
export type SubSessionSpawner = (
  req: SubSessionSpawnRequest,
) => Promise<SubSessionSpawnResult>;

export interface CurrentSessionScheduledTaskCreateRequest {
  cron: string;
  prompt: string;
  recurring: boolean;
  promptId: string;
  /** Shell command run at each fire outside the model; see cron-gate.ts. */
  gate?: string;
}

export interface CurrentSessionScheduledTaskCreateResult {
  id: string;
  cron: string;
  /** The gate the daemon stored, or null for none; absent from a daemon that
   * predates gated tasks and would have dropped a requested gate. */
  gate?: string | null;
}

/** Daemon-only capability used by `cron_create` to bind a durable task to the
 * session whose active turn is executing the tool. */
export type CurrentSessionScheduledTaskCreator = (
  req: CurrentSessionScheduledTaskCreateRequest,
) => Promise<CurrentSessionScheduledTaskCreateResult>;

/**
 * A higher-priority static DashScope thinking knob that shadows the global
 * reasoning-effort tier on the wire (see getReasoningEffortOverride).
 */
export type ReasoningEffortOverride = {
  source: 'extra_body' | 'samplingParams';
  field: 'enable_thinking' | 'reasoning_effort' | 'thinking_budget';
};

interface ModelPreferenceDefaults {
  key: string;
  reasoning: ContentGeneratorConfig['reasoning'];
  contextWindowSize: number | undefined;
  reasoningSource: ContentGeneratorConfigSources['reasoning'];
  contextWindowSource: ContentGeneratorConfigSources['contextWindowSize'];
}

class SessionWriterShutdownError extends SessionWriterUnavailableError {}

function containsErrorByIdentity(error: unknown, candidate: unknown): boolean {
  return (
    error === candidate ||
    (error instanceof Error &&
      error.cause instanceof AggregateError &&
      error.cause.errors.includes(candidate))
  );
}

const DERIVED_CONFIG = Symbol('derivedConfig');

function isDerivedConfig(config: Config): boolean {
  return (
    (config as Config & { [DERIVED_CONFIG]?: boolean })[DERIVED_CONFIG] === true
  );
}

export type DerivedConfigOverrides = Partial<
  Pick<
    Config,
    | 'getTargetDir'
    | 'getExecutionEnvironment'
    | 'getExecutionEnvironmentFactory'
    | 'getCwd'
    | 'getWorkingDir'
    | 'getProjectRoot'
    | 'requiresAgentToolSettlement'
    | 'getProjectMemoryOwner'
    | 'getPlanFilePath'
    | 'getWorkspaceContext'
    | 'getFileService'
    | 'getEffectiveInputModalities'
    | 'isOmniEnabled'
    | 'getFileReadCache'
    | 'getFileHistoryService'
    | 'getToolRegistry'
    | 'getPermissionManager'
    | 'getApprovalMode'
    | 'getShouldAvoidPermissionPrompts'
    | 'getMcpServers'
    | 'getBareMode'
    | 'isSafeMode'
    | 'getSandbox'
    | 'getScreenReader'
    | 'getModel'
    | 'getMaxSessionTurns'
    | 'getMaxToolCalls'
    | 'getMaxSubagentDepth'
    | 'getChatRecordingService'
    | 'getTranscriptPath'
    | 'getDisableAllHooks'
    | 'getHookSystem'
    | 'getMessageBus'
    | 'getToolInvocationGuard'
    | 'getAutoMemoryPrompt'
    | 'getUserMemory'
  >
>;

export interface DerivedApprovalModeConfigHooks {
  acquireAutoApprovalOverride(): boolean;
  releaseAutoApprovalOverride(): void;
}

export interface DerivedApprovalModeConfigOptions {
  hooks?: DerivedApprovalModeConfigHooks;
}

export interface DerivedApprovalModeConfigHandle {
  config: Config;
  cleanup: () => void;
}

export interface DerivedAgentConfigOptions {
  customIgnoreFiles?: string[];
  getPlanFilePath?: Config['getPlanFilePath'];
}

export interface DerivedAgentConfigHandle {
  config: Config;
  fileService: FileDiscoveryService;
  workspaceContext: WorkspaceContext;
}

export interface DerivedWorktreeConfigOptions {
  customIgnoreFiles?: string[];
  inheritAgentToolSettlement?: boolean;
}

/**
 * Derives a Config with child-local approval state while preserving the
 * canonical PermissionManager's AUTO strip/restore lifecycle.
 */
export function deriveApprovalModeConfig(
  base: Config,
  mode: ApprovalMode,
  options: DerivedApprovalModeConfigOptions = {},
): DerivedApprovalModeConfigHandle {
  const baseApprovalMode = base.getApprovalMode();
  const initialMode = getTrustedDerivedApprovalMode(base, mode);
  let autoOverrideAcquired = false;
  const acquireAutoOverride = () => {
    if (autoOverrideAcquired || base.getApprovalMode() === ApprovalMode.AUTO) {
      return;
    }
    if (options.hooks) {
      autoOverrideAcquired = options.hooks.acquireAutoApprovalOverride();
      return;
    }
    base.getPermissionManager?.()?.stripDangerousRulesForAutoMode();
    autoOverrideAcquired = true;
  };
  const releaseAutoOverride = () => {
    if (!autoOverrideAcquired) return;
    if (options.hooks) {
      options.hooks.releaseAutoApprovalOverride();
    } else if (base.getApprovalMode() !== ApprovalMode.AUTO) {
      base.getPermissionManager?.()?.restoreDangerousRules();
    }
    autoOverrideAcquired = false;
  };

  const derived = deriveConfig(base, {
    getApprovalMode: Config.prototype.getApprovalMode,
  });
  const state = derived as unknown as {
    approvalMode: ApprovalMode;
    prePlanMode?: ApprovalMode;
    approvalModeRevision: number;
    manualPlanExitNoticeEventState: ManualPlanExitNoticeEventState;
    autoModeDenialState: AutoModeDenialState;
    permissionManager: PermissionManager | null;
  };
  state.approvalMode = initialMode;
  state.prePlanMode =
    initialMode === ApprovalMode.PLAN
      ? baseApprovalMode === ApprovalMode.PLAN
        ? base.getPrePlanMode()
        : baseApprovalMode
      : undefined;
  state.approvalModeRevision = 0;
  state.manualPlanExitNoticeEventState = {
    ...((
      base as unknown as {
        manualPlanExitNoticeEventState?: ManualPlanExitNoticeEventState;
      }
    ).manualPlanExitNoticeEventState ?? { version: 0, kind: 'clear' }),
  };
  state.autoModeDenialState = createDenialState();

  Object.defineProperty(derived, 'setApprovalMode', {
    value: (
      nextMode: ApprovalMode,
      setOptions?: Parameters<Config['setApprovalMode']>[1],
    ): void => {
      const beforeMode = derived.getApprovalMode();
      const hadOwnPermissionManager = Object.hasOwn(
        derived,
        'permissionManager',
      );
      const ownPermissionManager = state.permissionManager;
      state.permissionManager = null;
      try {
        Config.prototype.setApprovalMode.call(derived, nextMode, setOptions);
      } finally {
        if (hadOwnPermissionManager) {
          state.permissionManager = ownPermissionManager;
        } else {
          delete (state as Partial<typeof state>).permissionManager;
        }
      }

      const afterMode = derived.getApprovalMode();
      if (beforeMode !== ApprovalMode.AUTO && afterMode === ApprovalMode.AUTO) {
        acquireAutoOverride();
      } else if (
        beforeMode === ApprovalMode.AUTO &&
        afterMode !== ApprovalMode.AUTO
      ) {
        releaseAutoOverride();
      }
    },
    writable: true,
    configurable: true,
    enumerable: true,
  });

  if (
    initialMode === ApprovalMode.AUTO &&
    base.getApprovalMode() !== ApprovalMode.AUTO
  ) {
    acquireAutoOverride();
  }

  return { config: derived, cleanup: releaseAutoOverride };
}

/**
 * Derives the workspace and optional approval-mode state for one agent.
 */
export function deriveAgentConfig(
  base: Config,
  workingDirectory: string,
  options: DerivedAgentConfigOptions = {},
): DerivedAgentConfigHandle {
  const fileService = new FileDiscoveryService(
    workingDirectory,
    options.customIgnoreFiles,
  );
  const workspaceContext = new WorkspaceContext(workingDirectory);
  const derived = deriveConfig(base, {
    getTargetDir: () => workingDirectory,
    getCwd: () => workingDirectory,
    getWorkingDir: () => workingDirectory,
    getProjectRoot: () => workingDirectory,
    getPlanFilePath: options.getPlanFilePath,
    // The in-process agent can dequeue another message as soon as a round ends.
    requiresAgentToolSettlement: () => true,
    getFileService: () => fileService,
    getWorkspaceContext: () => workspaceContext,
  });
  const workspaceState = derived as unknown as {
    targetDir: string;
    cwd: string;
    fileDiscoveryService: FileDiscoveryService;
    workspaceContext: WorkspaceContext;
  };
  workspaceState.targetDir = workingDirectory;
  workspaceState.cwd = workingDirectory;
  workspaceState.fileDiscoveryService = fileService;
  workspaceState.workspaceContext = workspaceContext;
  return {
    config: derived,
    fileService,
    workspaceContext,
  };
}

/**
 * A subagent of an untrusted folder, or of a session-agents session (which
 * always asks, see `Config.markSessionAgentSession`), gets no privileged mode.
 */
function getTrustedDerivedApprovalMode(
  base: Config,
  requestedMode: ApprovalMode,
): ApprovalMode {
  if (
    (!base.isTrustedFolder() || base.isSessionAgentSession?.() === true) &&
    requestedMode !== ApprovalMode.DEFAULT &&
    requestedMode !== ApprovalMode.PLAN
  ) {
    return ApprovalMode.DEFAULT;
  }
  return requestedMode;
}

/**
 * Derives a Config whose workspace-bound state resolves to one directory.
 * Public getter overrides and Config's private field reads are rebound as a
 * single operation so callers cannot accidentally mix parent and child paths.
 */
export function deriveWorktreeConfig(
  base: Config,
  worktreePath: string,
  options: DerivedWorktreeConfigOptions = {},
): Config {
  const fileService = new FileDiscoveryService(
    worktreePath,
    options.customIgnoreFiles,
  );
  const workspaceContext = new WorkspaceContext(worktreePath);
  const memoryOwner = base.getProjectMemoryOwner();
  const derived = deriveConfig(base, {
    getTargetDir: () => worktreePath,
    getCwd: () => worktreePath,
    getWorkingDir: () => worktreePath,
    getProjectRoot: () => worktreePath,
    ...(!options.inheritAgentToolSettlement && {
      requiresAgentToolSettlement: () => true,
    }),
    getProjectMemoryOwner: () => memoryOwner,
    getFileService: () => fileService,
    getWorkspaceContext: () => workspaceContext,
  });
  const workspaceState = derived as unknown as {
    targetDir: string;
    cwd: string;
    fileDiscoveryService: FileDiscoveryService;
    workspaceContext: WorkspaceContext;
  };
  workspaceState.targetDir = worktreePath;
  workspaceState.cwd = worktreePath;
  workspaceState.fileDiscoveryService = fileService;
  workspaceState.workspaceContext = workspaceContext;
  return derived;
}

/**
 * Creates a Config overlay while keeping prototype delegation inside one
 * reviewable boundary. Callers supply only public getter overrides; Config's
 * child-local and prohibited runtime state remains enforced by its accessors.
 * Named profiles layer any private-state rebinding and cleanup contract above
 * this generic factory.
 */
export function deriveConfig(
  base: Config,
  overrides: DerivedConfigOverrides = {},
): Config {
  const shellSandbox = base.getShellExecutionSandbox?.();
  if (shellSandbox) {
    for (const key of [
      'getTargetDir',
      'getCwd',
      'getWorkingDir',
      'getProjectRoot',
    ] as const) {
      assertShellSandboxCwd(shellSandbox, overrides[key]?.() ?? base[key]());
    }
  }
  const derived = Object.create(base) as Config;
  for (const key in overrides) {
    if (!Object.hasOwn(overrides, key)) continue;
    const override = overrides[key as keyof DerivedConfigOverrides];
    if (override !== undefined) {
      Object.defineProperty(derived, key, {
        value: override,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
  }
  Object.defineProperty(derived, DERIVED_CONFIG, { value: true });
  return derived;
}

export class Config {
  private shellExecutionSandbox:
    | Readonly<ShellExecutionSandboxPolicy>
    | Readonly<ResolvedExecutionSandboxPolicy>
    | undefined;
  private sessionId: string;
  private sessionSourceType?: string;
  private sessionSourceId?: string;
  private sessionData?: ResumedSessionData;
  private readonly workflowModeContext = new WorkflowModeContext();
  private initialWorkflowMode: boolean | undefined;
  private workflowModeReady = false;
  private workflowModeEpoch = 0;
  private workflowModeWriteTail: Promise<void> = Promise.resolve();
  private workflowModePublishedState: WorkflowModeState | undefined;
  private readonly workflowModeListeners = new Set<
    (state: WorkflowModeState) => void
  >();
  private pendingSessionRestoreProjection?: SessionRestoreProjection;
  private sessionRestoreRuntime?: SessionRuntimeResumeState;
  private readonly sessionRestoreProjectionSource?: () => Promise<
    SessionRestoreProjection | undefined
  >;
  private readonly sessionExecutionEngine?: SessionExecutionEngine;
  private readonly managedRuntimeEnvironmentFactory?: (
    config: Config,
  ) => ExecutionEnvironment;
  private managedRuntimeEnvironment?: ExecutionEnvironment;
  private readonly onManagedEngineQuarantine?: (
    quarantined: boolean,
    reason: Error,
  ) => void;
  private managedRuntimeClosing?: Promise<void>;
  private managedSessionBlock?: Error;
  private restoredFileHistory = false;
  private goalRestoreActivation?: () => Promise<void>;
  private rejectGoalRestoreActivation?: (reason?: unknown) => void;
  private readonly sessionRuntimeBaseDir: string;
  private readonly provisionalWorkspace: boolean;
  private provisionalWorkspaceActivated = false;
  private provisionalWorkspaceActivation?: Promise<void>;
  private sessionProjectDirRegistered = false;
  private pendingSessionWriterLease?: SessionWriterLease;
  /** The Managed Session log a Managed session records through. */
  private managedSession?: ManagedSession;
  private managedRuntimeOutcomes?: LocalManagedRuntimeOutcomes;
  private pendingSessionWriterRelease:
    | { lease: SessionWriterLease; promise: Promise<void> }
    | undefined;
  private sessionWriterReclaimPolicy: 'local' | 'never' = 'local';
  private sessionWriterTakeoverPolicy: 'never' | 'certified' = 'never';
  private sessionWriterShutdownRequested = false;
  private sessionWriterHandoffRequested = false;
  private sessionWriterActivationPromise: Promise<void> | undefined;
  private sessionWriterClosePromise: Promise<void> | undefined;
  /**
   * One-shot notice produced by `setupStartupWorktree` (Phase D-1) when the
   * CLI was launched with `--worktree`. The active entry point (TUI XOR
   * headless) reads it via {@link consumePendingStartupWorktreeNotice} on
   * the model's first prompt and skips Phase C's `restoreWorktreeContext`
   * for that turn — startup wins over the resumed-session sidecar. ACP is
   * gated out earlier in `llm.tsx` (mutex with `--worktree`) so it
   * never reaches this slot.
   *
   * @invariant At most one consumer per process. If a future entry path
   * sets this slot without ever consuming, the string persists until
   * process exit (which dies with the process — no leak).
   */
  private pendingStartupWorktreeNotice: string | null = null;
  private pendingRecoveredAgentsNotice: string | null = null;
  private debugLogger: DebugLogger;
  private toolRegistry!: ToolRegistry;
  /**
   * callback stashed BEFORE
   * `initialize()` runs and applied as soon as `toolRegistry` is up,
   * so the manager's `setOnBudgetEvent` is wired before
   * `startMcpDiscoveryInBackground` (or legacy blocking discovery)
   * fires the first pass. Pre-fix the acpAgent registered after
   * `initialize()` returned, missing the first pass entirely under
   * `QWEN_CODE_LEGACY_MCP_BLOCKING=1` and racing against background
   * discovery completion under the default mode.
   */
  private pendingMcpBudgetCallback?: (event: McpBudgetEvent) => void;
  private promptRegistry!: PromptRegistry;
  private resourceRegistry!: ResourceRegistry;
  private subagentManager!: SubagentManager;
  private memoryPressureConfig?: MemoryPressureConfig;
  private memoryPressureMonitor?: MemoryPressureMonitor;
  private readonly backgroundTaskRegistry: BackgroundTaskRegistry;
  private readonly monitorRegistry = new MonitorRegistry();
  private backgroundAgentResumeService?: BackgroundAgentResumeService;
  private readonly backgroundShellRegistry = new BackgroundShellRegistry();
  private readonly workflowRunRegistry = new WorkflowRunRegistry();
  // Derived Configs reach this one through the prototype, on purpose: a
  // workflow started inside a subagent measures against its session's turn.
  private readonly turnBudget = new TurnBudget();
  // Derived Configs do not run field initializers. getFileReadCache()
  // lazily installs an own cache to keep child state isolated.
  private fileReadCache: FileReadCache = new FileReadCache();
  private extensionManager!: ExtensionManager;
  private skillManager: SkillManager | null = null;
  private bundledGeneratedUi: Readonly<BundledGeneratedUiConfig>;
  private prepareBundledGeneratedUi?: (
    workspaceTrusted: boolean,
  ) => BundledGeneratedUiConfig;
  private bundledGeneratedUiActive = false;
  // The live `experimental.generatedUi` value; a settings reload can change it.
  private bundledGeneratedUiSetting: boolean;
  // Set by the owning client before initialize(); only a client that renders
  // MCP Apps can show Generated UI, so the provider stays off elsewhere.
  private mcpAppHostSupported = false;
  private bundledGeneratedUiStatus?: BundledGeneratedUiStatus;
  private permissionManager: PermissionManager | null = null;
  private readonly toolInvocationGuard: ToolInvocationGuard | undefined;
  private readonly workflowAncestorTrustProvider:
    | WorkflowAncestorTrustProvider
    | undefined;
  private modelInvocableCommandsProvider:
    | (() => ReadonlyArray<{ name: string; description: string }>)
    | null = null;
  private modelInvocableCommandsExecutor:
    | ((
        name: string,
        args?: string,
      ) => Promise<ModelInvocableCommandExecutorResult | null>)
    | null = null;
  // Skill keys (e.g. "skill:foo") that coreToolScheduler announced inline on a
  // tool result. The client's drain consumes this set so it can mark them as
  // announced and avoid double-announcing in the same turn's tail reminder.
  private pendingInlineAnnouncedSkillKeys = new Set<string>();
  private fileSystemService: FileSystemService;
  private contentGeneratorConfig!: ContentGeneratorConfig;
  private contentGeneratorConfigSources: ContentGeneratorConfigSources = {};
  private contentGenerator?: ContentGenerator;
  private subscriptionPlan?: 'plus' | 'pro';
  private readonly initialAuthType?: AuthType;
  private initialResolvedAuthType?: AuthType;
  private readonly embeddingModel: string;

  private modelsConfig!: ModelsConfig;
  private readonly modelProvidersConfig?: ModelProvidersConfig;
  private readonly providerProtocolConfig?: ProviderProtocolConfig;
  private readonly allowedModelBaseUrls?: readonly string[];
  private readonly qwenOAuthBuiltinsDisabled?: boolean;
  private readonly allowedBaseUrlsWorkspaceOnly?: boolean;
  private readonly env?: Record<string, string | undefined>;
  private readonly sandbox: SandboxConfig | undefined;
  private targetDir: string;
  private readonly projectMemoryBaseDir: string;
  private projectMemoryBinding?: {
    owner: ProjectMemoryOwner;
    worktreeRoot?: string;
  };
  private workspaceContext: WorkspaceContext;
  private readonly debugMode: boolean;
  private readonly inputFormat: InputFormat;
  private readonly outputFormat: OutputFormat;
  private readonly includePartialMessages: boolean;
  private readonly question: string | undefined;
  private systemPrompt: string | undefined;
  private workspaceAgentName: string | undefined;
  private workspaceAgentExecutionAllowedTools: ReadonlySet<string> | undefined;
  /** The persona's `disallowedTools`; enforced for session-agents sessions. */
  private workspaceAgentDisallowedTools: readonly string[] | undefined;
  /**
   * Set when this `agent` session was started by the session-agents
   * orchestrator (a persisted binding names it). See
   * {@link markSessionAgentSession}.
   */
  private sessionAgentSession = false;
  private readonly appendSystemPrompt: string | undefined;
  private liveAppendSystemPrompt: string | undefined;
  private outputStyle: OutputStyleDefinition | undefined;
  private readonly coreTools: string[] | undefined;
  private readonly allowedTools: string[] | undefined;
  private readonly excludeTools: string[] | undefined;
  private readonly disabledSlashCommands: readonly string[];
  private readonly disabledSkillNamesProvider:
    | (() => ReadonlySet<string>)
    | null;
  private readonly enabledSkillNamesProvider:
    | (() => ReadonlySet<string>)
    | null;
  private readonly skillSettingsListsProvider:
    | (() => SkillSettingsLists)
    | null;
  private readonly terminalImageRenderSupportProvider:
    | (() => Promise<TerminalImageRenderSupport>)
    | null;
  private readonly disabledSkillLevels: ReadonlySet<SkillLevel>;
  private readonly customSkillDirs: readonly string[];
  //   `disabledTools` is set at construction
  // time but can be re-synced by the daemon mutation surface
  // (`setWorkspaceToolEnabled` propagates through ACP) so a subsequent
  // `discoverMcpToolsForServer` sees the latest disabled set instead
  // of the bootstrap snapshot. Stays `ReadonlySet` for callers; the
  // setter swaps the reference rather than mutating in place so any
  // captured reference (e.g. by ToolRegistry mid-iteration) remains
  // self-consistent.
  private disabledTools: ReadonlySet<string>;
  private readonly visibleTools: ReadonlySet<string>;
  private readonly eagerTools: readonly string[] | undefined;
  private readonly toolSearchThreshold: number;
  private readonly toolMode: ToolModeValue;
  private readonly freeform: boolean;
  private codeModeSession?: CodeModeSession;
  private readonly permissionsAllow: string[];
  private readonly permissionsAsk: string[];
  private readonly permissionsDeny: string[];
  private readonly permissionsAutoMode: AutoModeSettings;
  private readonly toolDiscoveryCommand: string | undefined;
  private readonly toolCallCommand: string | undefined;
  private readonly mcpServerCommand: string | undefined;
  private mcpServers: Record<string, MCPServerConfig> | undefined;
  /**
   * Names of MCP servers that were present in the effective server map but
   * disappeared after a runtime reconcile (hot-reload / `/reload`). Used only
   * to give a precise "this MCP server was removed this session" message when
   * the model later calls a tool that no longer exists (see
   * `CoreToolScheduler.getToolNotFoundMessage`). Self-heals: a name is dropped
   * from the set the moment the server reappears in the effective map.
   */
  private readonly recentlyRemovedMcpServers = new Set<string>();
  private readonly topTierMcpServers:
    | Record<string, MCPServerConfig>
    | undefined;
  private readonly runtimeMcpServers = new Map<string, MCPServerConfig>();
  private readonly lspEnabled: boolean;
  private lspClient?: LspClient;
  private lspInitializationError?: string;
  private allowedMcpServers?: string[];
  /** Immutable upper bound from `--allowed-mcp-server-names`; see ConfigParameters. */
  private readonly cliAllowedMcpServerNames?: string[];
  private excludedMcpServers?: string[];
  private pendingMcpServers?: string[];
  private projectHooksPendingApproval?: boolean;
  private projectHooksRejected: boolean;
  private projectHooksApproved: boolean;
  private readonly projectHooksDisplayOnly?: Record<string, unknown>;
  private readonly projectHooksApprovalSubject?: ConfigParameters['projectHooksApprovalSubject'];
  private readonly projectHooksYoloExempt: boolean;
  private readonly mcpToolIdleTimeoutMs: number;
  /**
   * Guards against concurrent MCP reconcile passes (hot-reload watcher vs.
   * `/reload`). `SettingsWatcher` serializes its own listeners, but `/reload`
   * shares no such lock; without this, two `reinitializeMcpServers` calls could
   * interleave their `discoverAllMcpToolsIncremental` passes. See sub-task 3.
   */
  private mcpReconcileInProgress = false;
  private mcpReconcilePending = false;
  /**
   * The in-flight reconcile (pass 1 + its coalesced drain loop), exposed so a
   * call arriving mid-flight can await the same work instead of returning
   * before its coalesced change has actually been applied. Cleared when the
   * loop settles.
   */
  private mcpReconcilePromise: Promise<void> | undefined;
  private sessionSubagents: SubagentConfig[];
  private userMemory: string;
  /**
   * The cross-session-stable prefix of the main-session system prompt —
   * the stable → context layers `LlmClient.getMainSessionSystemInstruction()`
   * assembles before the volatile tails (git status, auto-memory). Recorded
   * so the Anthropic converter can place an early cache breakpoint on the
   * stable prefix; consumers match it via `startsWith` and fail open to the
   * single-block layout when it doesn't match the request's system text.
   */
  private staticSystemPrefix: string | undefined;

  /**
   * Tool names declared to the model when this session's system prompt was
   * built. See {@link getPromptToolSnapshot}.
   */
  private promptToolSnapshot: ReadonlySet<string> | undefined;
  private promptAgentReachable = false;

  /** Stable managed-memory policy, separate from the changing catalog. */
  private autoMemoryPrompt = '';
  private autoMemoryContext = '';
  private memoryRecallMode: MemoryRecallMode = 'legacy';
  private memoryCorpusRevision = '';
  private memoryRecallModeInitialized = false;
  private sdkMode: boolean;
  private memoryFileCount: number;
  private loadedContextFilePaths: string[] = [];
  private conditionalRulesRegistry: ConditionalRulesRegistry | undefined;
  private readonly contextRuleExcludes: string[];
  private approvalMode: ApprovalMode;
  private prePlanMode?: ApprovalMode;
  private planExecutionMode?: ApprovalMode;
  private approvalModeRevision = 0;
  private manualPlanExitNoticeEventState: ManualPlanExitNoticeEventState = {
    version: 0,
    kind: 'clear',
  };
  private manualPlanExitNoticeCursorState: ManualPlanExitNoticeCursorState = {
    seenVersion: 0,
  };
  private autoModeDenialState: AutoModeDenialState = createDenialState();
  private readonly accessibility: AccessibilitySettings;
  private readonly showResponseTokensPerSecond: boolean;
  private readonly telemetrySettings: ResolvedTelemetrySettings;
  private readonly telemetryInitializationDeferred: boolean;
  private readonly outboundCorrelationSettings: OutboundCorrelationSettings;
  private readonly gitCoAuthor: GitCoAuthorSettings;
  private readonly usageStatisticsEnabled: boolean;
  private readonly modelCatalogRefreshEnabled: boolean;
  private readonly fileReadCacheDisabled: boolean;
  private activeTodoReminders = new Map<string, string>();
  private activeTodoWorkChainOwners = new Map<string, string>();
  private activeTodoReminderTurns = new Map<string, number>();
  private activeTodoPlanWriterOwner: string | undefined;
  private llmClient!: LlmClient;
  private baseLlmClient?: BaseLlmClient;
  private cronScheduler: CronScheduler | null = null;
  private readonly fileFiltering: {
    respectGitIgnore: boolean;
    respectQwenIgnore: boolean;
    customIgnoreFiles: string[];
    enableRecursiveFileSearch: boolean;
    enableFuzzySearch: boolean;
  };
  private fileDiscoveryService: FileDiscoveryService | null = null;
  private sessionService: SessionService | undefined = undefined;
  private chatRecordingService: ChatRecordingService | undefined = undefined;
  private goalRuntime: GoalRuntime | undefined;
  private goalRuntimeReady: Promise<GoalRuntime> | undefined;
  /** A `propose_goal` approval waiting for its turn to end; see PendingGoalProposal. */
  private pendingGoalProposal: PendingGoalProposal | undefined;
  private goalProposalApprovalController: AbortController | undefined;
  /**
   * A Goal restore held back because the session writer is not accepting
   * writes yet. Settled by {@link startPendingGoalRestore} once the
   * recorder has its lease, or by {@link settlePendingGoalRestore} when the
   * writer never arrives.
   */
  private pendingGoalRestore:
    | {
        readonly runtime: GoalRuntime;
        readonly resolve: (runtime: GoalRuntime) => void;
        readonly reject: (error: unknown) => void;
      }
    | undefined;
  private goalTurnHost: GoalTurnHost | undefined;
  private goalTurnHostUnbind: (() => void) | undefined;
  private goalTurnHostGeneration = 0;
  private readonly chatRecordingFailureListeners =
    new Set<ChatRecordingFailureListener>();
  private readonly requestLifecycleListeners = new Set<
    (event: RequestLifecycleEvent) => void
  >();
  private fileCheckpointingEnabled: boolean;
  // Object state is intentionally shared by derived Configs through prototype
  // lookup so every agent contributes to the same session budget.
  private readonly toolResultBudget = { bytesWritten: 0 };
  private fileHistoryService: FileHistoryService | undefined;
  private readonly proxy: string | undefined;
  private cwd: string;
  private readonly explicitIncludeDirectories: string[];
  private readonly bugCommand: BugCommandSettings | undefined;
  private outputLanguageFilePath?: string;
  private readonly noBrowser: boolean;
  private readonly folderTrustFeature: boolean;
  private readonly folderTrust: boolean;
  private ideMode: boolean;

  private readonly maxSessionTurns: number;
  private readonly goalTokenBudgetGrant: number;
  private readonly goalTurnBudgetGrant: number;
  private readonly goalActiveTimeBudgetGrantMs: number;
  private readonly maxSubagentDepth: number;
  private readonly maxWallTimeSeconds: number;
  private readonly maxToolCalls: number;
  private readonly clearContextOnIdle: ClearContextOnIdleSettings;
  private readonly sessionTokenLimit: number;
  private readonly listExtensions: boolean;
  private readonly overrideExtensions?: string[];

  private readonly cliVersion?: string;
  private runtimeStatusEnabled = false;
  private sessionRegistryActive = false;
  private sessionRegistered = false;
  /**
   * Which of this process's registry records belongs to this session.
   *
   * A process hosting one session owns the shared `<pid>.json`; one
   * hosting several owns a minted record per session, and every patch and
   * the final removal have to name the right one or they would rewrite a
   * sibling's record. Learned from the registration itself.
   */
  private sessionRegistrySlot: SessionRecordSlot = SHARED_RECORD_SLOT;
  private readonly experimentalZedIntegration: boolean = false;
  private readonly restoreAskUserQuestion: boolean = false;
  /**
   * startChat orphan-repair preserve. Defaults to `restoreAskUserQuestion`.
   * A load/resume that will not re-hang (no client, fork) turns this off so
   * LLM history is repaired in lockstep with replay finalization.
   */
  private preserveRestorableAskUserQuestion = false;
  private readonly sessionWriterLeaseEnabled: boolean = false;
  private readonly cronEnabled: boolean = true;
  /** Recurring cron max age in days, resolved once at construction
   * (the setting declares `requiresRestart`); `Infinity` = no expiry. */
  private readonly cronRecurringMaxAgeDays: number;
  private readonly lsToolEnabled: boolean = false;
  private readonly todoWriteEnabled: boolean = false;
  private readonly agentTeamEnabled: boolean = false;
  private readonly unifiedAgentLoopEnabled: boolean | undefined;
  private readonly eventBusAgentLoopEnabled: boolean | undefined;
  private readonly modelAvailabilityTracking: boolean;
  private modelAvailabilityService: ModelAvailabilityService | undefined;
  private readonly agentCollaborationEnabled: boolean = false;
  private readonly artifactEnabled: boolean = true;
  private readonly artifactRecordingSupported: boolean = true;
  private artifactSnapshotsEnabled = false;
  private readonly artifactAutoOpen: boolean = true;
  private readonly artifactPublisher: 'local' | 'host' | 'oss' = 'local';
  private readonly artifactHost?: ArtifactHostConfig;
  private readonly artifactOss?: ArtifactOssConfig;
  private readonly omniEnabled: boolean = false;
  private readonly omniMaxUploadFileBytes?: number;
  private readonly omniMaxEstimatedTokens?: number;
  private readonly omniMaxDurationSeconds?: number;
  private readonly omniUrlDownloadMaxFileBytes?: number;
  private readonly omniUploadUrlTtlHours?: number;
  private readonly omniUploadBaseUrl?: string;
  private readonly omniUploadApiKeyEnv?: string;
  private readonly omniUploadModel?: string;
  private omniUploadConfig?: OmniUploadConfig;
  private readonly omniPolicyTools?: OmniPolicyToolsSettings;
  private readonly omniFixedPolicies?: Record<string, unknown>;
  private readonly omniTransportGuardPolicies?: Record<string, unknown>;
  private readonly omniProcessingLimits?: Record<string, unknown>;
  private readonly omniQuarantineRetentionDays?: number;
  private readonly omniStorageRetentionDays?: number;
  private readonly omniStorageMaxTotalBytes?: number;
  private readonly omniQuarantineMaxBytes?: number;
  private readonly omniMemory?: Record<string, unknown>;
  /** Normalized `omni.processing` view; set once during initialize()
   * (after the tool registry exists) when omni is enabled. */
  private omniProcessingConfig?: NormalizedOmniProcessingConfig;
  /** Normalized `omni.memory` view; set once during initialize() when
   * omni is enabled. */
  private omniMemoryConfig?: NormalizedOmniMemoryConfig;
  /** Session-lifetime binder between persistent media-memory identities
   * and the opaque resource handles the model sees (M §5.2); created
   * lazily on first use, never persisted. */
  private omniMediaResourceRegistry?: MediaResourceRegistry;
  private workflowsEnabled: boolean | undefined;
  /** Workflows are on because the bundled review skill turned them on. */
  private workflowsEnabledByReviewSkill = false;
  private workflowKeywordTriggerEnabled: boolean;
  private readonly sessionWorkflowEnabled: boolean;
  private sessionWorkflowEnabledProvider?: () => boolean;
  private sessionWorkflowPlanRevision?: SessionWorkflowPlanRevision;
  /**
   * Host-supplied factory for subagents that declare an `executor` block.
   * `packages/core` has no ACP dependency, so the implementation lives in the
   * host package. See `ExternalAgentExecutor` and `setExternalAgentExecutor`.
   */
  private externalAgentExecutor?: ExternalAgentExecutor;
  private readonly agentExecutionBackend?: 'container';
  private readonly executionEnvironmentFactory?: ExecutionEnvironmentFactory;
  private readonly executionEnvironment?: ExecutionEnvironment;
  private executionEnvironments?: Set<Promise<ExecutionEnvironment>>;
  private readonly executionShutdown = new AbortController();
  private executionCleanupPromise?: Promise<void>;
  private readonly modelProposedGoals: ModelProposedGoalsMode;
  private goalProposalHostSupported = false;
  private goalProposalTurnKey: string | undefined;
  private readonly skipWorkflowUsageWarning: boolean = false;
  private workflowSizeGuideline: WorkflowSizeGuideline | undefined;
  private readonly workflowNameOnly: boolean;
  private readonly emitToolUseSummaries: boolean = true;
  private readonly chatRecordingEnabled: boolean;
  private readonly loadMemoryFromIncludeDirectories: boolean = false;
  private readonly importFormat: 'tree' | 'flat';
  private readonly chatCompression: ChatCompressionSettings | undefined;
  private readonly autoCompactThreshold: number | undefined;
  private readonly interactive: boolean;
  private readonly trustedFolder: boolean | undefined;
  private readonly trustFileDecisionBelowIdeRoot:
    | ((dir: string, ideRoot: string) => boolean | undefined)
    | undefined;
  private readonly useRipgrep: boolean;
  private readonly useBuiltinRipgrep: boolean;
  private readonly shouldUseNodePtyShell: boolean;
  private readonly preventSystemSleep: boolean;
  private readonly skipNextSpeakerCheck: boolean;
  private shellExecutionConfig: ShellExecutionConfig;
  private arenaManager: ArenaManager | null = null;
  private arenaManagerChangeCallback:
    | ((manager: ArenaManager | null) => void)
    | null = null;
  private readonly arenaAgentClient: ArenaAgentClient | null;
  private teamManager: TeamManager | null = null;
  private teamManagerChangeCallbacks = new Set<
    (manager: TeamManager | null) => void
  >();
  private teamContext: TeamContext | null = null;
  private readonly agentsSettings: AgentsCollabSettings;
  private readonly worktreeSettings: WorktreeSettings;
  private readonly maxToolCallsPerTurn: number;
  private readonly skipStartupContext: boolean;
  private readonly bareMode: boolean;
  private readonly safeMode: boolean;
  private readonly warnings: string[];
  /**
   * Extension rules skipped for having no `paths:`, by display path. Refreshed
   * with the memory load that discovered them; surfaced by `getWarnings()`.
   */
  private ignoredExtensionRules: string[] = [];
  private readonly allowedHttpHookUrls: string[];
  private readonly allowPrivateNetworkHooks: boolean;
  private readonly onPersistPermissionRuleCallback: ConfigParameters['onPersistPermissionRule'];
  private initialized: boolean = false;
  private initializationPromise?: Promise<void>;
  private initializationSucceeded = false;
  private initializationSettled = false;
  private shutdownRequested = false;
  private resourceShutdownAfterInitializationScheduled = false;
  private resourceShutdownPromise?: Promise<void>;
  private proxyDispatcherReady?: Promise<void>;
  storage: Storage;
  private runtimeStatusWrite: Promise<void> = Promise.resolve();
  private sessionRegistryWrite: Promise<void> = Promise.resolve();
  private readonly fileExclusions: FileExclusions;
  private readonly truncateToolOutputThreshold: number;
  private readonly truncateToolOutputThresholdExplicit: boolean;
  private readonly truncateToolOutputLines: number;
  private readonly toolOutputBatchBudget: number;
  private readonly shellDefaultTimeoutMs: number | undefined;
  private readonly shellHeartbeatIntervalMs: number | undefined;
  private readonly eventEmitter?: EventEmitter;
  private readonly channel: string | undefined;
  private readonly jsonFd: number | undefined;
  private readonly jsonFile: string | undefined;
  private readonly jsonSchema: Record<string, unknown> | undefined;
  private readonly inputFile: string | undefined;
  private readonly plansDir: string;
  private readonly plansDirectoryConfigured: boolean;
  private readonly defaultFileEncoding: FileEncodingType | undefined;
  private readonly enableManagedAutoMemory: boolean;
  private readonly enableManagedAutoDream: boolean;
  private readonly enableTeamMemory: boolean;
  private readonly enableTeamMemorySync: boolean;
  private readonly enableStructuredMemoryRecall: boolean;
  // Latch (keyed by projectRoot) so the "team memory enabled but not shareable"
  // warning is emitted at most once per repo, even though refreshHierarchicalMemory
  // may re-run. Keyed rather than a single boolean so entering a new repo (/cd)
  // re-checks shareability instead of reusing the first repo's result.
  private readonly teamMemoryShareabilityChecked = new Set<string>();
  private enableAutoSkill: boolean;
  private readonly autoSkillConfirm: boolean;
  private readonly memoryAgentTimeoutMinutes: number | undefined;
  private readonly memoryAgentMaxTurns: number | undefined;
  private fastModel?: string;
  private advisorModel?: string;
  private readonly advisorMaxUses: number;
  private readonly advisorUsage = { calls: 0 };
  private readonly webSearchSettings?: WebSearchSettings;
  private webSearchNoticeEmitted = false;
  /**
   * Per-session web_search call count. An object that is never reassigned:
   * derived Configs (`deriveConfig` → `Object.create(base)`) must mutate the
   * same counter, and `this.count++` on a wrapper would create an own
   * property that shadows the session-global value.
   */
  private readonly webSearchSessionUsage = { calls: 0 };
  private visionModel?: string;
  private compactionModel?: string;
  private reasoningSnapshot?: ReasoningSnapshot;
  private modelPreferences?: ModelPreferences;
  private modelPreferenceDefaultEffort?: ReasoningEffort | 'none';
  private readonly workspaceModelPreferences: boolean;
  private modelPreferenceDefaults?: ModelPreferenceDefaults;
  private modelPreferenceSessionEffort?: {
    key: string;
    effort: ReasoningEffort | undefined;
  };
  private latestReasoningSnapshot?: ReasoningSnapshot;
  private imageModel?: string;
  private visionBridgeTimeoutMs: number | undefined;
  private readonly modelFallbacks: string[];
  private readonly disableAllHooks: boolean;
  private readonly stopHookBlockingCap: number;
  /** System-level hooks (always loaded regardless of trust) */
  private systemHooks?: Record<string, unknown>;
  /** User-level hooks (always loaded regardless of trust) */
  private userHooks?: Record<string, unknown>;
  /** Project-level hooks (only loaded in trusted folders) */
  private projectHooks?: Record<string, unknown>;
  /** @deprecated Legacy merged hooks field - use userHooks/projectHooks instead */
  private hooks?: Record<string, unknown>;
  private hookSystem?: HookSystem;
  private messageBus?: MessageBus;
  private readonly messageBusListeners = new Set<(bus: MessageBus) => void>();
  private readonly memoryManager: MemoryManager;
  private readonly modelChangeListeners = new Set<(model: string) => void>();
  private readonly approvalModeChangeListeners = new Set<
    (mode: ApprovalMode, prePlanMode: ApprovalMode | undefined) => void
  >();
  // True on the Config that claimed the process-global QWEN_CODE_MODEL slot
  // (first in this process); gates the global write in publishModelEnv so no
  // other instance updates it. Per-session publishing is not gated on it.
  private readonly ownsModelEnvSlot: boolean = false;
  private readonly settingsWatcher?: { stopWatching(): void };
  private readonly userSettingsPath: string;

  constructor(params: ConfigParameters) {
    this.userSettingsPath =
      params.userSettingsPath ?? Storage.getGlobalSettingsPath();
    this.executionEnvironment = params.executionEnvironment;
    if (params.executionEnvironment) {
      this.executionEnvironments = new Set([
        Promise.resolve(params.executionEnvironment),
      ]);
    }
    this.agentExecutionBackend = params.agentExecutionBackend;
    const executionFactory = params.executionEnvironmentFactory;
    this.executionEnvironmentFactory = executionFactory
      ? (config, signal) =>
          executionFactory(
            config,
            AbortSignal.any([signal, this.executionShutdown.signal]),
          )
      : undefined;
    this.sessionRuntimeBaseDir = Storage.getRuntimeBaseDir();
    this.shellExecutionSandbox = admitShellSandbox(
      params,
      this.sessionRuntimeBaseDir,
      Storage.getGlobalQwenDir(),
    );
    this.provisionalWorkspace = params.provisionalWorkspace === true;
    this.sessionId = params.sessionId ?? randomUUID();
    // Only set the global env marker once per process lifetime, so
    // throwaway Config instances (e.g. telemetry-only) don't clobber
    // the real interactive session's ID. Uses a module-level flag
    // rather than checking env existence — otherwise a nested qwen-code
    // launched from within a session would inherit the parent's ID and
    // never claim its own.
    if (!sessionEnvClaimed && process.env) {
      process.env['QWEN_CODE_SESSION_ID'] = this.sessionId;
      sessionEnvClaimed = true;
    }
    this.sessionData = params.sessionData;
    this.sessionRestoreProjectionSource = params.sessionRestoreProjectionSource;
    this.sessionExecutionEngine = params.sessionExecutionEngine;
    this.managedRuntimeEnvironmentFactory =
      params.sessionExecutionEngine === 'managed'
        ? params.managedRuntimeEnvironment
        : undefined;
    this.onManagedEngineQuarantine =
      params.sessionExecutionEngine === 'managed'
        ? params.onManagedEngineQuarantine
        : undefined;
    this.setSessionRestoreProjection(params.sessionRestoreProjection);
    // Daemon Configs use sessionIdContext and must not replace the
    // single-session CLI fallback with whichever session was created last.
    if (sessionIdContext.getStore() === undefined) {
      setDebugLogSession(this);
    }
    this.debugLogger = createDebugLogger();
    this.embeddingModel = params.embeddingModel ?? DEFAULT_QWEN_EMBEDDING_MODEL;
    this.fileSystemService = new StandardFileSystemService();
    this.sandbox = params.sandbox;
    this.targetDir = path.resolve(params.targetDir);
    this.projectMemoryBaseDir = getMemoryBaseDir(this.sessionRuntimeBaseDir);
    this.plansDirectoryConfigured = Boolean(params.plansDirectory?.trim());
    this.plansDir = Storage.getPlansDir(this.targetDir, params.plansDirectory);
    this.explicitIncludeDirectories = Array.from(
      new Set(params.includeDirectories ?? []),
    );
    this.workspaceContext = new WorkspaceContext(
      this.targetDir,
      this.explicitIncludeDirectories,
    );
    this.debugMode = params.debugMode;
    this.inputFormat = params.inputFormat ?? InputFormat.TEXT;
    const normalizedOutputFormat = normalizeConfigOutputFormat(
      params.outputFormat ?? params.output?.format,
    );
    this.outputFormat = normalizedOutputFormat ?? OutputFormat.TEXT;
    this.includePartialMessages = params.includePartialMessages ?? false;
    this.question = params.question;
    this.systemPrompt = params.systemPrompt;
    this.appendSystemPrompt = params.appendSystemPrompt;
    this.outputStyle = params.outputStyle;
    this.coreTools = params.coreTools;
    this.allowedTools = params.allowedTools;
    this.excludeTools = params.excludeTools;
    this.disabledSlashCommands = Object.freeze([
      ...(params.disabledSlashCommands ?? []),
    ]);
    this.disabledSkillNamesProvider = params.disabledSkillNamesProvider ?? null;
    this.enabledSkillNamesProvider = params.enabledSkillNamesProvider ?? null;
    this.skillSettingsListsProvider = params.skillSettingsListsProvider ?? null;
    this.terminalImageRenderSupportProvider =
      params.terminalImageRenderSupportProvider ?? null;
    this.disabledSkillLevels = new Set(params.disabledSkillLevels ?? []);
    this.customSkillDirs = Object.freeze([...(params.customSkillDirs ?? [])]);
    this.disabledTools = new Set(params.disabledTools ?? []);
    this.visibleTools = new Set(
      (params.visibleTools ?? []).filter(
        (name): name is string => typeof name === 'string',
      ),
    );
    // An explicitly empty array is preserved as an ACTIVE-but-empty
    // allowlist (defer everything); only `undefined` means "no
    // restriction". `tools.core` differs: its empty list is treated as unset.
    this.eagerTools =
      params.eagerTools === undefined
        ? undefined
        : Object.freeze(
            params.eagerTools.filter(
              (name): name is string => typeof name === 'string',
            ),
          );
    this.toolSearchThreshold =
      params.toolSearchThreshold ?? DEFAULT_TOOL_SEARCH_THRESHOLD;
    this.permissionsAllow = params.permissions?.allow || [];
    this.permissionsAsk = params.permissions?.ask || [];
    this.permissionsDeny = params.permissions?.deny || [];
    this.permissionsAutoMode = params.permissions?.autoMode ?? {};
    this.toolInvocationGuard = params.toolInvocationGuard;
    this.workflowAncestorTrustProvider = params.workflowAncestorTrustProvider;
    this.toolDiscoveryCommand = params.toolDiscoveryCommand;
    this.toolCallCommand = params.toolCallCommand;
    this.mcpServerCommand = params.mcpServerCommand;
    this.mcpServers = params.mcpServers;
    this.topTierMcpServers = params.topTierMcpServers;
    const bundledGeneratedUi = params.bundledGeneratedUi;
    if (typeof bundledGeneratedUi === 'function') {
      this.prepareBundledGeneratedUi = bundledGeneratedUi;
      this.bundledGeneratedUi = Object.freeze({ enabled: false });
    } else {
      this.bundledGeneratedUi = Object.freeze({
        ...bundledGeneratedUi,
        enabled: bundledGeneratedUi?.enabled === true,
      });
    }
    this.bundledGeneratedUiSetting = this.bundledGeneratedUi.enabled;
    this.lspEnabled = params.lsp?.enabled ?? false;
    this.lspClient = params.lspClient;
    this.allowedMcpServers = params.allowedMcpServers;
    this.cliAllowedMcpServerNames = params.cliAllowedMcpServerNames;
    this.excludedMcpServers = params.excludedMcpServers;
    this.pendingMcpServers = params.pendingMcpServers;
    this.projectHooksPendingApproval = params.projectHooksPendingApproval;
    this.projectHooksRejected = params.projectHooksRejected ?? false;
    this.projectHooksApproved = params.projectHooksApproved ?? false;
    this.projectHooksDisplayOnly = params.projectHooksDisplayOnly;
    this.projectHooksApprovalSubject = params.projectHooksApprovalSubject;
    this.projectHooksYoloExempt = params.projectHooksYoloExempt ?? false;
    const envTimeout = process.env['QWEN_CODE_MCP_TOOL_IDLE_TIMEOUT_MS'];
    const parsedEnv = envTimeout !== undefined ? Number(envTimeout) : NaN;
    this.mcpToolIdleTimeoutMs =
      params.mcpToolIdleTimeoutMs ??
      (Number.isFinite(parsedEnv) && parsedEnv >= 0 ? parsedEnv : 300000); // 5 minutes default
    this.sessionSubagents = params.sessionSubagents ?? [];
    this.sdkMode = params.sdkMode ?? false;
    this.userMemory = params.userMemory ?? '';
    this.memoryFileCount =
      params.memoryFileCount ?? params.geminiMdFileCount ?? 0;
    this.contextRuleExcludes = params.contextRuleExcludes ?? [];
    this.approvalMode = params.approvalMode ?? ApprovalMode.AUTO;
    this.accessibility = params.accessibility ?? {};
    this.showResponseTokensPerSecond =
      params.showResponseTokensPerSecond ?? false;
    this.telemetrySettings = {
      enabled: params.telemetry?.enabled ?? false,
      target: params.telemetry?.target ?? DEFAULT_TELEMETRY_TARGET,
      otlpEndpoint: params.telemetry?.otlpEndpoint,
      otlpProtocol: params.telemetry?.otlpProtocol,
      otlpTracesEndpoint: params.telemetry?.otlpTracesEndpoint,
      otlpLogsEndpoint: params.telemetry?.otlpLogsEndpoint,
      otlpMetricsEndpoint: params.telemetry?.otlpMetricsEndpoint,
      logPrompts: params.telemetry?.logPrompts ?? true,
      userId: params.telemetry?.userId?.trim() || undefined,
      includeSensitiveSpanAttributes:
        params.telemetry?.includeSensitiveSpanAttributes ?? false,
      sensitiveSpanAttributeMaxLength: resolveSensitiveSpanAttributeMaxLength(
        params.telemetry?.sensitiveSpanAttributeMaxLength,
      ),
      outfile: params.telemetry?.outfile,
      resourceAttributes: params.telemetry?.resourceAttributes,
      metrics: params.telemetry?.metrics,
      resourceAttributeWarnings: params.telemetry?.resourceAttributeWarnings,
    };
    this.telemetryInitializationDeferred =
      params.deferTelemetryInitialization ?? false;
    this.outboundCorrelationSettings = {
      propagateTraceContext:
        params.outboundCorrelation?.propagateTraceContext ?? false,
      allowDynamicHeaderValues:
        params.outboundCorrelation?.allowDynamicHeaderValues === true,
    };
    this.gitCoAuthor = {
      ...normalizeGitCoAuthor(params.gitCoAuthor),
      name: 'Qwen-Coder',
      email: 'qwen-coder@alibabacloud.com',
    };
    this.usageStatisticsEnabled = params.usageStatisticsEnabled ?? true;
    this.modelCatalogRefreshEnabled = params.modelCatalogRefreshEnabled ?? true;
    // A Managed session reads in its Runtime worker, so this process could
    // neither elide a repeated read nor prove the read an edit requires.
    this.fileReadCacheDisabled =
      params.sessionExecutionEngine === 'managed' ||
      (params.fileReadCacheDisabled ?? false);
    this.outputLanguageFilePath = params.outputLanguageFilePath;

    this.fileFiltering = {
      respectGitIgnore: params.fileFiltering?.respectGitIgnore ?? true,
      respectQwenIgnore: params.fileFiltering?.respectQwenIgnore ?? true,
      customIgnoreFiles: params.fileFiltering?.customIgnoreFiles ?? [
        ...DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES,
      ],
      enableRecursiveFileSearch:
        params.fileFiltering?.enableRecursiveFileSearch ?? true,
      enableFuzzySearch: params.fileFiltering?.enableFuzzySearch ?? true,
    };
    this.fileCheckpointingEnabled =
      params.fileCheckpointingEnabled ??
      (!params.sdkMode && (params.interactive ?? false));
    this.proxy = params.proxy;
    this.cwd = params.cwd ?? process.cwd();
    this.fileDiscoveryService = params.fileDiscoveryService ?? null;
    this.bugCommand = params.bugCommand;
    this.maxSessionTurns = validateMaxSessionTurns(params.maxSessionTurns);
    this.goalTokenBudgetGrant = normalizeGoalTokenBudget(
      params.goalTokenBudget,
    );
    if (
      params.goalTokenBudget !== undefined &&
      !isValidGoalTokenBudget(params.goalTokenBudget)
    ) {
      this.debugLogger.warn(
        `Ignoring invalid goalTokenBudget ${String(params.goalTokenBudget)}: expected a non-negative integer or -1 (no budget); using the default of ${GOAL_DEFAULT_TOKEN_BUDGET}.`,
      );
    }
    this.goalTurnBudgetGrant = normalizeGoalMaxTurns(params.goalMaxTurns);
    if (
      params.goalMaxTurns !== undefined &&
      !isValidGoalMaxTurns(params.goalMaxTurns)
    ) {
      this.debugLogger.warn(
        `Ignoring invalid goalMaxTurns ${String(params.goalMaxTurns)}: expected an integer between 1 and ${GOAL_MAX_TURNS_CAP}, or -1 for no turn ceiling; Goals will run with no turn ceiling.`,
      );
    }
    this.goalActiveTimeBudgetGrantMs = normalizeGoalMaxActiveMinutes(
      params.goalMaxActiveMinutes,
    );
    if (
      params.goalMaxActiveMinutes !== undefined &&
      !isValidGoalMaxActiveMinutes(params.goalMaxActiveMinutes)
    ) {
      this.debugLogger.warn(
        `Ignoring invalid goalMaxActiveMinutes ${String(params.goalMaxActiveMinutes)}: expected an integer between 1 and ${GOAL_MAX_ACTIVE_MINUTES_CAP}, or -1 for no time ceiling; Goals will run with no time ceiling.`,
      );
    }
    this.maxSubagentDepth = normalizeMaxSubagentDepth(params.maxSubagentDepth);
    this.maxWallTimeSeconds = params.maxWallTimeSeconds ?? -1;
    this.maxToolCalls = params.maxToolCalls ?? -1;
    const clearContextOnIdle = params.clearContextOnIdle;
    const toolResultsThresholdMinutes =
      clearContextOnIdle?.toolResultsThresholdMinutes ?? 60;
    this.clearContextOnIdle = {
      toolResultsThresholdMinutes,
      toolResultsNumToKeep: clearContextOnIdle?.toolResultsNumToKeep ?? 5,
      toolResultsTotalCharsThreshold:
        clearContextOnIdle?.toolResultsTotalCharsThreshold ??
        ((clearContextOnIdle?.toolResultsThresholdMinutes ?? 0) < 0
          ? -1
          : DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD),
    };
    this.sessionTokenLimit = params.sessionTokenLimit ?? -1;
    this.experimentalZedIntegration =
      params.experimentalZedIntegration ?? false;
    this.restoreAskUserQuestion = params.restoreAskUserQuestion === true;
    this.preserveRestorableAskUserQuestion = this.restoreAskUserQuestion;
    this.sessionWriterLeaseEnabled =
      this.experimentalZedIntegration === true &&
      params.sessionWriterLeaseEnabled === true;
    this.cronEnabled = params.cronEnabled ?? true;
    this.cronRecurringMaxAgeDays = resolveCronRecurringMaxAgeDays(
      params.cronRecurringMaxAgeDays,
    );
    this.lsToolEnabled = params.lsToolEnabled ?? false;
    this.todoWriteEnabled = params.todoWriteEnabled ?? false;
    this.agentTeamEnabled = params.agentTeamEnabled ?? false;
    // Deliberately not `?? false`: these are tri-state. Unset must stay
    // undefined so the resolver falls through to the per-surface built-in
    // default; collapsing to false here would make "not set" indistinguishable
    // from "explicitly off" and block a later per-surface default flip.
    this.unifiedAgentLoopEnabled = params.unifiedAgentLoopEnabled;
    this.eventBusAgentLoopEnabled = params.eventBusAgentLoopEnabled;
    this.modelAvailabilityTracking = params.modelAvailabilityTracking ?? false;
    this.agentCollaborationEnabled = params.agentCollaborationEnabled ?? false;
    this.artifactEnabled = params.artifactEnabled ?? true;
    this.artifactRecordingSupported = params.artifactRecordingSupported ?? true;
    this.artifactAutoOpen = params.artifactAutoOpen ?? true;
    this.artifactPublisher = params.artifactPublisher ?? 'local';
    this.artifactHost = params.artifactHost;
    this.artifactOss = params.artifactOss;
    this.omniEnabled = params.omniEnabled ?? false;
    this.omniMaxUploadFileBytes = params.omniMaxUploadFileBytes;
    this.omniMaxEstimatedTokens = params.omniMaxEstimatedTokens;
    this.omniMaxDurationSeconds = params.omniMaxDurationSeconds;
    this.omniUrlDownloadMaxFileBytes = params.omniUrlDownloadMaxFileBytes;
    this.omniUploadUrlTtlHours = params.omniUploadUrlTtlHours;
    this.omniUploadBaseUrl = params.omniUploadBaseUrl;
    this.omniUploadApiKeyEnv = params.omniUploadApiKeyEnv;
    this.omniUploadModel = params.omniUploadModel;
    this.omniPolicyTools = params.omniPolicyTools;
    this.omniFixedPolicies = params.omniFixedPolicies;
    this.omniTransportGuardPolicies = params.omniTransportGuardPolicies;
    this.omniProcessingLimits = params.omniProcessingLimits;
    this.omniQuarantineRetentionDays = params.omniQuarantineRetentionDays;
    this.omniQuarantineMaxBytes = params.omniQuarantineMaxBytes;
    this.omniStorageRetentionDays = params.omniStorageRetentionDays;
    this.omniStorageMaxTotalBytes = params.omniStorageMaxTotalBytes;
    this.omniMemory = params.omniMemory;
    this.workflowsEnabled = params.workflowsEnabled;
    this.workflowKeywordTriggerEnabled =
      params.workflowKeywordTriggerEnabled ?? true;
    this.sessionWorkflowEnabled = params.sessionWorkflowEnabled ?? false;
    this.modelProposedGoals = params.modelProposedGoals ?? 'alwaysAsk';
    this.skipWorkflowUsageWarning = params.skipWorkflowUsageWarning ?? false;
    this.workflowSizeGuideline = isWorkflowSizeGuideline(
      params.workflowSizeGuideline,
    )
      ? params.workflowSizeGuideline
      : undefined;
    // Decided once: the Workflow tool builds its description and schema from
    // it at startup, and a lock that changed under them would leave the model
    // holding a contract the tool no longer honours.
    this.workflowNameOnly =
      params.workflowNameOnly === true ||
      process.env['QWEN_CODE_WORKFLOW_NAME_ONLY'] === '1';
    this.workflowRunRegistry.setNameOnly(this.workflowNameOnly);
    this.emitToolUseSummaries = params.emitToolUseSummaries ?? true;
    this.listExtensions = params.listExtensions ?? false;
    this.overrideExtensions = params.overrideExtensions;
    this.noBrowser = params.noBrowser ?? false;
    this.folderTrustFeature = params.folderTrustFeature ?? false;
    this.folderTrust = params.folderTrust ?? false;
    this.ideMode = params.ideMode ?? false;
    this.modelProvidersConfig = params.modelProvidersConfig;
    this.modelPreferences = params.modelPreferences;
    this.workspaceModelPreferences = params.workspaceModelPreferences === true;
    this.modelPreferenceDefaultEffort =
      params.modelPreferenceDefaultEffort === 'none'
        ? 'none'
        : normalizeReasoningEffort(params.modelPreferenceDefaultEffort);
    this.providerProtocolConfig = params.providerProtocolConfig;
    this.allowedModelBaseUrls = params.allowedModelBaseUrls;
    this.qwenOAuthBuiltinsDisabled = params.qwenOAuthBuiltinsDisabled;
    this.allowedBaseUrlsWorkspaceOnly = params.allowedBaseUrlsWorkspaceOnly;
    this.env = params.env;
    this.cliVersion = params.cliVersion;

    this.chatRecordingEnabled = params.chatRecording ?? true;

    this.loadMemoryFromIncludeDirectories =
      params.loadMemoryFromIncludeDirectories ?? false;
    this.importFormat = params.importFormat ?? 'tree';
    this.chatCompression = params.chatCompression;
    this.autoCompactThreshold = params.autoCompactThreshold;
    this.interactive = params.interactive ?? false;
    this.trustedFolder = params.trustedFolder;
    this.trustFileDecisionBelowIdeRoot = params.trustFileDecisionBelowIdeRoot;
    this.maxToolCallsPerTurn = validateMaxToolCallsPerTurn(
      params.maxToolCallsPerTurn,
    );
    this.skipStartupContext = params.skipStartupContext ?? false;
    this.bareMode = params.bareMode ?? false;
    this.safeMode = params.safeMode ?? isSafeModeEnv();
    const mode =
      this.bareMode || this.safeMode
        ? 'direct'
        : (params.toolMode ?? (params.codeModeOnly ? 'code_mode' : 'direct'));
    this.toolMode =
      mode === 'code_mode' || mode === 'repl'
        ? ToolMode.CodeModeOnly
        : ToolMode.Direct;
    if (mode === 'repl') {
      this.codeModeSession = new CodeModeSession();
    }
    this.freeform =
      this.toolMode === ToolMode.CodeModeOnly && params.freeform === true;
    if (this.safeMode) {
      this.debugLogger.info(
        'Safe mode active: hooks, extensions, skills, MCP servers, context files, rules disabled',
      );
    }
    this.warnings = params.warnings ?? [];
    this.addLegacyPlanLocationWarning();
    this.allowedHttpHookUrls = params.allowedHttpHookUrls ?? [];
    this.allowPrivateNetworkHooks = params.allowPrivateNetworkHooks ?? false;
    this.onPersistPermissionRuleCallback = params.onPersistPermissionRule;

    // (web search removed)
    this.useRipgrep = params.useRipgrep ?? true;
    this.useBuiltinRipgrep = params.useBuiltinRipgrep ?? true;
    this.shouldUseNodePtyShell =
      params.shouldUseNodePtyShell ?? shouldDefaultToNodePty();
    this.preventSystemSleep = params.preventSystemSleep ?? true;
    this.skipNextSpeakerCheck = params.skipNextSpeakerCheck ?? true;
    this.shellExecutionConfig = {
      terminalWidth: params.shellExecutionConfig?.terminalWidth ?? 80,
      terminalHeight: params.shellExecutionConfig?.terminalHeight ?? 24,
      showColor: params.shellExecutionConfig?.showColor ?? false,
      pager: params.shellExecutionConfig?.pager,
      maxBufferedOutputBytes:
        params.shellExecutionConfig?.maxBufferedOutputBytes,
    };
    this.truncateToolOutputThreshold =
      params.truncateToolOutputThreshold ??
      DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD;
    // Preserve whether the raw setting was provided: Shell uses its own
    // fallback when it is absent, so producers must not pass a defaulted value.
    this.truncateToolOutputThresholdExplicit =
      params.truncateToolOutputThreshold != null;
    this.truncateToolOutputLines =
      params.truncateToolOutputLines ?? DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES;
    this.toolOutputBatchBudget =
      params.toolOutputBatchBudget ?? DEFAULT_TOOL_OUTPUT_BATCH_BUDGET;
    // Guard: nothing validates settings.json on the load path (the schema only
    // runs on the /config write path), so this is the only real gate. The value
    // reaches `AbortSignal.timeout()`, which requires an integer in [0, 2^31-1];
    // a negative or fractional value would throw RangeError or silently degrade
    // to a 1ms timeout. Unlike the vision bridge, 0 is valid here and disables
    // the timeout. Reject anything the timer can't take and fall back to the
    // built-in default.
    this.shellDefaultTimeoutMs =
      params.shellDefaultTimeoutMs !== undefined &&
      Number.isInteger(params.shellDefaultTimeoutMs) &&
      params.shellDefaultTimeoutMs >= 0 &&
      params.shellDefaultTimeoutMs <= 2_147_483_647
        ? params.shellDefaultTimeoutMs
        : undefined;
    // Same timer-safety gate as shellDefaultTimeoutMs: the value reaches
    // `setInterval`, which needs an integer in [0, 2^31-1]. 0 is valid and
    // disables heartbeats.
    this.shellHeartbeatIntervalMs =
      params.shellHeartbeatIntervalMs !== undefined &&
      Number.isInteger(params.shellHeartbeatIntervalMs) &&
      params.shellHeartbeatIntervalMs >= 0 &&
      params.shellHeartbeatIntervalMs <= 2_147_483_647
        ? params.shellHeartbeatIntervalMs
        : undefined;
    this.channel = params.channel;
    this.jsonFd = params.jsonFd;
    this.jsonFile = params.jsonFile;
    this.jsonSchema = params.jsonSchema;
    this.inputFile = params.inputFile;
    this.defaultFileEncoding = params.defaultFileEncoding;
    this.storage = new Storage(this.targetDir, this.sessionRuntimeBaseDir);
    // Publish the project dir a subprocess needs to find this session's harness
    // records. It is derived from the session's *launch* cwd, so a subprocess
    // that has `cd`-ed elsewhere — which the /review skill explicitly does, into
    // a PR worktree — cannot recompute it from `process.cwd()`; it would land on
    // a directory that never existed.
    //
    // Registered per session, not claimed in one process-global slot. In daemon
    // mode one process serves many sessions: a single slot would hold whichever
    // booted first, and every later session would hand its subprocesses another
    // session's directory. The env var is still set for the single-session CLI,
    // where it is the only consumer and there is nothing to collide with.
    if (!projectDirEnvClaimed && process.env) {
      process.env['QWEN_CODE_PROJECT_DIR'] = this.storage.getProjectDir();
      projectDirEnvClaimed = true;
    }
    this.inputFormat = params.inputFormat ?? InputFormat.TEXT;
    this.fileExclusions = new FileExclusions(this);
    this.eventEmitter = params.eventEmitter;
    this.arenaAgentClient = ArenaAgentClient.create();
    this.agentsSettings = params.agents ?? {};
    this.backgroundTaskRegistry = new BackgroundTaskRegistry({
      ...(this.agentsSettings.maxParallelAgents !== undefined
        ? {
            maxConcurrentBackgroundAgents:
              this.agentsSettings.maxParallelAgents,
          }
        : {}),
      ...(this.agentsSettings.maxParallelAgentsByModel !== undefined
        ? {
            maxConcurrentBackgroundAgentsByModel:
              this.agentsSettings.maxParallelAgentsByModel,
          }
        : {}),
    });
    this.worktreeSettings = params.worktree ?? {};
    if (params.contextFileName) {
      setMemoryFilename(params.contextFileName);
    }

    // Create ModelsConfig for centralized model management
    // Prefer params.authType over generationConfig.authType because:
    // - params.authType preserves undefined (user hasn't selected yet)
    // - generationConfig.authType may have a default value from resolvers
    this.initialAuthType = params.authType ?? params.generationConfig?.authType;
    this.modelsConfig = new ModelsConfig({
      initialAuthType: this.initialAuthType,
      modelProvidersConfig: this.modelProvidersConfig,
      providerProtocolConfig: this.providerProtocolConfig,
      allowedModelBaseUrls: this.allowedModelBaseUrls,
      qwenOAuthBuiltinsDisabled: this.qwenOAuthBuiltinsDisabled,
      allowedBaseUrlsWorkspaceOnly: this.allowedBaseUrlsWorkspaceOnly,
      env: this.env,
      generationConfig: {
        model: params.model,
        ...(params.generationConfig || {}),
        baseUrl: params.generationConfig?.baseUrl,
      },
      generationConfigSources: params.generationConfigSources,
      initialRegistryBaseUrl: params.initialModelRegistryBaseUrl,
      onModelChange: this.handleModelChange.bind(this),
    });
    this.initialResolvedAuthType = this.modelsConfig.getCurrentAuthType();

    // Publish the active model id for shell subprocesses. Every Config
    // publishes its own session's model — publishModelEnv registers it per
    // session, like the project dir above, so daemon-mode subprocesses read
    // theirs, not the first session's. The process-global slot is claimed
    // first-writer-wins, as QWEN_CODE_SESSION_ID is, so a throwaway Config
    // never clobbers the live session's global value. Done here rather than
    // alongside the session ID because the value comes from the ModelsConfig
    // just constructed.
    if (!modelEnvClaimed && process.env) {
      modelEnvClaimed = true;
      this.ownsModelEnvSlot = true;
    }
    this.publishModelEnv();

    if (
      this.telemetrySettings.enabled &&
      !this.telemetryInitializationDeferred
    ) {
      // Fire-and-forget: the SDK module loads asynchronously (issue #4748),
      // and spans/logs emitted before it settles are dropped by the
      // isTelemetrySdkInitialized() gates — same as the deferred TUI path.
      // Promise.resolve guards against auto-mocked initializeTelemetry
      // returning undefined in tests.
      void Promise.resolve(initializeTelemetry(this)).catch((error) => {
        this.debugLogger.error('Failed to initialize telemetry:', error);
      });
    }

    const proxyUrl = this.getProxy();
    if (proxyUrl && (params.installProxyDispatcher ?? true)) {
      // Use EnvHttpProxyAgent (not a bare ProxyAgent) so `NO_PROXY` is
      // honored. A bare ProxyAgent tunnels EVERY request — including local
      // MCP servers reached over `http://localhost:...` — through the proxy,
      // which typically can't route back to localhost and fails with an
      // opaque `fetch failed`. EnvHttpProxyAgent connects hosts listed in
      // `NO_PROXY` (e.g. `localhost,127.0.0.1`) directly while still proxying
      // everything else (LLM API calls, remote MCP). The explicit
      // `--proxy` / `settings.proxy` value (resolved by `getProxy()`)
      // overrides env `http(s)_proxy`; `NO_PROXY` continues to come from the
      // environment. See issue #3696 (local MCP + corporate proxy).
      //
      // undici loads behind a dynamic import to keep it out of the eager
      // startup closure (issue #7264); initialize() awaits this promise so
      // the dispatcher is installed before any network activity.
      this.proxyDispatcherReady = loadUndici()
        .then(({ EnvHttpProxyAgent, setGlobalDispatcher }) => {
          setGlobalDispatcher(
            new EnvHttpProxyAgent({
              httpProxy: proxyUrl,
              httpsProxy: proxyUrl,
            }),
          );
          // Paths that pin their own dispatcher off the global one (the MCP
          // streamable HTTP fetch) read the explicit proxy back from here
          // (#7195).
          setResolvedProxyUrlForRuntimeFetch(proxyUrl);
        })
        .catch((error) => {
          // Redact before logging: the error can embed the proxy URL with
          // credentials. Rethrow so initialize() fails loudly, matching the
          // old synchronous constructor behavior.
          this.debugLogger.error(
            'Failed to install proxy dispatcher:',
            redactProxyError(error),
          );
          throw error;
        });
      // Swallow an early rejection so it cannot become an unhandledRejection
      // before initialize() awaits (and surfaces) the stored promise.
      this.proxyDispatcherReady.catch(() => {});
    }
    this.llmClient = new LlmClient(this);
    this.chatRecordingService = this.chatRecordingEnabled
      ? this.createChatRecordingService()
      : undefined;
    if (
      !this.sessionRestoreProjectionSource ||
      this.sessionRestoreRuntime ||
      !this.sessionWriterLeaseEnabled
    ) {
      this.initializeGoalRuntime(
        this.sessionRestoreRuntime?.goalRecords ??
          this.sessionData?.conversation.messages,
        this.sessionRestoreRuntime,
      );
    }
    this.extensionManager = new ExtensionManager({
      workspaceDir: this.targetDir,
      enabledExtensionOverrides: this.overrideExtensions,
      isWorkspaceTrusted: this.isTrustedFolder(),
      locale: params.locale,
      usageStatisticsEnabled: this.usageStatisticsEnabled,
      proxy: this.proxy,
    });
    this.enableManagedAutoMemory = params.enableManagedAutoMemory ?? true;
    this.enableManagedAutoDream = params.enableManagedAutoDream ?? true;
    this.enableTeamMemory = params.enableTeamMemory ?? false;
    this.enableTeamMemorySync = params.enableTeamMemorySync ?? false;
    this.enableStructuredMemoryRecall =
      params.enableStructuredMemoryRecall ?? false;
    this.enableAutoSkill = params.enableAutoSkill ?? false;
    this.autoSkillConfirm = params.autoSkillConfirm ?? true;
    // Clamp: schema validation only runs on interactive edit paths, so a
    // negative value in settings.json would otherwise reach the agent runtime
    // and make every memory agent time out immediately.
    this.memoryAgentTimeoutMinutes =
      params.memoryAgentTimeoutMinutes !== undefined &&
      params.memoryAgentTimeoutMinutes >= 0
        ? params.memoryAgentTimeoutMinutes
        : undefined;
    this.memoryAgentMaxTurns =
      params.memoryAgentMaxTurns !== undefined &&
      Number.isInteger(params.memoryAgentMaxTurns) &&
      params.memoryAgentMaxTurns >= 0
        ? params.memoryAgentMaxTurns
        : undefined;
    this.fastModel = params.fastModel || undefined;
    this.advisorModel = normalizeAdvisorModel(params.advisorModel);
    // Nothing validates settings.json on the load path, so a hand-edited
    // -1, 1.5 or "5" reaches this constructor. Fall back to the default
    // (unlimited) like the neighbouring numeric settings instead of refusing
    // to start; the CLI surfaces a settings warning for the ignored value.
    this.advisorMaxUses = isValidAdvisorMaxUses(params.advisorMaxUses)
      ? params.advisorMaxUses
      : 0;
    this.webSearchSettings = params.webSearch;
    this.visionModel = params.visionModel || undefined;
    this.compactionModel = params.compactionModel || undefined;
    this.imageModel = params.imageModel || undefined;
    // Guard: nothing validates settings.json on the load path, so this is the
    // only real gate. `AbortSignal.timeout()` requires an integer in
    // [0, 2^31-1] — a fractional or out-of-range value (which the number-typed
    // schema still accepts via /config) would throw RangeError or silently
    // degrade to a 1ms timeout, killing every bridge turn. Reject anything the
    // timer can't take and fall back to the built-in default.
    this.visionBridgeTimeoutMs = normalizeVisionBridgeTimeoutMs(
      params.visionBridgeTimeoutMs,
    );
    this.modelFallbacks = normalizeModelFallbacks(params.modelFallbacks);
    this.disableAllHooks = params.disableAllHooks ?? false;
    this.stopHookBlockingCap = resolveStopHookBlockingCap(
      params.stopHookBlockingCap,
    );
    // Store system, user and project hooks separately for proper source
    // attribution
    this.systemHooks = params.systemHooks;
    this.userHooks = params.userHooks;
    this.projectHooks = params.projectHooks;
    // Legacy: merged hooks, read only if no per-scope hooks are provided
    this.hooks = params.hooks;
    this.settingsWatcher = params.settingsWatcher;
    this.memoryManager = new MemoryManager();
    if (params.workflowMode !== undefined) {
      this.stageInitialWorkflowMode(params.workflowMode);
    }
  }

  /**
   * Must only be called once, throws if called again after the first call
   * settled. Callers arriving while the first call is still in flight join
   * that flight instead of throwing; a joining caller's options are ignored
   * — the first caller's options win. Later callers retain a failed flight's
   * original rejection.
   * @param options Optional initialization options including sendSdkMcpMessage callback
   */
  async initialize(options?: ConfigInitializeOptions): Promise<void> {
    if (this.executionEnvironment) {
      options = {
        ...options,
        skipHooks: true,
        skipMcpDiscovery: true,
        skipSkillManager: true,
        skipFileCheckpointing: true,
      };
    }
    // MCP servers run in the host process; a Managed session has none.
    if (this.sessionExecutionEngine === 'managed') {
      options = { ...options, skipMcpDiscovery: true };
    }
    if (isDerivedConfig(this)) {
      throw new Error('Derived Configs cannot be initialized');
    }
    if (this.initialized) {
      // Joining the in-flight run matters: callers that swallow the old
      // throw (the OpenTUI submit path, slash-command loading) proceeded on
      // a config whose chat had not started yet, and the first prompt died
      // with "Chat not initialized" (#11002).
      if (!this.initializationSettled) {
        // A joining caller's options cannot be honored, so an already-aborted
        // signal must fail fast instead of blocking on the foreign flight.
        options?.signal?.throwIfAborted();
        this.debugLogger.debug(
          'Config.initialize() called while initialization is in flight; joining the existing run',
        );
        await this.initializationPromise;
        return;
      }
      await this.initializationPromise;
      throw Error('Config was already initialized');
    }
    if (this.shutdownRequested) {
      throw Error('Config is shutting down');
    }
    options?.signal?.throwIfAborted();
    this.initialized = true;
    const initialization = this.initializeOnce(options);
    this.initializationPromise = initialization;
    try {
      await initialization;
      this.initializationSucceeded = true;
    } finally {
      this.initializationSettled = true;
    }
  }

  /**
   * Completes the cwd-sensitive half of a host-managed provisional bootstrap.
   * Calls are one-flight and a failed activation stays failed; callers must
   * discard the partially activated session instead of retrying individual
   * initialization steps.
   */
  async activateProvisionalWorkspace(): Promise<void> {
    if (!this.provisionalWorkspace || this.provisionalWorkspaceActivated) {
      return;
    }
    if (this.provisionalWorkspaceActivation) {
      return this.provisionalWorkspaceActivation;
    }
    const activation = (async () => {
      this.getFileService();
      await this.llmClient.initialize();
      await this.toolRegistry.warmAll({ strict: true });
      await this.initializeOmniPolicies();
      logStartSession(this, new StartSessionEvent(this));
      this.provisionalWorkspaceActivated = true;
    })();
    this.provisionalWorkspaceActivation = activation;
    return activation;
  }

  private async initializeOmniPolicies(): Promise<void> {
    // Normalize the omni fixed-policy configuration now that the tool
    // registry can resolve policy-tool references. A violation throws
    // OmniPolicyConfigError and aborts startup — a mis-configured
    // transport guard must never degrade into sending over-limit media.
    if (this.isOmniEnabled()) {
      const { normalizeOmniProcessingConfig } = await import(
        '../omni/policy/config.js'
      );
      this.omniProcessingConfig = normalizeOmniProcessingConfig(
        {
          fixedPolicies: this.omniFixedPolicies,
          transportGuardPolicies: this.omniTransportGuardPolicies,
          limits: this.omniProcessingLimits,
          policyTools: this.omniPolicyTools,
          maxUploadFileBytes: this.omniMaxUploadFileBytes,
          maxEstimatedTokens: this.omniMaxEstimatedTokens,
          urlTtlHours: this.omniUploadUrlTtlHours,
        },
        this.toolRegistry,
      );

      // Same stance for `omni.memory`: normalized once (idempotent —
      // createToolRegistry already ran it to gate the recall tool's
      // registration on `recall.mode`); an invalid memory configuration
      // (bad budgets, unknown recall mode) throws OmniMemoryConfigError
      // and aborts startup.
      await this.ensureOmniMemoryConfig();
    }
  }

  isProvisionalWorkspace(): boolean {
    return this.provisionalWorkspace;
  }

  private async initializeOnce(
    options?: ConfigInitializeOptions,
  ): Promise<void> {
    const ripgrepAbort = new AbortController();
    let ripgrepAvailability: Promise<boolean> | undefined;
    try {
      if (this.shellExecutionSandbox)
        this.shellExecutionSandbox = await probeShellSandbox(
          this.shellExecutionSandbox,
          options?.signal,
        );
      const activation = this.activateChatRecording();
      this.sessionWriterActivationPromise = activation;
      try {
        await activation;
      } finally {
        if (this.sessionWriterActivationPromise === activation) {
          this.sessionWriterActivationPromise = undefined;
        }
      }
      options?.signal?.throwIfAborted();
      this.workflowModeContext.restore(
        this.isWorkflowModeSupported()
          ? this.chatRecordingService?.getSessionWorkflowMode()
          : undefined,
      );
      await this.bindSessionExecutionEngine();
      // Overlap ACP's binary health check with resource I/O in this request.
      if (
        this.getExperimentalZedIntegration() &&
        this.getUseRipgrep() &&
        this.sessionExecutionEngine !== 'managed' &&
        !this.getExecutionEnvironment() &&
        !this.shellExecutionSandbox &&
        !this.getBareMode()
      ) {
        ripgrepAvailability = canUseRipgrep(
          this.getUseBuiltinRipgrep(),
          AbortSignal.any([
            ripgrepAbort.signal,
            this.executionShutdown.signal,
            ...(options?.signal ? [options.signal] : []),
          ]),
        );
        void ripgrepAvailability.catch(() => undefined);
      }
      registerSessionProjectDir(this.sessionId, this.storage.getProjectDir());
      this.sessionProjectDirRegistered = true;
      await this.initializeInternal(options, ripgrepAvailability);
      this.workflowModeReady = true;
      if (this.initialWorkflowMode !== undefined) {
        const enabled = this.initialWorkflowMode;
        this.initialWorkflowMode = undefined;
        await this.setWorkflowMode(enabled);
      }
      this.refreshWorkflowMode();
    } catch (error) {
      this.clearSessionRestoreProjection();
      if (this.sessionProjectDirRegistered) {
        unregisterSessionProjectDir(this.sessionId);
        this.sessionProjectDirRegistered = false;
      }
      try {
        await this.closeSessionWriter();
      } catch (closeError) {
        if (
          options?.signal?.aborted &&
          containsErrorByIdentity(error, options.signal.reason)
        ) {
          this.debugLogger.warn(
            'Chat recording close failed after initialization was aborted:',
            closeError,
          );
          options.signal.throwIfAborted();
        }
        if (containsErrorByIdentity(error, closeError)) {
          throw error;
        }
        throw new SessionWriterUnavailableError({
          cause: new AggregateError(
            [error, closeError],
            'Chat recording close failed during failed initialization',
          ),
        });
      }
      throw error;
    } finally {
      ripgrepAbort.abort();
      await ripgrepAvailability?.catch(() => undefined);
    }
  }

  /**
   * Runs after the writer can take records and before any initialization side
   * effect. A restore is checked against the owner read from its own snapshot;
   * without chat recording there is no durable session to own.
   */
  private async bindSessionExecutionEngine(): Promise<void> {
    const engine = this.sessionExecutionEngine;
    if (engine === undefined) return;
    if (this.sessionRestoreProjectionSource || this.sessionData) {
      assertSessionExecutionEngine(
        this.pendingSessionRestoreProjection?.executionEngine,
        this.sessionId,
        engine,
      );
      return;
    }
    // A Managed Session log records its owner itself, before its header.
    if (this.managedSession) return;
    await this.chatRecordingService?.recordExecutionEngine(engine);
  }

  private async initializeInternal(
    options?: ConfigInitializeOptions,
    ripgrepAvailability?: Promise<boolean>,
  ): Promise<void> {
    this.debugLogger.info('Config initialization started');
    await this.proxyDispatcherReady;
    if (this.modelCatalogRefreshEnabled && this.usageStatisticsEnabled) {
      void refreshModelCatalog();
    }
    options?.signal?.throwIfAborted();
    // Omni multimodal support declares ffmpeg/ffprobe as hard runtime
    // prerequisites: fail fast at startup with an actionable message
    // instead of erroring midway through the first video interaction.
    if (this.isOmniEnabled()) {
      const { normalizeDedicatedOmniUploadConfig } = await import(
        '../omni/upload-config.js'
      );
      this.omniUploadConfig = normalizeDedicatedOmniUploadConfig({
        baseUrl: this.omniUploadBaseUrl,
        apiKeyEnv: this.omniUploadApiKeyEnv,
        model: this.omniUploadModel,
      });
      const { assertOmniRuntimeDependencies } = await import(
        '../omni/ffmpeg.js'
      );
      await assertOmniRuntimeDependencies();
    }

    if (options?.skipFileCheckpointing === true || this.shellExecutionSandbox) {
      this.fileCheckpointingEnabled = false;
      this.fileHistoryService = undefined;
    }

    // A managed provisional Config is still rooted at the shared ownership
    // directory here. Its first cwd-sensitive service is created only after
    // the daemon binds the exact private child.
    if (!this.provisionalWorkspace) {
      this.getFileService();
    }
    this.promptRegistry = new PromptRegistry();
    this.resourceRegistry = new ResourceRegistry();
    this.extensionManager.setConfig(this);
    const explicitExtensionNames = this.isSafeMode()
      ? []
      : (this.overrideExtensions ?? []).filter(
          (n) => n.trim() !== '' && n.toLowerCase() !== 'none',
        );
    // Load before any startup consumer so they share the same extension cache.
    recordStartupEvent('config_initialize_extensions_initial_start');
    if (
      !this.executionEnvironment &&
      !this.shellExecutionSandbox &&
      !this.isSafeMode() &&
      !this.getBareMode()
    ) {
      await this.extensionManager.refreshCache();
    } else if (
      !this.executionEnvironment &&
      !this.shellExecutionSandbox &&
      !this.isSafeMode() &&
      explicitExtensionNames.length > 0
    ) {
      await this.extensionManager.refreshCache({
        names: explicitExtensionNames,
      });
    }
    recordStartupEvent('config_initialize_extensions_initial_end');
    options?.signal?.throwIfAborted();
    this.debugLogger.debug('Extension manager initialized');

    // Bare mode and read-only replay helpers skip all hook loading and execution.
    recordStartupEvent('config_initialize_hooks_start');
    if (
      !this.shellExecutionSandbox &&
      (options?.managedHookDispatcher ||
        (!options?.skipHooks && !this.getDisableAllHooks()))
    ) {
      this.hookSystem = new HookSystem(this, options?.managedHookDispatcher);
      await this.hookSystem.initialize({
        skipFileWatching: options?.skipFileWatching,
      });
      this.debugLogger.debug('Hook system initialized');

      // Initialize MessageBus for hook execution
      this.messageBus = new MessageBus();

      // Subscribe to HOOK_EXECUTION_REQUEST to execute hooks
      this.messageBus.subscribe<HookExecutionRequest>(
        MessageBusType.HOOK_EXECUTION_REQUEST,
        async (request: HookExecutionRequest) => {
          try {
            const hookSystem = this.hookSystem;
            if (!hookSystem) {
              this.messageBus?.publish({
                type: MessageBusType.HOOK_EXECUTION_RESPONSE,
                correlationId: request.correlationId,
                success: false,
                error: new Error('Hook system not initialized'),
              } as HookExecutionResponse);
              return;
            }

            // Check if request was aborted
            if (request.signal?.aborted) {
              this.messageBus?.publish({
                type: MessageBusType.HOOK_EXECUTION_RESPONSE,
                correlationId: request.correlationId,
                success: false,
                error: new Error('Hook execution cancelled (aborted)'),
              } as HookExecutionResponse);
              return;
            }

            assertHookExecutionOwner(
              request.owner,
              hookSystem.runtimeId,
              this.getSessionId(),
            );
            await runWithHookExecutionOwner(request.owner, async () => {
              // Execute the appropriate hook based on eventName
              let result;
              let stopHookCount: number | undefined;
              const input = request.input || {};
              const signal = request.signal;
              switch (request.eventName) {
                case 'UserPromptSubmit':
                  result = await hookSystem.fireUserPromptSubmitEvent(
                    (input['prompt'] as string) || '',
                    signal,
                    typeof input['submitted_prompt'] === 'string' &&
                      input['submitted_prompt'].trim().length > 0
                      ? input['submitted_prompt']
                      : undefined,
                    input['source'] as UserPromptSource | undefined,
                  );
                  break;
                case 'UserPromptExpansion':
                  result = await hookSystem.fireUserPromptExpansionEvent(
                    (input['command_name'] as string) || '',
                    (input['command_args'] as string) || '',
                    (input['prompt'] as string) || '',
                    signal,
                  );
                  break;
                case 'FileChanged': {
                  const filePath = input['file_path'];
                  const event = input['event'];
                  if (
                    typeof filePath !== 'string' ||
                    !path.isAbsolute(filePath) ||
                    (event !== 'add' &&
                      event !== 'change' &&
                      event !== 'unlink')
                  ) {
                    throw new Error('Invalid FileChanged hook input');
                  }
                  const changed = await hookSystem.fireFileChangedEvent(
                    filePath,
                    event,
                    signal,
                  );
                  result = changed.finalOutput
                    ? createHookOutput('FileChanged', changed.finalOutput)
                    : undefined;
                  break;
                }
                case 'Stop': {
                  // Extract context usage data from input with runtime validation
                  const contextUsageData = buildContextUsage(
                    input['context_limit'] as number | undefined,
                    (input['input_tokens'] as number | undefined) ?? 0,
                  );

                  const stopResult = await hookSystem.fireStopEvent(
                    (input['stop_hook_active'] as boolean) || false,
                    (input['last_assistant_message'] as string) || '',
                    contextUsageData,
                    signal,
                  );
                  result = stopResult.finalOutput
                    ? createHookOutput('Stop', stopResult.finalOutput)
                    : undefined;
                  stopHookCount = stopResult.allOutputs.length;
                  break;
                }
                case 'MessageDisplay': {
                  const messageDisplayResult =
                    await hookSystem.fireMessageDisplayEvent(
                      (input['message_id'] as string) || '',
                      (input['displayed_text'] as string) || '',
                      (input['is_final'] as boolean) || false,
                      signal,
                    );
                  result = messageDisplayResult.finalOutput
                    ? createHookOutput(
                        'MessageDisplay',
                        messageDisplayResult.finalOutput,
                      )
                    : undefined;
                  break;
                }
                case 'PreToolUse': {
                  result = await hookSystem.firePreToolUseEvent(
                    (input['tool_name'] as string) || '',
                    (input['tool_input'] as Record<string, unknown>) || {},
                    (input['tool_use_id'] as string) || '',
                    (input['permission_mode'] as PermissionMode | undefined) ??
                      PermissionMode.Default,
                    signal,
                    (input['tool_call_id'] as string) || undefined,
                    request.registerTimeoutOutput,
                  );
                  break;
                }
                case 'PostToolUse':
                  result = await hookSystem.firePostToolUseEvent(
                    (input['tool_name'] as string) || '',
                    (input['tool_input'] as Record<string, unknown>) || {},
                    (input['tool_response'] as Record<string, unknown>) || {},
                    (input['tool_use_id'] as string) || '',
                    (input['permission_mode'] as PermissionMode) || 'default',
                    signal,
                    (input['tool_call_id'] as string) || undefined,
                    typeof input['duration_ms'] === 'number'
                      ? input['duration_ms']
                      : undefined,
                  );
                  break;
                case 'PostToolUseFailure':
                  result = await hookSystem.firePostToolUseFailureEvent(
                    (input['tool_use_id'] as string) || '',
                    (input['tool_name'] as string) || '',
                    (input['tool_input'] as Record<string, unknown>) || {},
                    (input['error'] as string) || '',
                    input['is_interrupt'] as boolean | undefined,
                    (input['permission_mode'] as PermissionMode) || 'default',
                    signal,
                    (input['tool_call_id'] as string) || undefined,
                    typeof input['duration_ms'] === 'number'
                      ? input['duration_ms']
                      : undefined,
                  );
                  break;
                case 'PostToolBatch':
                  result = await hookSystem.firePostToolBatchEvent(
                    (input['tool_calls'] as PostToolBatchToolCall[]) || [],
                    (input['permission_mode'] as PermissionMode) || 'default',
                    signal,
                  );
                  break;
                case 'Notification':
                  result = await hookSystem.fireNotificationEvent(
                    (input['message'] as string) || '',
                    (input['notification_type'] as NotificationType) ||
                      'permission_prompt',
                    (input['title'] as string) || undefined,
                    signal,
                  );
                  break;
                case 'PermissionRequest':
                  result = await hookSystem.firePermissionRequestEvent(
                    (input['tool_name'] as string) || '',
                    (input['tool_input'] as Record<string, unknown>) || {},
                    (input['permission_mode'] as PermissionMode) ||
                      PermissionMode.Default,
                    (input['permission_suggestions'] as
                      | PermissionSuggestion[]
                      | undefined) || undefined,
                    signal,
                    request.registerTimeoutOutput,
                  );
                  break;
                case 'PermissionDenied':
                  result = await hookSystem.firePermissionDeniedEvent(
                    (input['tool_name'] as string) || '',
                    (input['tool_input'] as Record<string, unknown>) || {},
                    (input['tool_use_id'] as string) || '',
                    (input['reason'] as PermissionDeniedReason) ||
                      'classifier_blocked',
                    signal,
                    (input['tool_call_id'] as string) || undefined,
                  );
                  break;
                case 'SubagentStart':
                  result = await hookSystem.fireSubagentStartEvent(
                    (input['agent_id'] as string) || '',
                    (input['agent_type'] as string) || '',
                    (input['permission_mode'] as PermissionMode) ||
                      PermissionMode.Default,
                    signal,
                  );
                  break;
                case 'SubagentStop':
                  result = await hookSystem.fireSubagentStopEvent(
                    (input['agent_id'] as string) || '',
                    (input['agent_type'] as string) || '',
                    (input['agent_transcript_path'] as string) || '',
                    (input['last_assistant_message'] as string) || '',
                    (input['stop_hook_active'] as boolean) || false,
                    (input['permission_mode'] as PermissionMode) ||
                      PermissionMode.Default,
                    signal,
                  );
                  break;
                case 'SessionStart':
                  result = await hookSystem.fireSessionStartEvent(
                    input['source'] as SessionStartSource,
                    (input['model'] as string) || '',
                    (input['permission_mode'] as PermissionMode) || undefined,
                    input['agent_type'] as AgentType | undefined,
                    signal,
                  );
                  break;
                case 'SessionEnd':
                  result = await hookSystem.fireSessionEndEvent(
                    input['reason'] as SessionEndReason,
                    signal,
                  );
                  break;
                case 'SessionDelete':
                  result = await hookSystem.fireSessionDeleteEvent(
                    (input['deleted_session_id'] as string) || '',
                    signal,
                  );
                  break;
                case 'PreCompact':
                  result = await hookSystem.firePreCompactEvent(
                    input['trigger'] as PreCompactTrigger,
                    (input['custom_instructions'] as string) || '',
                    signal,
                  );
                  break;
                case 'PostCompact':
                  result = await hookSystem.firePostCompactEvent(
                    input['trigger'] as PostCompactTrigger,
                    (input['compact_summary'] as string) || '',
                    signal,
                  );
                  break;
                case 'InstructionsLoaded':
                  result = await hookSystem.fireInstructionsLoadedEvent(
                    (input['file_path'] as string) || '',
                    input['memory_type'] as InstructionMemoryType,
                    input['load_reason'] as InstructionLoadReason,
                    {
                      triggerFilePath: input['trigger_file_path'] as
                        | string
                        | undefined,
                      parentFilePath: input['parent_file_path'] as
                        | string
                        | undefined,
                    },
                    signal,
                  );
                  break;
                // These three return the aggregated result, and the bus replies
                // with its final output as is. For TodoCreated and TodoCompleted
                // that is what direct callers read (todoWrite checks
                // `finalOutput.decision`). StopFailure is fire-and-forget: the
                // aggregator hard-codes its `finalOutput` to undefined and every
                // direct caller detaches without reading the result, so its arm
                // always replies with no output and awaits only so the hooks run.
                // Stop and MessageDisplay instead wrap theirs with
                // createHookOutput.
                case 'StopFailure':
                  result = (
                    await hookSystem.fireStopFailureEvent(
                      input['error'] as StopFailureErrorType,
                      input['error_details'] as string | undefined,
                      input['last_assistant_message'] as string | undefined,
                      signal,
                    )
                  ).finalOutput;
                  break;
                case 'TodoCreated':
                  result = (
                    await hookSystem.fireTodoCreatedEvent(
                      (input['todo_id'] as string) || '',
                      (input['todo_content'] as string) || '',
                      input['todo_status'] as TodoStatus,
                      (input['all_todos'] as TodoItem[]) || [],
                      input['phase'] as HookPhase,
                      signal,
                    )
                  ).finalOutput;
                  break;
                case 'TodoCompleted':
                  result = (
                    await hookSystem.fireTodoCompletedEvent(
                      (input['todo_id'] as string) || '',
                      (input['todo_content'] as string) || '',
                      input['previous_status'] as 'pending' | 'in_progress',
                      (input['all_todos'] as TodoItem[]) || [],
                      input['phase'] as HookPhase,
                      signal,
                    )
                  ).finalOutput;
                  break;
                default:
                  this.debugLogger.warn(
                    `Unknown hook event: ${request.eventName}`,
                  );
                  result = undefined;
              }

              // Send response
              this.messageBus?.publish({
                type: MessageBusType.HOOK_EXECUTION_RESPONSE,
                correlationId: request.correlationId,
                success: true,
                output: result,
                // Include stop hook count for Stop events
                stopHookCount,
              } as HookExecutionResponse);
            });
          } catch (error) {
            this.debugLogger.warn(`Hook execution failed: ${error}`);
            this.messageBus?.publish({
              type: MessageBusType.HOOK_EXECUTION_RESPONSE,
              correlationId: request.correlationId,
              success: false,
              error: error instanceof Error ? error : new Error(String(error)),
            } as HookExecutionResponse);
          }
        },
      );

      // Announce only now that the HOOK_EXECUTION_REQUEST subscription is in
      // place: an observer that receives a bus must be able to run hooks on it.
      this.announceMessageBus(this.messageBus);
      this.debugLogger.debug('MessageBus initialized with hook subscription');
    } else {
      this.debugLogger.debug('Hook system disabled, skipping initialization');
    }
    recordStartupEvent('config_initialize_hooks_end');
    options?.signal?.throwIfAborted();

    this.subagentManager = new SubagentManager(this);
    this.initializeBundledGeneratedUi(options);
    recordStartupEvent('config_initialize_skills_start');
    if (!options?.skipSkillManager) {
      if (
        !this.provisionalWorkspace &&
        this.getAutoSkillEnabled() &&
        this.isTrustedFolder()
      ) {
        try {
          const curatorResult = await maybeRunAutoSkillCurator(
            this.getProjectRoot(),
          );
          if (curatorResult.status === 'ran') {
            this.debugLogger.debug(
              `Auto-skill curator checked ${curatorResult.result.checked} skill(s) and archived ${curatorResult.result.archived.length}.`,
            );
          }
        } catch (error) {
          this.debugLogger.warn(
            `Auto-skill curator skipped: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      this.skillManager = new SkillManager(this);
      if (
        this.shellExecutionSandbox ||
        this.getBareMode() ||
        this.isSafeMode()
      ) {
        await this.skillManager.refreshCache();
      } else {
        await this.skillManager.startWatching();
      }
      this.debugLogger.debug('Skill manager initialized');
      if (this.skillSettingsListsProvider) {
        try {
          const lists = this.skillSettingsListsProvider();
          const skills = await this.skillManager.listSkills();
          const extensionIdByName = new Map(
            this.getExtensions().map((extension) => [
              extension.name,
              extension.id,
            ]),
          );
          const defaultOffNames = new Set<string>();
          for (const skill of skills) {
            const extensionId = skill.extensionName
              ? extensionIdByName.get(skill.extensionName)
              : undefined;
            if (skill.level !== 'extension' || !extensionId) continue;
            const state = this.extensionManager.getExtensionSkillState(
              extensionId,
              authoredSkillName(skill),
            );
            if (state.defaultEnabled === false && !state.workspaceEnabled) {
              defaultOffNames.add(skill.name.trim().toLowerCase());
            }
          }
          this.warnings.push(
            ...bareEnabledGrantWarnings(lists, skills, defaultOffNames),
            ...bareDisablementBlocksQualifiedGrantWarnings(
              lists,
              this.getDisabledSkillNames(),
              skills,
            ),
          );
        } catch (error) {
          this.debugLogger.warn(
            `Skill settings migration warning skipped: ${getErrorMessage(error)}`,
          );
        }
      }
    } else {
      this.skillManager = null;
      this.debugLogger.debug('Skill manager skipped');
    }
    recordStartupEvent('config_initialize_skills_end');
    options?.signal?.throwIfAborted();

    this.memoryPressureConfig = loadMemoryPressureConfig();
    this.memoryPressureMonitor = new MemoryPressureMonitor(
      this,
      this.memoryPressureConfig,
    );

    this.permissionManager = new PermissionManager(this);
    this.permissionManager.initialize();
    this.debugLogger.debug('Permission manager initialized');

    // Load session subagents if they were provided before initialization
    if (this.sessionSubagents.length > 0) {
      this.subagentManager.loadSessionSubagents(this.sessionSubagents);
    }

    options?.signal?.throwIfAborted();

    if (!this.provisionalWorkspace) {
      recordStartupEvent('config_initialize_hierarchical_memory_start');
      await this.refreshHierarchicalMemory('session_start', options?.signal);
      recordStartupEvent('config_initialize_hierarchical_memory_end');
      this.debugLogger.debug('Hierarchical memory loaded');
    }
    options?.signal?.throwIfAborted();

    // Progressive MCP availability: skip MCP discovery in the synchronous
    // tool-registry construction path and kick it off in the background
    // after the registry exists. This lets `Config.initialize()` (and the
    // cli's `input_enabled` checkpoint) resolve without waiting on MCP
    // server response time. Users can opt back into the legacy synchronous
    // behavior with `QWEN_CODE_LEGACY_MCP_BLOCKING=1` — kept ≥ 1 release as
    // an escape hatch.
    const legacyBlockingMcp =
      process.env['QWEN_CODE_LEGACY_MCP_BLOCKING'] === '1';
    // Also force the inline-discovery skip when the caller opts
    // out of MCP entirely (ACP bootstrap path) — otherwise the legacy
    // blocking mode would still spawn MCP servers via the tool-registry
    // construction path.
    const skipInlineMcpDiscovery =
      this.getBareMode() ||
      this.isSafeMode() ||
      this.provisionalWorkspace ||
      !legacyBlockingMcp ||
      options?.skipMcpDiscovery === true;

    recordStartupEvent('config_initialize_tool_registry_start');
    this.toolRegistry = await this.createToolRegistry(
      options?.sendSdkMcpMessage,
      skipInlineMcpDiscovery ? { skipDiscovery: true } : undefined,
      ripgrepAvailability,
    );
    options?.signal?.throwIfAborted();
    recordStartupEvent('config_initialize_tool_registry_end');
    recordStartupEvent('tool_registry_created', {
      toolCount: this.toolRegistry.getAllToolNames().length,
      mcpInline: !skipInlineMcpDiscovery,
    });
    this.debugLogger.info(
      `Tool registry initialized with ${this.toolRegistry.getAllToolNames().length} tools`,
    );

    if (
      !(options?.skipLlmInitialization ?? options?.skipGeminiInitialization) &&
      !this.provisionalWorkspace
    ) {
      await this.llmClient.initialize(undefined, options?.signal);
      this.debugLogger.info('LLM client initialized');
    } else {
      this.debugLogger.info('LLM client initialization skipped');
    }

    // Detect and capture runtime model snapshot (from CLI/ENV/credentials)
    this.modelsConfig.detectAndCaptureRuntimeModel();

    // Warm all lazy tool factories so telemetry can access tool metadata synchronously.
    // Strict by default so a broken built-in tool surfaces immediately at startup;
    // read-only replay Configs pass `lenientToolWarmup` so a tool that cannot be
    // constructed under their deliberately-skipped subsystems (e.g. SkillTool without
    // a SkillManager) is logged and skipped instead of aborting initialize().
    if (!this.provisionalWorkspace) {
      recordStartupEvent('config_initialize_tool_warmup_start');
      await this.toolRegistry.warmAll({
        strict: options?.lenientToolWarmup !== true,
      });
      options?.signal?.throwIfAborted();
      recordStartupEvent('config_initialize_tool_warmup_end');
    }

    if (!this.provisionalWorkspace) {
      await this.initializeOmniPolicies();
      options?.signal?.throwIfAborted();
    }

    // Fire-and-forget MCP discovery. Each server's tools land in the
    // registry as it becomes ready; the cli's AppContainer debounces
    // `setTools()` (~16ms / one frame) so the model sees the new tools
    // shortly after each server settles. See `AppContainer.tsx`'s
    // `mcp-client-update` subscriber.
    //
    // Also gated on `!options?.skipMcpDiscovery` — the ACP
    // bootstrap path passes `skipMcpDiscovery: true` so the bootstrap
    // config doesn't run discovery under its pool-less manager.
    //
    // Safe/bare mode still skip discovery when there's nothing to discover
    // (the common case: no top-tier servers supplied) — this block predates
    // the safe-mode `getMcpServers()` fix (PR #7827) and was written when
    // `getMcpServers()` always returned `{}` under both modes, making the
    // unconditional skip a harmless no-op regardless. Now that
    // caller-supplied top-tier servers survive safe mode AND bare mode,
    // unconditionally skipping discovery in either would silently strand
    // them: `getMcpServers()` reports them as configured, but nothing ever
    // connects to them or registers their tools (a live repro of exactly
    // this — `qwen --bare --mcp-config` with a top-tier server — surfaced
    // the bare-mode half of this gate was never updated alongside safe
    // mode's). Checking `getMcpServers()` (not `topTierMcpServers` directly)
    // also respects the `allowedMcpServers` filter already applied there.
    const hasMcpServers = Object.keys(this.getMcpServers() ?? {}).length > 0;
    if (
      !this.shellExecutionSandbox &&
      skipInlineMcpDiscovery &&
      (!(this.getBareMode() || this.isSafeMode()) || hasMcpServers) &&
      !this.provisionalWorkspace &&
      !options?.skipMcpDiscovery
    ) {
      this.startMcpDiscoveryInBackground();
    }

    if (!this.provisionalWorkspace) {
      options?.signal?.throwIfAborted();
      logStartSession(this, new StartSessionEvent(this));
    }
    this.debugLogger.info('Config initialization completed');

    // Fire-and-forget sweep of stale ephemeral worktrees left behind by
    // earlier `agent` runs that exited before their cleanup helper ran
    // (Ctrl-C, process crash, abrupt shutdown). The sweep only touches
    // `agent-<7hex>` slugs, skips anything newer than 30 days, and gates
    // removal on worktreeHasWork — tracked, untracked and ignored content
    // (minus disposable build output, symlinks whose targets live outside
    // the checkout, and the session marker) all preserve the worktree, and
    // any probe error fails closed — so running it on every startup cannot
    // destroy user work in the checkout. We do not await this: it is a
    // hygiene task that must never delay the first model turn.
    //
    // Anchor the sweep at the repo top-level so it scans the same
    // directory the worktree creators (`enter_worktree` and
    // `agent isolation:'worktree'`) write to. Using `this.targetDir`
    // directly would cause launches from a monorepo subdirectory to
    // scan `<subdir>/.qwen/worktrees/` — which never exists — and the
    // sweep would silently be a no-op forever.
    if (
      !this.shellExecutionSandbox &&
      !this.getBareMode() &&
      this.sessionSourceType !== 'agent-host' &&
      !this.provisionalWorkspace
    ) {
      void (async () => {
        try {
          // Resolve the repo top-level FIRST. The previous code bailed
          // on `fs.access(<targetDir>/.qwen/worktrees)` before resolving,
          // so a monorepo subdir launch (where `targetDir` is the
          // subdir, not the repo root) always early-returned and the
          // sweep was permanently a no-op. Fast-bail still happens, just
          // against the *correct* directory.
          const root = findGitRoot(this.targetDir) ?? this.targetDir;
          const worktreeRoot = this.getWorktreeRoot();
          const worktreesDir = resolveWorktreeRootPath(root, worktreeRoot);
          try {
            await fsPromises.access(worktreesDir);
          } catch {
            // Skipped (no worktrees dir) is the common-case happy
            // path on every CLI start for ~99% of users. `debug` so
            // operators can opt in via `--debug` when they actually
            // want to confirm the sweep is wired up — `info` would
            // be log noise.
            this.debugLogger.debug(
              `Stale worktree sweep skipped: ${worktreesDir} does not exist`,
            );
            return;
          }
          const removed = await cleanupStaleAgentWorktrees(root, {
            worktreeRoot,
          });
          if (removed > 0) {
            // Only the "actually removed something" path warrants
            // `info` — that's the signal an operator chasing a leak
            // would grep for. The "ran, found nothing" path is
            // reconstructable at `debug` and is otherwise noise:
            // every CLI start that has any worktree dir would emit
            // it, drowning the actually-actionable message.
            this.debugLogger.info(
              `Stale worktree sweep removed ${removed} ephemeral worktree(s) under ${root}`,
            );
          } else {
            this.debugLogger.debug(
              `Stale worktree sweep ran under ${root}: nothing to remove`,
            );
          }
        } catch (error: unknown) {
          // Promote sweep errors to `warn` for the same reason: a
          // permission failure / disk full / repo-corruption case
          // should leave a visible breadcrumb instead of being
          // invisible at the default log level.
          this.debugLogger.warn(
            `Stale worktree sweep failed (non-fatal): ${error}`,
          );
        }
      })();
    }
  }

  /**
   * Opens this session's Managed Session log on the writer the recorder is
   * about to use. The authority adopts that lease, so the session keeps one
   * writer. Without a header, the log is created: the authority writes the
   * owner record and then the header, which also completes a create that
   * stopped after its owner record.
   */
  private async openManagedSessionLog(
    lease: SessionWriterLease,
  ): Promise<ManagedSession> {
    const transcriptPath = this.getTranscriptPath();
    // Keyed the way the reader keys the log it projects.
    const sessionKey = localManagedSessionKey(
      this.storage.getProjectRoot(),
      this.sessionId,
    );
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: this.sessionRuntimeBaseDir,
      sessionKey,
    });
    const create = isManagedSessionTranscriptSync(transcriptPath)
      ? undefined
      : await this.publishManagedSessionRoot(resources);
    const open = () =>
      openManagedSession({
        runtimeBaseDir: this.sessionRuntimeBaseDir,
        sessionId: this.sessionId,
        transcriptPath,
        sessionKey,
        // The recorder stamps the same directory on every record it writes.
        cwd: this.getProjectRoot(),
        version: this.getCliVersion() || 'unknown',
        workerId: this.sessionId,
        activationLeaseDurationMs: MANAGED_ACTIVATION_LEASE_MS,
        lease,
        resourceStore: resources,
        ...(create === undefined ? {} : { create }),
      });
    try {
      return await open();
    } catch (error) {
      if (!(error instanceof ManagedSessionUncommittedTailError)) throw error;
      // A crash left records after the last commit marker. They were never
      // committed; this writer holds the lease, so it moves them to the
      // diagnostic file beside the log and opens the log at its last commit.
      await LocalManagedSessionAuthority.recoverUncommittedTail({
        lease,
        sessionKey,
      });
      return await open();
    }
  }

  /**
   * Whether the transcript holds records and its head shows no Managed
   * evidence, which makes it a Legacy session's. A missing or empty
   * transcript is a new session, and an unreadable head tells nothing.
   */
  private isLegacyTranscript(): boolean {
    const transcriptPath = this.getTranscriptPath();
    try {
      if (fs.statSync(transcriptPath).size === 0) return false;
    } catch {
      return false;
    }
    return readManagedExecutionEvidenceSync(transcriptPath) === false;
  }

  /**
   * Ends the writer of a Managed session whose activation failed.
   *
   * - A log that was opened is sealed at the authority's position.
   * - A lease that replaced a sealed lock gets that seal back.
   * - A transcript that is missing or empty, or whose head shows no Managed
   *   evidence, has its lock released: it holds nothing to guard.
   * - Any other log is sealed at the committed position read from it. One
   *   whose head or log cannot be read keeps its lock held until the process
   *   exits, since nothing tells what it holds or where to seal it. The lease
   *   may have reclaimed a crashed Managed writer's lock, which releasing
   *   would drop.
   */
  private async finishManagedWriter(
    lease: SessionWriterLease,
    opened: ManagedSession | undefined,
  ): Promise<void> {
    if (opened) {
      try {
        await stopAdvancing(opened);
      } catch {
        // The seal is the at-rest barrier; an activation that reads as
        // abandoned is the lesser loss.
      }
      await lease.sealForHandoff(managedCommitProof(opened));
      return;
    }
    const takenOver = lease.takeoverCommitProof;
    if (takenOver !== undefined) {
      // The open checks the log against this seal before it writes anything.
      // Sealing at the position read from the log instead would accept a log
      // that changed behind the seal on the next attempt.
      await lease.sealForHandoff(takenOver);
      return;
    }
    const transcriptPath = this.getTranscriptPath();
    const evidence = readManagedExecutionEvidenceSync(transcriptPath);
    if (evidence === false) {
      await lease.release();
      return;
    }
    if (evidence === undefined) return;
    let scan: Awaited<
      ReturnType<typeof LocalJsonlManagedSessionJournalStore.read>
    >;
    try {
      scan = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath,
        runtimeBaseDir: this.sessionRuntimeBaseDir,
        sessionKey: localManagedSessionKey(
          this.storage.getProjectRoot(),
          this.sessionId,
        ),
      });
    } catch {
      return;
    }
    await lease.sealForHandoff({
      last_commit_sequence: scan.committed,
      committed_prefix_hash: scan.lastMarkerDigest ?? EMPTY_COMMIT_PREFIX_HASH,
    });
  }

  /**
   * Publishes the two resources a new Managed Session header references. They
   * carry configuration identity only, never credentials.
   */
  private async publishManagedSessionRoot(
    resources: LocalManagedSessionResourceStore,
  ): Promise<{
    definitionRef: ManagedSessionDurableRef;
    rootSnapshotRef: ManagedSessionDurableRef;
    createdBy: string;
  }> {
    const [definitionRef, rootSnapshotRef] = await Promise.all([
      resources.publish(
        'managed-session-definition',
        Buffer.from(
          JSON.stringify({
            version: 1,
            engine: 'managed',
            model: this.getModel(),
            approvalMode: this.getApprovalMode(),
          }),
          'utf8',
        ),
      ),
      resources.publish(
        'managed-session-root-snapshot',
        Buffer.from(JSON.stringify({ version: 1, messages: [] }), 'utf8'),
      ),
    ]);
    return {
      definitionRef,
      rootSnapshotRef,
      createdBy: `qwen-code/${this.getCliVersion() || 'unknown'}`,
    };
  }

  private async activateChatRecording(): Promise<void> {
    const managed = this.sessionExecutionEngine === 'managed';
    if (
      managed &&
      (!this.chatRecordingEnabled || !this.sessionWriterLeaseEnabled)
    ) {
      // A Managed session is its Managed Session log, which the recorder
      // writes under the session writer lease.
      throw new SessionExecutionEngineError(
        this.sessionId,
        'managed execution requires chat recording and a writer lease',
      );
    }
    if (!this.chatRecordingEnabled || !this.sessionWriterLeaseEnabled) {
      return;
    }
    if (managed && this.isLegacyTranscript()) {
      // Refused before the lease is taken: a certified takeover would retire
      // a Legacy session's seal, and the owner check after it could refuse
      // the restore only once that seal was gone.
      throw new SessionExecutionEngineError(
        this.sessionId,
        'belongs to legacy, cannot execute with managed',
      );
    }
    if (this.sessionWriterShutdownRequested) {
      throw new SessionWriterShutdownError();
    }
    const recorder = this.chatRecordingService;
    if (!recorder) throw new SessionWriterUnavailableError();
    let lease: SessionWriterLease | undefined;
    try {
      const acquire = managed
        ? acquireLocalManagedSessionWriter
        : SessionWriterLease.acquire;
      lease = await acquire({
        runtimeBaseDir: this.sessionRuntimeBaseDir,
        sessionId: this.sessionId,
        transcriptPath: this.getTranscriptPath(),
        processKind: 'acp',
        qwenVersion: this.cliVersion ?? null,
        reclaimPolicy: this.sessionWriterReclaimPolicy,
        // A Managed writer pins its log format into the lock: a binary that
        // does not know the Managed schema and takes the writer lease refuses
        // the lock instead of writing into the log, and a sealed Managed lock
        // is reopened only by a certified takeover that checks the log
        // against the seal. Writers that take no lease, such as the TUI and
        // the headless CLI, are refused by the log's own header instead.
        takeoverPolicy: managed
          ? 'certified'
          : this.sessionWriterTakeoverPolicy,
        ...(managed
          ? {
              lockSchema: {
                schemaVersion: 3 as const,
                formatVersion: MANAGED_SESSION_FORMAT_VERSION,
              },
            }
          : {}),
        onOwnershipAcquired: (acquiredLease) => {
          lease = acquiredLease;
          this.pendingSessionWriterLease = acquiredLease;
          if (this.sessionWriterShutdownRequested) {
            this.startPendingSessionWriterRelease(acquiredLease);
          }
        },
      });
      if (this.sessionWriterShutdownRequested) {
        throw new SessionWriterShutdownError();
      }
      const location = await this.getSessionService().getSessionLocation(
        this.sessionId,
      );
      if (this.sessionWriterShutdownRequested) {
        throw new SessionWriterShutdownError();
      }
      if (location === 'archived') {
        throw new SessionTranscriptChangedError();
      }
      let authoritative: ResumedSessionData | undefined;
      let projection: SessionRestoreProjection | undefined;
      if (this.sessionRestoreProjectionSource) {
        addDaemonRequestAttribute(
          'qwen-code.daemon.session_restore.projection_acquisition',
          'after_writer_lease',
        );
        projection = await this.sessionRestoreProjectionSource();
        if (managed) {
          // Checked before the log is opened, which writes to it.
          assertSessionExecutionEngine(
            projection?.executionEngine,
            this.sessionId,
            'managed',
          );
        }
        if (
          managed &&
          (await prepareLocalManagedSessionWriter(
            lease,
            localManagedSessionKey(
              this.storage.getProjectRoot(),
              this.sessionId,
            ),
          ))
        ) {
          projection = await this.sessionRestoreProjectionSource();
          assertSessionExecutionEngine(
            projection?.executionEngine,
            this.sessionId,
            'managed',
          );
        }
        this.setSessionRestoreProjection(projection);
      } else if (
        managed &&
        (this.sessionData || lease.transcriptExistedAtAcquire)
      ) {
        // A Managed log restores from its projection; the Legacy loader would
        // read its wrapper records as a conversation.
        throw new SessionExecutionEngineError(
          this.sessionId,
          'managed restore requires a restore projection',
        );
      } else if (this.sessionData || lease.transcriptExistedAtAcquire) {
        authoritative = await this.getSessionService().loadSession(
          this.sessionId,
        );
        if (!authoritative) throw new SessionWriterUnavailableError();
      } else if (location !== undefined) {
        throw new SessionTranscriptChangedError();
      }
      const persistedTitleInfo = authoritative
        ? this.getSessionService().getSessionTitleInfo(this.sessionId)
        : undefined;
      await lease.assertOwnedAndUnchanged();
      if (this.sessionWriterShutdownRequested) {
        throw new SessionWriterShutdownError();
      }
      this.sessionData = authoritative;
      if (managed) {
        // Opened, and the recorder bound to it, before the recorder accepts a
        // record: a record appended directly would be a raw line in the log.
        this.managedSession = await this.openManagedSessionLog(lease);
        if (this.sessionWriterShutdownRequested) {
          throw new SessionWriterShutdownError();
        }
        // A committed receipt outlives its crash: settle what it proves
        // before the gate reads, so a settled-but-unsettled crash window does
        // not block on a call whose outcome the log already carries.
        const sequenceBeforeRepair =
          this.managedSession.authority.committedSequence;
        await this.getManagedRuntimeOutcomes()?.recoverCommittedReceipts();
        // The repair writes records the projection read above lacks: give
        // this open the history the log now holds.
        if (
          this.sessionRestoreProjectionSource &&
          this.managedSession.authority.committedSequence !==
            sequenceBeforeRepair
        ) {
          projection = await this.sessionRestoreProjectionSource();
          this.setSessionRestoreProjection(projection);
        }
        // A reopened log answers for itself: Runtime dispatches that never
        // settled block the session again, as the in-memory block already
        // does for the live process. The outcome cannot be learned from a
        // past worker generation, and nothing replays it.
        const unresolved = await unresolvedRuntimeWorkReason(
          this.managedSession.authority,
        );
        if (unresolved !== undefined) {
          this.blockManagedSession(
            new ManagedRuntimeOutcomeUnknownError(
              `The Managed session's log shows Runtime work with an unknown outcome: ${unresolved}.`,
            ),
          );
        }
        recorder.bindManagedSink(
          managedRecordWriter(this.managedSession, {
            transcriptPath: this.getTranscriptPath(),
            runtimeBaseDir: this.sessionRuntimeBaseDir,
          }),
        );
      }
      recorder.activate(
        lease,
        authoritative,
        persistedTitleInfo,
        projection?.runtime.recording,
      );
      if (this.sessionRestoreProjectionSource) {
        this.initializeGoalRuntime(
          projection?.runtime.goalRecords,
          projection?.runtime,
        );
      }
      this.pendingSessionWriterLease = undefined;
      lease = undefined;
      // The recorder can take writes now, so the restore the constructor
      // held back can finally run — against `authoritative`, which is
      // fresher than what the constructor had. Not awaited: activation
      // latency is unchanged, and `getGoalRuntimeReady()` is what waits.
      this.startPendingGoalRestore();
    } catch (error) {
      let failure: unknown = error;
      const ownedLease = lease ?? this.pendingSessionWriterLease;
      let releaseFailureAlreadyReported = false;
      const abandonedManagedSession = this.managedSession;
      this.managedSession = undefined;
      if (managed && ownedLease) {
        // Registered as this lease's release, so the cleanup below and any
        // close waits for it instead of releasing the lease itself.
        const finishing = this.finishManagedWriter(
          ownedLease,
          abandonedManagedSession,
        );
        void finishing.catch(() => undefined);
        this.pendingSessionWriterRelease = {
          lease: ownedLease,
          promise: finishing,
        };
      }
      if (
        !(failure instanceof SessionWriterError) &&
        // A Managed log's own errors say what is wrong with the log; they are
        // not the writer contention this reports.
        !(failure instanceof ManagedSessionRecordError) &&
        failure &&
        typeof failure === 'object' &&
        typeof (failure as NodeJS.ErrnoException).code === 'string'
      ) {
        failure = new SessionWriterUnavailableError({ cause: failure });
      }
      try {
        await this.startPendingSessionWriterRelease(ownedLease);
        if (
          this.pendingSessionWriterLease === ownedLease &&
          (ownedLease?.isReleased ?? true) &&
          !ownedLease?.isReleaseDurabilityPending
        ) {
          this.pendingSessionWriterLease = undefined;
        }
        if (
          this.sessionWriterShutdownRequested &&
          failure instanceof SessionWriterLostError &&
          ownedLease?.isReleased
        ) {
          failure = new SessionWriterShutdownError();
        }
      } catch (releaseError) {
        if (
          releaseError instanceof SessionWriterLostError ||
          (ownedLease?.isReleased && !ownedLease.isReleaseDurabilityPending)
        ) {
          this.pendingSessionWriterLease = undefined;
        } else {
          releaseFailureAlreadyReported = containsErrorByIdentity(
            failure,
            releaseError,
          );
          if (!releaseFailureAlreadyReported) {
            failure = new SessionWriterUnavailableError({
              cause: new AggregateError(
                [failure, releaseError],
                'Session writer lease release failed during activation cleanup',
              ),
            });
          }
        }
      } finally {
        if (
          !releaseFailureAlreadyReported &&
          this.pendingSessionWriterRelease?.lease === ownedLease
        ) {
          this.pendingSessionWriterRelease = undefined;
        }
      }
      // The writer never became available, so the deferred restore can never
      // run. Fail it with the activation error instead of leaving every
      // `getGoalRuntimeReady()` caller pending forever.
      this.settlePendingGoalRestore(failure);
      throw failure;
    }
  }

  /**
   * In-flight background MCP discovery promise. Captured so non-interactive
   * code paths can await it before invoking the model (see
   * {@link waitForMcpReady}). Undefined when MCP discovery was skipped
   * entirely (bare mode, legacy blocking mode, or no MCP servers).
   */
  private mcpDiscoveryPromise?: Promise<void>;

  /**
   * Kicks off MCP server discovery in the background after the synchronous
   * portion of {@link initialize} returns. Errors are logged, never thrown:
   * a broken MCP server must not bring down the cli, and per-server
   * connect/discover failures are already surfaced through the
   * `mcp-client-update` event stream the UI subscribes to.
   *
   * Defensive against partially-stubbed `ToolRegistry` in some tests, where
   * the manager getter is unavailable — we'd rather log-and-skip than crash
   * the init path in tests that don't exercise MCP at all.
   */
  private startMcpDiscoveryInBackground(): void {
    // `getMcpClientManager` is a public method on `ToolRegistry`. The
    // cast below is NOT defensive against the production type — it
    // exists only because some tests (e.g. those using
    // `createMockToolRegistry`) stub `ToolRegistry` as a plain object
    // that doesn't implement the method. The optional-chaining call
    // (`?.()`) means the stubbed path resolves to `undefined` instead
    // of crashing `initialize()` for tests that never exercise MCP.
    //
    // Crucially, the inner shape is `ReturnType<ToolRegistry['getMcpClientManager']>`
    // — not a hand-rolled `{ discoverAllMcpToolsIncremental: ... }` — so
    // a future rename of `getMcpClientManager` on `ToolRegistry` still
    // surfaces here as a type error rather than silently falling
    // through to the `if (!manager) return` branch.
    const manager = (
      this.toolRegistry as ToolRegistry & {
        getMcpClientManager?: () => ReturnType<
          ToolRegistry['getMcpClientManager']
        >;
      }
    ).getMcpClientManager?.();
    if (!manager) {
      this.debugLogger.debug(
        'Skipping background MCP discovery: ToolRegistry has no MCP client manager',
      );
      return;
    }
    this.mcpDiscoveryPromise = manager
      .discoverAllMcpToolsIncremental(this)
      .then(async () => {
        // After background discovery completes, push the newly-registered
        // MCP tools into the active LlmChat so the next model request
        // sees both the updated declarations and added-tool reminder deltas.
        // Interactive mode also calls setTools() via AppContainer's
        // batch-flush effect — this trailing call is idempotent there, but
        // it's the ONLY path that updates `chat.tools` for non-interactive
        // runs (no AppContainer).
        // Without this, `chat.tools` would be frozen at the built-in-only
        // snapshot taken inside `llmClient.initialize()` → `startChat()`,
        // and `runNonInteractive` / stream-json / ACP would silently lose
        // progressive MCP tools — a regression vs the legacy synchronous path.
        try {
          await this.llmClient?.setTools();
        } catch (err) {
          this.debugLogger.error(
            `setTools() after background MCP discovery failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      })
      .catch((err: unknown) => {
        this.debugLogger.error(
          `Background MCP discovery failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  /**
   * Resolves when background MCP discovery has settled (all servers ready,
   * failed, or timed out). Non-interactive code paths (`runNonInteractive`,
   * stream-json, ACP) MUST await this before invoking the model so the
   * first model request sees the same tool surface the legacy
   * synchronous-MCP path produced.
   *
   * Interactive code paths should NOT call this — `AppContainer`'s
   * `mcp-client-update` subscriber handles `setTools()` refreshes
   * progressively without blocking the UI.
   *
   * Resolves immediately when:
   * - bare mode is on (no MCP discovery is started),
   * - `QWEN_CODE_LEGACY_MCP_BLOCKING=1` is set (MCP already discovered
   *   synchronously inside {@link initialize}), or
   * - no MCP servers are configured.
   */
  async waitForMcpReady(): Promise<void> {
    if (this.mcpDiscoveryPromise) {
      await this.mcpDiscoveryPromise;
    }
  }

  /**
   * Returns the names of configured (non-disabled) MCP servers whose
   * discovery did NOT end in a CONNECTED state. Intended to be called by
   * non-interactive entry points AFTER {@link waitForMcpReady} resolves,
   * so they can surface a single user-visible warning summarizing which
   * servers failed.
   *
   * The legacy synchronous MCP path surfaced these failures visibly
   * during `config.initialize()` (because they happened on the main
   * thread and per-server errors logged to stderr). Under PR-A's
   * progressive discovery, per-server errors are caught inside
   * `McpClientManager.discoverAllMcpToolsIncremental` and routed to
   * profiler events + `mcp-client-update` notifications — both of which
   * are invisible to a non-interactive run with only built-in stderr.
   * This helper closes that gap WITHOUT re-introducing the blocking
   * behavior.
   *
   * Returns an empty array when MCP discovery was skipped (bare mode /
   * legacy blocking / no servers configured) or when every configured
   * server settled successfully.
   */
  getFailedMcpServerNames(): string[] {
    const servers = this.getMcpServers();
    if (!servers) {
      return [];
    }
    const failed: string[] = [];
    for (const name of Object.keys(servers)) {
      if (this.isMcpServerDisabled(name)) {
        continue;
      }
      if (this.isMcpServerPendingApproval(name)) {
        continue;
      }
      if (getMCPServerStatus(name) !== MCPServerStatus.CONNECTED) {
        failed.push(name);
      }
    }
    return failed;
  }

  async refreshHierarchicalMemory(
    loadReason: Exclude<InstructionLoadReason, 'include'> = 'refresh',
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.executionEnvironment) return;
    // Safe mode: skip all context file loading (QWEN.md, AGENTS.md, rules)
    if (this.isSafeMode()) {
      this.setUserMemory('');
      this.autoMemoryPrompt = '';
      this.autoMemoryContext = '';
      this.setMemoryFileCount(0);
      this.setContextFilePaths([]);
      this.conditionalRulesRegistry = new ConditionalRulesRegistry(
        [],
        this.getWorkingDir(),
      );
      return;
    }
    const {
      memoryContent,
      fileCount,
      contextFilePaths,
      conditionalRules,
      ignoredExtensionRules,
      projectRoot,
    } = await loadServerHierarchicalMemory(
      this.getWorkingDir(),
      this.getMemoryDiscoveryDirectories(),
      this.getFileService(),
      this.getExtensionContextFilePaths(),
      this.isTrustedFolder(),
      this.getImportFormat(),
      this.contextRuleExcludes,
      {
        explicitOnly: this.getBareMode(),
        loadReason,
        onInstructionsLoaded: createInstructionsLoadedCallback(
          () => this.hookSystem,
          signal,
        ),
        extensionRuleSources: this.getExtensionRuleSources(),
      },
    );
    // An extension rule with no `paths:` is dropped rather than loaded. Record
    // it for `getWarnings()`, or its author reads "extensions can contribute
    // rules" and sees nothing happen. Replaced, not appended to, so a memory
    // refresh does not accumulate duplicates of the same warning.
    // `?? []` on purpose: every test that mocks `loadServerHierarchicalMemory`
    // returns the response shape it was written against, and `getWarnings()`
    // maps over this field on every call.
    this.ignoredExtensionRules = ignoredExtensionRules ?? [];
    if (this.isManagedMemoryAvailable()) {
      // User-level read is best-effort — an EACCES on
      // `~/.qwen/memories/MEMORY.md` must not strip the whole managed-memory
      // section out of the system prompt. Project-level read still bubbles
      // (its failure is a real config-load problem).
      const teamMemoryEnabled =
        this.getTeamMemoryEnabled() && this.isTrustedFolder();
      if (this.getTeamMemoryEnabled() && !this.isTrustedFolder()) {
        // Surface why team memory is silently absent from the prompt.
        this.debugLogger.debug(
          'Team memory enabled but inactive: workspace is not trusted.',
        );
      }
      const teamProjectRoot = this.getProjectRoot();
      // When the tier is active, warn (once per repo) if its directory is not
      // actually git-shareable — no git root, or a directory-form .gitignore
      // swallowing it — so the tier never silently shares nothing.
      if (
        teamMemoryEnabled &&
        !this.teamMemoryShareabilityChecked.has(teamProjectRoot)
      ) {
        this.teamMemoryShareabilityChecked.add(teamProjectRoot);
        const shareabilityWarning =
          getTeamMemoryShareabilityWarning(teamProjectRoot);
        if (shareabilityWarning) {
          this.warnings.push(shareabilityWarning);
          this.debugLogger.warn(shareabilityWarning);
        }
      }
      // Rebuild the team index BEFORE syncing so the freshly generated MEMORY.md
      // is what gets committed and pushed, not a stale one. Then, when opted in,
      // best-effort git sync (never throws — a failure must not break session
      // start): pull collaborators' updates and push local ones. If the sync
      // PULLED new files, rebuild once more so the in-prompt index reflects them.
      let teamAutoMemoryIndex: string | null = null;
      if (teamMemoryEnabled) {
        // rebuildTeamAutoMemoryIndex throws for two distinct classes, and only
        // ONE may block sync:
        //   • SECURITY — a symlink/escape rejection (TeamMemoryRootSecurityError)
        //     means the team root could redirect the committed index OUTSIDE the
        //     repo. Sync MUST be blocked: otherwise syncTeamMemory would git
        //     add/commit/push that out-of-repo dir, defeating the indexer's
        //     refusal. This invariant is non-negotiable.
        //   • OPERATIONAL — EACCES/ENOSPC/EPERM on lstat/readdir/write. Not a
        //     security problem, so it must NOT permanently gate legitimate sync;
        //     it self-corrects on the next successful rebuild. Log and sync on.
        let teamRootSecurityBlocked = false;
        try {
          teamAutoMemoryIndex =
            await rebuildTeamAutoMemoryIndex(teamProjectRoot);
        } catch (err) {
          if (err instanceof TeamMemoryRootSecurityError) {
            teamRootSecurityBlocked = true;
            this.debugLogger.warn(
              'team memory root failed the symlink/escape safety check; skipping sync',
              err,
            );
          } else {
            this.debugLogger.warn(
              'team memory index rebuild failed (operational); not security-gating sync',
              err,
            );
          }
        }
        if (!teamRootSecurityBlocked && this.getTeamMemorySyncEnabled()) {
          const syncResult = await syncTeamMemory(teamProjectRoot, {
            message: 'chore(memory): sync team memory',
          }).catch((err) => {
            this.debugLogger.warn('team memory sync failed', err);
            return undefined;
          });
          // Surface the silent no-op: the user opted into sync but, e.g., the
          // repo has no upstream, so nothing is shared. Debug-level — not every
          // session should warn loudly, but an operator can see why sync did
          // nothing.
          if (syncResult?.skippedReason) {
            this.debugLogger.warn(
              `team memory sync skipped: ${syncResult.skippedReason}`,
            );
          }
          if (syncResult?.pulled) {
            teamAutoMemoryIndex = await rebuildTeamAutoMemoryIndex(
              teamProjectRoot,
            ).catch(() => teamAutoMemoryIndex);
          }
        }
      }
      // The readiness scan walks the frontmatter of every memory file, so run
      // it only where its result is consumed — once, when the mode is settled.
      // Skipping it while the structured protocol is opted out keeps a disabled
      // feature from costing startup I/O; skipping it afterwards keeps an
      // enabled one from re-walking the whole corpus on every refresh (this
      // runs per user query) only to discard the result. Leaving corpusStatus
      // undefined keeps the initialization below on 'legacy'.
      if (!this.memoryRecallModeInitialized) {
        const corpusStatus = this.getStructuredMemoryRecallEnabled()
          ? await this.scanMemoryRecallCorpusStatus().catch(
              (error: unknown) => {
                this.debugLogger.warn(
                  'memory metadata readiness scan failed; preserving the active recall protocol',
                  error,
                );
                return undefined;
              },
            )
          : undefined;
        this.memoryRecallMode = corpusStatus?.ready ? 'structured' : 'legacy';
        this.memoryCorpusRevision = corpusStatus?.revision ?? '';
        this.memoryRecallModeInitialized = true;
      }
      const projectRoot = this.getProjectRoot();
      const owner = this.getProjectMemoryOwner();
      const [managedAutoMemoryIndexRead, userAutoMemoryIndexRead] =
        await Promise.all([
          readAutoMemoryIndexWithStats(projectRoot, owner).catch((error) => {
            this.debugLogger.warn('Project memory index read failed', error);
            return null;
          }),
          readUserAutoMemoryIndexWithStats().catch(() => null),
        ]);
      this.recordAutoMemoryIndexRead(
        getAutoMemoryIndexPath(projectRoot, owner),
        managedAutoMemoryIndexRead,
      );
      this.recordAutoMemoryIndexRead(
        getUserAutoMemoryIndexPath(),
        userAutoMemoryIndexRead,
      );
      const managedAutoMemoryIndex =
        managedAutoMemoryIndexRead?.content ?? null;
      const userAutoMemoryIndex = userAutoMemoryIndexRead?.content ?? null;
      // Always surface the user-level section so the main assistant knows the
      // dir exists and can route ad-hoc "remember this cross-project" saves
      // there. When empty the prompt builder emits a "MEMORY.md is currently
      // empty" placeholder — the same shape the per-project layer has used
      // since day one — so the cost is one extra index header.
      this.setUserMemory(memoryContent);
      const memoryDir = getAutoMemoryRoot(projectRoot, owner);
      const userSection = {
        memoryDir: getUserAutoMemoryRoot(),
        indexContent: userAutoMemoryIndex,
      };
      const teamSection = teamMemoryEnabled
        ? {
            memoryDir: getTeamAutoMemoryRoot(this.getProjectRoot()),
            indexContent: teamAutoMemoryIndex,
          }
        : undefined;
      if (this.memoryRecallMode === 'structured') {
        this.autoMemoryPrompt = buildStructuredAutoMemoryPrompt(
          memoryDir,
          userSection.memoryDir,
          teamSection?.memoryDir,
        );
      } else {
        const catalog = buildAutoMemoryIndexContext(
          memoryDir,
          managedAutoMemoryIndex,
          userSection,
          teamSection,
          this.getModelContextWindowSize(),
        );
        this.autoMemoryPrompt = buildResidentAutoMemoryPrompt(
          memoryDir,
          userSection,
          teamSection,
        );
        this.autoMemoryContext = catalog;
      }
    } else {
      this.setUserMemory(memoryContent);
      this.autoMemoryPrompt = '';
      this.autoMemoryContext = '';
    }
    this.setMemoryFileCount(fileCount);
    this.setContextFilePaths(contextFilePaths);
    this.conditionalRulesRegistry = new ConditionalRulesRegistry(
      conditionalRules,
      projectRoot,
    );
  }

  private recordAutoMemoryIndexRead(
    indexPath: string,
    indexRead: AutoMemoryIndexRead | null,
  ): void {
    if (indexRead === null || this.getFileReadCacheDisabled()) {
      return;
    }

    this.getFileReadCache().recordRead(indexPath, indexRead.stats, {
      full: true,
      cacheable: true,
    });
  }

  getModelContextWindowSize(): number {
    return (
      this.getContentGeneratorConfig()?.contextWindowSize ??
      this.modelsConfig.getGenerationConfig().contextWindowSize ??
      tokenLimit(this.getModel(), 'input')
    );
  }

  private buildMemoryContextWarning(memoryContent: string): string | undefined {
    const contextWindowSize = this.getModelContextWindowSize();
    if (!contextWindowSize || contextWindowSize <= 0 || !memoryContent) {
      return undefined;
    }

    const estimatedTokens = Math.ceil(memoryContent.length / CHARS_PER_TOKEN);
    const ratioTokens = Math.floor(
      contextWindowSize * MEMORY_CONTEXT_WARNING_RATIO,
    );
    const thresholdTokens = Math.min(
      ratioTokens,
      MEMORY_CONTEXT_WARNING_MAX_TOKENS,
    );
    if (estimatedTokens <= thresholdTokens) {
      return undefined;
    }

    // Lead with whichever bound actually fired, so the number the reader is
    // asked to act on is the one that applies — but keep naming the window
    // either way, since that is what tells them how the budget was derived.
    const windowClause = `${Math.round(MEMORY_CONTEXT_WARNING_RATIO * 100)}% of this model's ${contextWindowSize.toLocaleString()} token context window`;
    const bound =
      thresholdTokens === ratioTokens
        ? windowClause
        : `${MEMORY_CONTEXT_WARNING_MAX_TOKENS.toLocaleString()} tokens — the smaller of that and ${windowClause}`;
    return (
      `Warning: Loaded always-on context (QWEN.md context files + auto-memory) uses about ` +
      `${estimatedTokens.toLocaleString()} tokens, more than ${bound}. ` +
      `Consider trimming long always-loaded context or moving details into ` +
      `on-demand files.`
    );
  }

  private getMemoryDiscoveryDirectories(): string[] {
    if (!this.shouldLoadMemoryFromIncludeDirectories()) {
      return [];
    }

    if (this.getBareMode()) {
      return this.explicitIncludeDirectories;
    }

    return [...this.getWorkspaceContext().getDirectories()];
  }

  getConditionalRulesRegistry(): ConditionalRulesRegistry | undefined {
    return this.conditionalRulesRegistry;
  }

  /**
   * Update the conditional rules registry. Called after external refresh
   * paths (e.g. /memory refresh or /directory add) that bypass
   * refreshHierarchicalMemory().
   */
  setConditionalRulesRegistry(
    registry: ConditionalRulesRegistry | undefined,
  ): void {
    this.conditionalRulesRegistry = registry;
  }

  getContextRuleExcludes(): string[] {
    return this.contextRuleExcludes;
  }

  getContentGenerator(options: {
    allowUninitialized: true;
  }): ContentGenerator | undefined;
  getContentGenerator(): ContentGenerator;
  getContentGenerator(options?: {
    allowUninitialized: true;
  }): ContentGenerator | undefined {
    const generator =
      getRuntimeContentGenerator()?.contentGenerator ?? this.contentGenerator;
    if (!generator && !options?.allowUninitialized) {
      throw new Error('Not signed in. Run /auth to sign in.');
    }
    return generator;
  }

  getSubscriptionPlan(): 'plus' | 'pro' | undefined {
    return this.subscriptionPlan;
  }

  setSubscriptionPlan(plan: 'plus' | 'pro' | undefined): void {
    this.subscriptionPlan = plan;
  }

  clearAuth(): void {
    this.backgroundTaskRegistry.abortAll({
      notify: false,
      persistedStatus: 'cancelled',
    });
    resetPreloadedContentGenerator(this.contentGenerator);
    this.baseLlmClient?.clearPerModelGeneratorCache();
    this.contentGenerator = undefined;
    this.baseLlmClient = undefined;
    this.contentGeneratorConfig = { model: '' };
    this.contentGeneratorConfigSources = {};
    this.initialResolvedAuthType = undefined;
    this.subscriptionPlan = undefined;
    this.modelsConfig.clearAuth();
    this.toolRegistry?.unregisterTool(ToolNames.WEB_SEARCH);
    this.notifyModelChangeListeners();
  }

  /**
   * Get the ModelsConfig instance for model-related operations.
   * External code (e.g., CLI) can use this to access model configuration.
   */
  getModelsConfig(): ModelsConfig {
    return this.modelsConfig;
  }

  /**
   * Updates the credentials in the generation config.
   * Exclusive for `OpenAIKeyPrompt` to update credentials via `/auth`
   * Delegates to ModelsConfig.
   */
  updateCredentials(
    credentials: {
      apiKey?: string;
      baseUrl?: string;
      model?: string;
    },
    settingsGenerationConfig?: Partial<ContentGeneratorConfig>,
  ): void {
    this.modelsConfig.updateCredentials(credentials, settingsGenerationConfig);
  }

  /**
   * Reload model providers configuration at runtime.
   * This enables hot-reloading of modelProviders settings without restarting the CLI.
   * Should be called before refreshAuth when settings.json has been updated.
   *
   * @param modelProvidersConfig - The updated model providers configuration
   * @param providerProtocolConfig - Updated provider->protocol map; `undefined`
   *   preserves the existing map (see {@link ModelRegistry.reloadModels}).
   *
   * The managed endpoint allowlist is boot-frozen and is preserved across
   * reloads (see {@link ModelRegistry.reloadModels}).
   */
  reloadModelProvidersConfig(
    modelProvidersConfig?: ModelProvidersConfig,
    providerProtocolConfig?: ProviderProtocolConfig,
  ): void {
    this.modelsConfig.reloadModelProvidersConfig(
      modelProvidersConfig,
      providerProtocolConfig,
    );
    this.captureLatestReasoning();
    this.baseLlmClient?.clearPerModelGeneratorCache();
  }

  getReasoningSnapshot(): ReasoningSnapshot {
    return (this.reasoningSnapshot ??= captureReasoningSnapshot(
      this.getAllConfiguredModels(),
    ));
  }

  stageReasoningOverrides(
    providers: ModelProvidersConfig | undefined,
    protocols: ProviderProtocolConfig = {},
  ): string | undefined {
    const previous =
      this.latestReasoningSnapshot ?? this.getReasoningSnapshot();
    const models = this.getAllConfiguredModels().map((model) => {
      const prior = previous.find(
        (row) =>
          row.id === model.id &&
          row.authType === model.authType &&
          row.registryBaseUrl === model.registryBaseUrl,
      );
      const configured = Object.entries(providers ?? {})
        .flatMap(([provider, entries]) =>
          model.authType !== AuthType.QWEN_OAUTH &&
          resolveProviderProtocol(provider, protocols) === model.authType &&
          Array.isArray(entries)
            ? entries
            : [],
        )
        .find(
          (entry) =>
            entry?.id === model.id && entry.baseUrl === model.registryBaseUrl,
        );
      return {
        ...model,
        capabilities: {
          ...model.capabilities,
          reasoning: configured
            ? configured.capabilities?.reasoning
            : prior
              ? prior.reasoning
              : model.capabilities?.reasoning,
        },
      };
    });
    return this.captureLatestReasoning(models);
  }

  private captureLatestReasoning(
    models = this.getAllConfiguredModels(),
  ): string | undefined {
    try {
      const next = captureReasoningSnapshot(models);
      for (const row of next) {
        if (row.authType !== AuthType.QWEN_OAUTH || row.reasoning?.profile) {
          validateReasoningCapabilities(
            { model: row.id, authType: row.authType, baseUrl: row.baseUrl },
            row.reasoning,
          );
        }
      }
      const generation = this.getContentGeneratorConfig();
      if (generation)
        resolveReasoningForModel(
          this,
          {
            ...generation,
            reasoningSnapshot: next,
          },
          generation.model,
          true,
        );
      this.latestReasoningSnapshot = next;
      return undefined;
    } catch (error) {
      const message = `Reasoning settings not applied; keeping the previous configuration. ${getErrorMessage(error)}`;
      // eslint-disable-next-line no-console -- configuration rejection must be visible without debug logging
      console.warn(message);
      return message;
    }
  }

  applyReasoningOverrides(): boolean {
    if (!this.latestReasoningSnapshot) this.captureLatestReasoning();
    const next = this.latestReasoningSnapshot;
    if (
      !next ||
      JSON.stringify(next) === JSON.stringify(this.reasoningSnapshot)
    )
      return false;
    this.reasoningSnapshot = next;
    const generation = this.getContentGeneratorConfig();
    if (generation) generation.reasoningSnapshot = next;
    this.baseLlmClient?.clearPerModelGeneratorCache();
    this.notifyModelChangeListeners();
    return true;
  }

  /**
   * The raw modelProviders config the model registry was last built from.
   * Lets hot-reload listeners diff against the APPLIED registry state instead
   * of a listener-local snapshot (which out-of-band reloads would desync).
   */
  getModelProvidersConfig(): ModelProvidersConfig | undefined {
    return this.modelsConfig.getModelProvidersConfig();
  }

  getProviderProtocolConfig(): ProviderProtocolConfig {
    return this.modelsConfig.getProviderProtocolConfig();
  }

  syncModelSelection(
    authType: AuthType,
    modelId: string,
    baseUrl?: string,
  ): void {
    this.modelsConfig.syncAfterAuthRefresh(authType, modelId, baseUrl);
    this.initialResolvedAuthType = undefined;
  }

  private refreshSubscriptionReasoningSnapshot(): boolean {
    const current = this.getReasoningSnapshot();
    const pending = this.latestReasoningSnapshot;
    const subscription = captureReasoningSnapshot(
      this.getAllConfiguredModels().filter(
        (model) => model.authType === AuthType.QWEN_SUBSCRIPTION,
      ),
    );
    const merge = (snapshot: ReasoningSnapshot): ReasoningSnapshot =>
      Object.freeze([
        ...snapshot.filter(
          (row) => row.authType !== AuthType.QWEN_SUBSCRIPTION,
        ),
        ...subscription,
      ]);
    this.latestReasoningSnapshot = merge(current);
    const changed = this.applyReasoningOverrides();
    this.latestReasoningSnapshot = pending
      ? merge(pending)
      : this.reasoningSnapshot;
    return changed;
  }

  invalidateSubscriptionModels(): void {
    this.modelsConfig.invalidateSubscriptionModels();
    this.notifyModelChangeListeners();
  }

  copySubscriptionModelsFrom(source: Config): void {
    const models = source.getSubscriptionModelIds();
    const metadata = source
      .getAllConfiguredModels()
      .filter(
        (model) =>
          !model.isRuntimeModel &&
          model.authType === AuthType.QWEN_SUBSCRIPTION &&
          models.includes(model.id),
      )
      .map((model) => ({
        id: model.id,
        name: model.label,
        description: model.description,
        modalities: model.modalities,
        contextWindowSize: model.contextWindowSize,
        thinkingStrength: model.thinkingStrength,
      }));
    this.modelsConfig.setSubscriptionModels(models, metadata);
    if (!this.refreshSubscriptionReasoningSnapshot())
      this.notifyModelChangeListeners();
  }

  getSubscriptionModelIds(scene?: SubscriptionScene): string[] {
    return this.modelsConfig.getSubscriptionModelIds(scene);
  }

  hasSubscriptionCatalog(scene?: SubscriptionScene): boolean {
    return this.modelsConfig.hasSubscriptionCatalog(scene);
  }

  async refreshSubscriptionModels(signal?: AbortSignal) {
    const result = await this.modelsConfig.refreshSubscriptionModels(
      signal,
      this.getCliVersion(),
    );
    if (!this.refreshSubscriptionReasoningSnapshot())
      this.notifyModelChangeListeners();
    return result;
  }

  async refreshSubscriptionScenes(signal?: AbortSignal) {
    const result = await this.modelsConfig.refreshSubscriptionScenes(
      signal,
      this.getCliVersion(),
    );
    if (!this.refreshSubscriptionReasoningSnapshot())
      this.notifyModelChangeListeners();
    return result;
  }

  /**
   * Refresh authentication and rebuild ContentGenerator.
   */
  async refreshAuth(
    authMethod: AuthType,
    isInitialAuth?: boolean,
    subscriptionFallbackModel?: string,
    allowUnlistedSubscriptionModel?: boolean,
  ) {
    return this.rebuildContentGenerator(
      authMethod,
      isInitialAuth,
      subscriptionFallbackModel,
      allowUnlistedSubscriptionModel,
    );
  }

  private async rebuildContentGenerator(
    authMethod: AuthType,
    isInitialAuth: boolean | undefined,
    subscriptionFallbackModel?: string,
    allowUnlistedSubscriptionModel?: boolean,
  ) {
    const hookOwner = captureHookExecutionOwner(this, null);
    if (!this.contentGenerator && authMethod === this.initialAuthType) {
      authMethod = this.initialResolvedAuthType ?? authMethod;
    }
    // For callers without a model preference store, the global reasoning effort
    // (settings.model.reasoningEffort, seeded into
    // the generation config by the CLI) is NOT a provider field, but
    // syncAfterAuthRefresh → applyResolvedModelDefaults overwrites every
    // MODEL_GENERATION_CONFIG_FIELDS entry — including `reasoning` — with the
    // provider preset's value (undefined for reasoning). Capture the effort
    // before the sync wipes it and re-apply it after the config is rebuilt, so
    // /effort survives an auth refresh, including the initial one at startup.
    // `reasoning` is `false | { effort?, ... } | undefined`; the truthy check
    // already excludes both `false` and `undefined`.
    const priorGeneration = {
      ...this.modelsConfig.getGenerationConfig(),
      authType: this.modelsConfig.getCurrentAuthType(),
    };
    const priorReasoning = priorGeneration.reasoning;
    const priorReasoningSource =
      this.modelsConfig.getGenerationConfigSources()['reasoning'];
    const priorReasoningEffort = priorReasoning
      ? priorReasoning.effort
      : undefined;

    let fallbackModel: string | undefined;
    if (authMethod === AuthType.QWEN_SUBSCRIPTION) {
      const models = this.modelsConfig
        .getAvailableModelsForAuthType(authMethod)
        .filter((model) => model.subscriptionChatModel !== false)
        .map((model) => model.id);
      const selected = this.modelsConfig.getModel();
      if (selected && !models.includes(selected)) {
        if (
          isInitialAuth &&
          subscriptionFallbackModel &&
          models.includes(subscriptionFallbackModel)
        ) {
          fallbackModel = subscriptionFallbackModel;
        } else if (
          !isInitialAuth &&
          (!allowUnlistedSubscriptionModel ||
            priorGeneration.authType !== authMethod)
        ) {
          throw new Error(subscriptionModelUnavailable(selected));
        }
      }
    }

    // The CLI's resolved subscription credentials preserve an unlisted model during sync.
    const modelId = fallbackModel ?? this.modelsConfig.getModel();
    this.modelsConfig.syncAfterAuthRefresh(authMethod, modelId);

    // Check and consume cached credentials flag
    const requireCached =
      this.modelsConfig.consumeRequireCachedCredentialsFlag();

    const { config, sources } = resolveContentGeneratorConfigWithSources(
      this,
      authMethod,
      this.modelsConfig.getGenerationConfig(),
      this.modelsConfig.getGenerationConfigSources(),
      {
        strictModelProvider: this.modelsConfig.isStrictModelProviderSelection(),
      },
    );
    const newContentGeneratorConfig = config;
    const requestModel = getRequestModel(newContentGeneratorConfig);
    const deepSeekRoute =
      getBuiltinDeepSeekReasoning({
        ...priorGeneration,
        model: getRequestModel(priorGeneration),
      }) ||
      getBuiltinDeepSeekReasoning({
        ...newContentGeneratorConfig,
        model: requestModel,
      });
    const explicitOff =
      (priorReasoningSource?.kind === 'settings' &&
        priorReasoningSource.settingsPath === 'model.reasoningEffort') ||
      (priorReasoningSource?.kind === 'programmatic' &&
        priorReasoningSource.detail === 'reasoning selection');
    const preferenceDefaults = this.captureModelPreferenceDefaults(
      config,
      sources,
    );
    const useLegacyReasoning =
      this.modelPreferences === undefined ||
      (this.workspaceModelPreferences &&
        !this.modelPreferences[preferenceDefaults?.key ?? '']?.reasoning);
    const preserveReasoningOff =
      useLegacyReasoning &&
      priorReasoning === false &&
      (requestModel !== newContentGeneratorConfig.model ||
        newContentGeneratorConfig.thinkingMandatory !== true) &&
      (!deepSeekRoute ||
        (explicitOff &&
          priorGeneration.authType === newContentGeneratorConfig.authType &&
          priorGeneration.model === newContentGeneratorConfig.model &&
          priorGeneration.baseUrl === newContentGeneratorConfig.baseUrl &&
          resolveReasoningForModel(this, newContentGeneratorConfig)
            ?.canDisable !== false));
    if (preserveReasoningOff) {
      newContentGeneratorConfig.reasoning = false;
      if (deepSeekRoute && priorReasoningSource)
        sources['reasoning'] = priorReasoningSource;
    }
    if (preferenceDefaults) {
      this.applyModelPreferences(config, sources, preferenceDefaults, {
        contextWindow: true,
        reasoning: !useLegacyReasoning,
      });
    }
    this.contentGenerator = await createContentGenerator(
      newContentGeneratorConfig,
      this,
      requireCached ? true : isInitialAuth,
    );
    // Only assign to instance properties after successful initialization
    this.contentGeneratorConfig = newContentGeneratorConfig;
    this.contentGeneratorConfigSources = sources;
    this.modelPreferenceDefaults = preferenceDefaults;
    // Auth flows call refreshAuth directly — no model-change notification
    // fires — and the resolved model can differ from the pre-auth one.
    this.publishModelEnv();

    // Re-apply the user's reasoning preference that the provider sync wiped.
    if (
      useLegacyReasoning &&
      priorReasoning === false &&
      newContentGeneratorConfig.reasoning === false
    ) {
      this.modelsConfig.getGenerationConfig().reasoning = false;
      if (preserveReasoningOff && deepSeekRoute && priorReasoningSource) {
        this.modelsConfig.getGenerationConfigSources()['reasoning'] =
          priorReasoningSource;
      }
    }
    if (useLegacyReasoning && priorReasoningEffort) {
      this.setReasoningEffort(priorReasoningEffort);
    }

    // Initialize BaseLlmClient now that the ContentGenerator is available
    this.baseLlmClient = new BaseLlmClient(this.contentGenerator, this);

    if (
      this.initialized &&
      this.toolRegistry &&
      !this.shellExecutionSandbox &&
      this.sessionExecutionEngine !== 'managed'
    ) {
      await this.syncWebSearchToolRegistration(this.toolRegistry);
      await this.llmClient?.setTools();
    }

    // Fire auth_success notification hook (supports both interactive & non-interactive)
    const messageBus = this.getMessageBus();
    const hooksEnabled = !this.getDisableAllHooks();
    if (hooksEnabled && messageBus) {
      fireNotificationHook(
        messageBus,
        `Successfully authenticated with ${authMethod}`,
        NotificationType.AuthSuccess,
        'Authentication successful',
        undefined,
        hookOwner,
      ).catch(() => {
        // Silently ignore errors - fireNotificationHook has internal error handling
        // and notification hooks should not block the auth flow
      });
    }
  }

  /**
   * Provides access to the BaseLlmClient for stateless LLM operations.
   */
  getBaseLlmClient(): BaseLlmClient {
    if (!this.baseLlmClient) {
      // Handle cases where initialization might be deferred or authentication failed
      if (this.contentGenerator) {
        this.baseLlmClient = new BaseLlmClient(
          this.getContentGenerator(),
          this,
        );
      } else {
        throw new Error(
          'BaseLlmClient not initialized. Ensure authentication has occurred and ContentGenerator is ready.',
        );
      }
    }
    return this.baseLlmClient;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getSessionExecutionEngine(): SessionExecutionEngine | undefined {
    return this.sessionExecutionEngine;
  }

  /**
   * The environment this Managed session's Runtime-backed tools execute in,
   * built on first use. A derived Config has none: its tools would need an
   * execution scope of their own.
   */
  getManagedRuntimeEnvironment(): ExecutionEnvironment | undefined {
    if (isDerivedConfig(this)) return undefined;
    if (
      !this.managedRuntimeEnvironment &&
      !this.shutdownRequested &&
      !this.managedRuntimeClosing
    ) {
      this.managedRuntimeEnvironment =
        this.managedRuntimeEnvironmentFactory?.(this);
    }
    return this.managedRuntimeEnvironment;
  }

  /**
   * Stops this Managed session's Runtime worker, once. It runs before the
   * session's log is finished, so no call the worker runs outlives the log.
   * Afterwards the session has no environment: none is handed out or built,
   * so a registry made later has no Runtime-backed tools.
   */
  closeManagedRuntime(): Promise<void> {
    if (isDerivedConfig(this)) {
      return (Object.getPrototypeOf(this) as Config).closeManagedRuntime();
    }
    if (!this.managedRuntimeClosing) {
      const environment = this.managedRuntimeEnvironment;
      this.managedRuntimeEnvironment = undefined;
      this.managedRuntimeClosing = Promise.resolve(environment?.dispose());
    }
    return this.managedRuntimeClosing;
  }

  /**
   * Blocks this Managed session after a Runtime tool call ended without a
   * known outcome. The model is not asked again: it could repeat a call that
   * already took effect. The first reason is kept.
   */
  blockManagedSession(reason: Error): void {
    if (isDerivedConfig(this)) {
      (Object.getPrototypeOf(this) as Config).blockManagedSession(reason);
      return;
    }
    this.managedSessionBlock ??= reason;
  }

  /** Why this Managed session is blocked, or undefined while it is not. */
  getManagedSessionBlock(): Error | undefined {
    return this.managedSessionBlock;
  }

  /**
   * Quarantines the engine that hosts this Managed session: a Runtime
   * worker's stop could not be proven, so no new Managed session may run
   * beside work nobody can account for. Cleared with the same reason once
   * the reaper proves the stop.
   */
  reportManagedEngineQuarantine(reason: Error): void {
    if (isDerivedConfig(this)) {
      (Object.getPrototypeOf(this) as Config).reportManagedEngineQuarantine(
        reason,
      );
      return;
    }
    this.onManagedEngineQuarantine?.(true, reason);
  }

  /** Lifts a quarantine reported with this very reason. */
  clearManagedEngineQuarantine(reason: Error): void {
    if (isDerivedConfig(this)) {
      (Object.getPrototypeOf(this) as Config).clearManagedEngineQuarantine(
        reason,
      );
      return;
    }
    this.onManagedEngineQuarantine?.(false, reason);
  }

  /**
   * The durable outcome writer for this session's Runtime-backed tools, built
   * once the log is open. A Managed session that records no log has none; a
   * derived Config has none either, as its tools would need an execution
   * scope of their own.
   */
  getManagedRuntimeOutcomes(): LocalManagedRuntimeOutcomes | undefined {
    if (isDerivedConfig(this) || !this.managedSession) return undefined;
    return (this.managedRuntimeOutcomes ??= new LocalManagedRuntimeOutcomes(
      this.managedSession,
    ));
  }

  getSessionRestoreRuntime(): SessionRuntimeResumeState | undefined {
    return this.sessionRestoreRuntime;
  }

  consumeSessionRestoreProjection(): SessionRestoreProjection | undefined {
    const projection = this.pendingSessionRestoreProjection;
    this.pendingSessionRestoreProjection = undefined;
    return projection;
  }

  hydrateSessionRestoreFileHistory(): void {
    if (this.restoredFileHistory) return;
    const snapshots = this.sessionRestoreRuntime?.fileHistorySnapshots;
    if (!snapshots?.length) return;
    const service = this.getFileHistoryService();
    if (!service.isEnabled()) return;
    service.restoreFromSnapshots(snapshots);
    this.restoredFileHistory = true;
  }

  finalizeSessionRestore(): void {
    const runtime = this.sessionRestoreRuntime;
    if (!runtime) return;
    this.sessionRestoreRuntime = undefined;

    if (runtime.attributionSnapshot) {
      try {
        CommitAttributionService.getInstance().restoreFromSnapshot(
          runtime.attributionSnapshot,
        );
      } catch (error) {
        this.debugLogger.error(
          `Session restore attribution activation failed: ${error}`,
        );
      }
    }

    const activateGoal = this.goalRestoreActivation;
    this.goalRestoreActivation = undefined;
    this.rejectGoalRestoreActivation = undefined;
    if (activateGoal) {
      try {
        void activateGoal().catch((error) => {
          this.debugLogger.error(
            `Session restore goal activation failed: ${error}`,
          );
        });
      } catch (error) {
        this.debugLogger.error(
          `Session restore goal activation failed: ${error}`,
        );
      }
    }

    if (this.restoredFileHistory && this.fileHistoryService) {
      try {
        void this.fileHistoryService
          .validateRestoredSnapshots()
          .catch((error) => {
            this.debugLogger.error(
              `FileHistory: validateRestoredSnapshots failed: ${error}`,
            );
          });
      } catch (error) {
        this.debugLogger.error(
          `FileHistory: validateRestoredSnapshots failed: ${error}`,
        );
      }
    }
  }

  /**
   * Gives this session the persona of the workspace agent it *is*.
   *
   * The bridge's spawn request carries no persona, so an agent session is told
   * only its identity and resolves the rest itself at boot. The main prompt
   * reads systemPrompt, and the tool guard intersects the resolved execution
   * allowlist with the workspace-agent capability ceiling and host policy.
   *
   * Refuses on anything but an agent session, and refuses a second call. A
   * session's prompt is part of what its transcript means; changing it under a
   * running conversation would make the record a lie.
   */
  applyWorkspaceAgentPersona(
    systemPrompt: string,
    agentName: string,
    executionAllowedTools?: readonly string[],
    disallowedTools?: readonly string[],
  ): void {
    if (this.sessionSourceType !== 'agent') {
      throw new Error(
        'A workspace-agent persona may only be applied to an agent session.',
      );
    }
    if (this.systemPrompt !== undefined) {
      throw new Error(
        'This session already has a persona; it cannot be changed in place.',
      );
    }
    this.systemPrompt = systemPrompt;
    this.workspaceAgentName = agentName;
    this.workspaceAgentExecutionAllowedTools = executionAllowedTools
      ? new Set(executionAllowedTools)
      : undefined;
    this.workspaceAgentDisallowedTools = disallowedTools
      ? [...disallowedTools]
      : undefined;
  }

  /**
   * The roster name of the agent this session is, once its persona is applied.
   *
   * Carried on the config rather than passed between the spawn steps because
   * the persona is resolved before the recorder exists and read after: the
   * identity outlives both, and this is the one place both can see.
   */
  getWorkspaceAgentName(): string | undefined {
    return this.workspaceAgentName;
  }

  /**
   * Marks this agent session as one the session-agents orchestrator drives
   * (an agent answering @-mentions in a chat session).
   *
   * Must be called before `initialize()`. The caller sets it only after
   * finding a persisted session-agents binding that names this session for
   * this agent, so it is a server-side decision, never a client claim.
   *
   * Effects (product decision 2026-10-05, session-multi-agent design §8-1):
   * no read-only ceiling — every tool is available and writes / command
   * execution go through the session's ordinary approval flow, which the
   * orchestrator relays to the chat session. That flow is the only gate, so
   * the session is pinned to `default` approval whatever the settings say,
   * and {@link setApprovalMode} refuses a privileged mode for it later.
   */
  markSessionAgentSession(): void {
    if (this.sessionSourceType !== 'agent') {
      throw new Error(
        'Only an agent session can be marked as a session-agents session.',
      );
    }
    this.sessionAgentSession = true;
    // Assigned rather than set: before `initialize()` there is no permission
    // manager to adjust, and a fresh hidden session has no mode history.
    this.approvalMode = ApprovalMode.DEFAULT;
    this.prePlanMode = undefined;
    this.planExecutionMode = undefined;
  }

  /** Whether {@link markSessionAgentSession} was applied to this session. */
  isSessionAgentSession(): boolean {
    return this.sessionAgentSession && this.sessionSourceType === 'agent';
  }

  setSessionSource(sourceType: string, sourceId?: string): void {
    this.sessionSourceType = sourceType;
    this.sessionSourceId = sourceId;
  }

  getSessionSourceType(): string | undefined {
    return this.sessionSourceType;
  }

  getSessionSourceId(): string | undefined {
    return this.sessionSourceId;
  }

  /**
   * Returns warnings generated during configuration resolution.
   * These warnings are collected from model configuration resolution
   * and should be displayed to the user during startup.
   */
  getWarnings(): string[] {
    // Include the current catalog as well as the system memory policy.
    const memoryContextWarning = this.buildMemoryContextWarning(
      [
        this.getUserMemory(),
        this.getAutoMemoryPrompt(),
        this.getAutoMemoryContext(),
      ]
        .filter(Boolean)
        .join('\n\n'),
    );
    const ruleWarnings = this.ignoredExtensionRules.map(
      (displayPath) =>
        `Extension rule ${displayPath} has no \`paths:\` and was skipped. ` +
        `An extension's rules must be conditional: a baseline one would be sent ` +
        `with every request, which is the cost a rule exists to avoid. Add ` +
        `\`paths:\` to it, or move the content into the extension's context file.`,
    );
    const extra = [
      ...ruleWarnings,
      ...(memoryContextWarning ? [memoryContextWarning] : []),
      ...(this.getHookSystem()?.getConfigWarnings() ?? []),
    ];
    return extra.length > 0 ? [...this.warnings, ...extra] : this.warnings;
  }

  getDebugLogger(): DebugLogger {
    return this.debugLogger;
  }

  /**
   * Starts a new session and resets session-scoped services.
   */
  startNewSession(
    sessionId?: string,
    sessionData?: ResumedSessionData,
  ): string {
    if (isDerivedConfig(this)) {
      throw new Error('Derived Configs cannot start new sessions');
    }
    if (this.chatRecordingService?.hasWriteOwnership()) {
      throw new SessionWriterUnavailableError();
    }
    if (Object.hasOwn(this, 'goalRuntime')) {
      this.goalTurnHostUnbind?.();
      this.goalTurnHostUnbind = undefined;
      this.goalRuntime?.dispose();
    }
    // Finalize the outgoing session before switching.
    const outgoingChatRecordingService = this.chatRecordingService;
    try {
      outgoingChatRecordingService?.finalize();
    } catch {
      // Best-effort — don't block session switch
    }
    void outgoingChatRecordingService?.flush().catch(() => {
      // Best-effort — don't block session switch
    });

    const previousSessionId = this.sessionId;
    const nextSessionId = sessionId ?? randomUUID();
    // #13004: skipped extraction turns are not carried across a switch.
    this.memoryManager.discardExtractCadence(previousSessionId, nextSessionId);
    // Resuming the session the user is already in keeps the same id. That is
    // not a lifecycle transition: ending it here would record session.end for
    // a live session and pair it with a duplicate session.start.
    const isSessionTransition = nextSessionId !== previousSessionId;
    if (this.codeModeSession) {
      this.codeModeSession.dispose();
      this.codeModeSession = new CodeModeSession();
    }
    if (isSessionTransition) {
      logSessionEnd(this);
    }
    this.sessionId = nextSessionId;
    // Unconditional: startNewSession is only called on the canonical Config
    // instance (the one that already claimed via sessionEnvClaimed), so this
    // correctly updates the env var to reflect the new active session.
    if (process.env) {
      process.env['QWEN_CODE_SESSION_ID'] = this.sessionId;
    }
    // Re-key the per-session model registry onto the new session id. Without
    // this the entry stays keyed on the outgoing id, so after /clear (or
    // /reset, /new, /resume) a non-owner Config's subprocesses resolve the
    // model by the new id, miss, and fall back to another session's value.
    // Drop the orphaned entry too — shutdown only unregisters the current id.
    unregisterSessionModel(previousSessionId);
    this.publishModelEnv();
    this.sessionData = sessionData;
    this.workflowModeEpoch++;
    this.workflowModeContext.retire();
    if (isSessionTransition) {
      const skillTool = this.toolRegistry?.getTool?.(ToolNames.SKILL);
      if (skillTool && 'clearLoadedSkills' in skillTool) {
        (skillTool as { clearLoadedSkills(): void }).clearLoadedSkills();
      }
      // Reviews belong to the previous history. The new primary chat restores
      // its own schema evidence when loading its history (#12569).
      this.toolRegistry?.clearReviewedDeclarations?.();
      // Skill grants belong to the session that loaded the skill; a resumed
      // session re-arms its own from history during `initialize()`.
      this.permissionManager?.clearSessionAllowRules();
      // So do the autofix-pr watches it confirmed and the fixes it let run
      // without asking; a resumed watch asks again.
      forgetAutofixPrSession(previousSessionId);
      forgetAutofixPrSession(nextSessionId);
      this.toolRegistry?.unregisterTool?.(ToolNames.AUTOFIX_PR);
      // The web search budget belongs to the session, like the grants above.
      this.webSearchSessionUsage.calls = 0;
      // So does the Advisor budget, reset in place for the same reason the
      // counter is an object: a derived Config must mutate this one, not
      // shadow it with an own property.
      this.advisorUsage.calls = 0;
    }
    this.clearSessionRestoreProjection();
    this.pendingRecoveredAgentsNotice = null;
    this.clearActiveTodoReminders();
    // ACP session rotation runs inside sessionIdContext; only the
    // single-session CLI owns the process-wide fallback.
    if (sessionIdContext.getStore() === undefined) {
      setDebugLogSession(this);
    }
    this.debugLogger = createDebugLogger();
    // Pin the outgoing recorder to the session it wrote so late writes (a
    // turn settling after this rotation) keep targeting that session's
    // transcript instead of resolving the new session id from this Config.
    outgoingChatRecordingService?.pinSessionIdentity(previousSessionId);
    this.chatRecordingService = this.chatRecordingEnabled
      ? this.createChatRecordingService()
      : undefined;
    this.workflowModeContext.restore(
      this.isWorkflowModeSupported()
        ? this.chatRecordingService?.getSessionWorkflowMode()
        : undefined,
    );
    this.workflowModePublishedState = undefined;
    this.refreshWorkflowMode();
    this.sessionSourceService = this.sessionSourceServiceFactory?.();
    this.generatedUiStateService = this.generatedUiStateServiceFactory?.();
    this.initializeGoalRuntime(this.sessionData?.conversation.messages);
    // The file-read cache is session-scoped: its `file_unchanged`
    // placeholder relies on the model having seen the prior full read
    // earlier in the *current* conversation. Carrying entries across
    // /clear or session resume would let a follow-up Read return the
    // placeholder despite the new session never having received the
    // file contents. Use the getter so the lazy own-property
    // initialization in getFileReadCache() applies even for derived Configs;
    // each derived Config should clear its own cache, not the parent's.
    this.getFileReadCache().clear();
    this.toolResultBudget.bytesWritten = 0;
    this.getMemoryPressureMonitor()?.resetForNewSession();
    this.fileHistoryService = undefined;
    // The availability ledger and the background prompt-id registry belong to
    // the outgoing conversation. A rewind/resume can reuse a prompt id (the
    // transcript seeds the mint counter), so carrying either across the swap
    // would let a stale mark skip a recovered fallback, or a reused notification
    // id exclude a new foreground turn. Reset both unconditionally — even a
    // same-id resume replaces the conversation (P2). Dropping the lazy service
    // instance discards every mark and the last turn key.
    this.modelAvailabilityService = undefined;
    this.llmClient?.clearBackgroundInteractionPromptIds?.();
    refreshSessionContext(this.sessionId);
    // The commit-attribution singleton accumulates per-file AI edits
    // and a session-scoped prompt counter — both stop being meaningful
    // when the session resets. Without this, pending attributions
    // from the previous session could attach to a commit in the new
    // one, and the "N-shotted" PR label would span sessions.
    CommitAttributionService.resetInstance();
    if (this.initialized) {
      logStartSession(
        this,
        new StartSessionEvent(this),
        sessionData && isSessionTransition ? previousSessionId : undefined,
      );
    }

    // Refresh the runtime.json sidecar so external observers (terminal
    // multiplexers, IDE integrations, status daemons) see the new
    // session id rather than a stale claim against a still-live PID.
    // /clear, /reset, /new, and /resume all flow through this method,
    // so handling the swap centrally covers every same-PID session
    // transition. Best-effort: must never block /clear or /resume.
    //
    // Only refresh when THIS process established its own sidecar at
    // startup (interactive UI). A non-interactive `/clear` (e.g.
    // qwen --prompt-interactive) must not delete a sibling shell's
    // sidecar that happens to share the outgoing session id
    // mirrors the kimi-cli "write only when a session is
    // established for this process" rule.
    if (isSessionTransition) {
      if (this.runtimeStatusEnabled) {
        const oldPath = this.storage.getRuntimeStatusPath(previousSessionId);
        const newPath = this.storage.getRuntimeStatusPath(this.sessionId);
        const cliVersion = this.cliVersion ?? null;
        const workDir = this.targetDir;
        const newSessionId = this.sessionId;
        this.queueRuntimeStatusWrite(async () => {
          await clearRuntimeStatus(oldPath);
          await writeRuntimeStatus(newPath, {
            sessionId: newSessionId,
            workDir,
            qwenVersion: cliVersion,
          });
        });
      }
      if (this.sessionRegistryActive) {
        const workDir = this.targetDir;
        const newSessionId = this.sessionId;
        // Keep the session registry in step: this PID's record would
        // otherwise point discovery at the previous transcript. Keyed by
        // PID, so a swap is a patch rather than a delete-and-rewrite.
        //
        // Gated on the registry lifecycle rather than the sidecar's
        // `runtimeStatusEnabled`: the failure domains are independent.
        // When registration is still pending, this patch queues behind it;
        // when registration fails, `patchSessionRecord` no-ops on the
        // missing record. Either way a sidecar failure cannot leave `ps`
        // advertising the pre-/clear session id until exit.
        //
        // `name` is deliberately not patched: it is the handle a user
        // just read out of `qwen sessions ps`, and re-deriving it here
        // would rename a live session on every /clear for no gain — the
        // directory it names has not changed.
        this.queueRetriedSessionRegistryPatch(
          { sessionId: newSessionId, cwd: workDir },
          'session registry record still names the previous session id; peers addressing this session by its new id will be refused until it is re-asserted',
        );
      }
    }

    return this.sessionId;
  }

  /**
   * Re-write this session's current id and directory into its registry
   * record. Called when a peer message arrives pinned to a session id this
   * process does not hold: either the sender's directory is stale, or the
   * record is — a /clear patch that was skipped in the fd-pressure window
   * leaves the record naming the previous id for the rest of the process
   * lifetime, and every send to this session would then be refused. Both
   * cases are answered by asserting the record again.
   */
  async reassertSessionRegistryRecord(): Promise<void> {
    if (!this.sessionRegistryActive) return;
    this.queueRetriedSessionRegistryPatch(
      { sessionId: this.sessionId, cwd: this.targetDir },
      'session registry record could not be re-asserted; peers may keep addressing a stale session id',
    );
    await this.sessionRegistryWrite;
  }

  /**
   * Queue a registry patch that retries the transient skips
   * `patchSessionRecord` reports (this process's own start-token read
   * failing under fd pressure, a momentary read error) — the same window
   * registration retries the same reads for.
   */
  private queueRetriedSessionRegistryPatch(
    patch: Parameters<typeof patchSessionRecord>[0],
    failureWarning: string,
  ): void {
    this.queueSessionRegistryWrite(async () => {
      const slot = this.sessionRegistrySlot;
      let applied = await patchSessionRecord(patch, slot);
      for (let attempt = 0; attempt < 2 && !applied; attempt += 1) {
        await delay(250);
        applied = await patchSessionRecord(patch, slot);
      }
      if (!applied) {
        this.debugLogger.warn(failureWarning);
      }
    });
  }

  /**
   * Marks this Config as the owner of a runtime.json sidecar for the
   * current PID. Call once after the initial sidecar write succeeds
   * (typically from the interactive UI bootstrap). When set, subsequent
   * startNewSession() calls will refresh the sidecar on session swap;
   * when unset, startNewSession() leaves sibling sidecars alone so a
   * short-lived non-interactive process can't trample a concurrent
   * shell's sidecar that happens to share the outgoing session id.
   */
  markRuntimeStatusEnabled(): void {
    this.runtimeStatusEnabled = true;
  }

  /**
   * Serializes initial registration with mid-session patches and cleanup.
   * The registration promise is deliberately not awaited by UI startup.
   */
  trackSessionRegistration(registration: Promise<SessionRegistration>): void {
    this.sessionRegistryActive = true;
    this.sessionRegistryWrite = this.sessionRegistryWrite
      .catch(() => {
        // Keep registration independent from an earlier best-effort write.
      })
      .then(async () => {
        // The slot is taken whether or not the write landed: it names the
        // record this session would own, and every later patch is queued
        // behind this step, so none of them can run against the wrong one.
        const outcome = await registration;
        this.sessionRegistrySlot = outcome.slot;
        this.sessionRegistered = outcome.registered;
        if (!this.sessionRegistered) this.sessionRegistryActive = false;
      })
      .catch(() => {
        this.sessionRegistered = false;
        this.sessionRegistryActive = false;
      });
  }

  /**
   * Which registry record describes this session.
   *
   * Read by the send path: a process hosting several sessions has a record
   * each, and the reply address, name and id a message carries have to
   * come from the sending session's own.
   */
  getSessionRegistrySlot(): SessionRecordSlot {
    return this.sessionRegistrySlot;
  }

  /**
   * Resolves once initial registration has settled, reporting whether a
   * record actually exists.
   *
   * Anything that publishes *into* the record — the peer-messaging socket
   * path, today — has to wait for this: `patchSessionRecord` no-ops when
   * the record is missing, so advertising an address before registration
   * lands would silently never advertise it at all. Reuses the same write
   * queue rather than adding a second signal to keep in sync.
   */
  async whenSessionRegistered(): Promise<boolean> {
    await this.sessionRegistryWrite.catch(() => {
      // A failed earlier write is reported by the flag, not by throwing.
    });
    return this.sessionRegistered;
  }

  /** Serialize the peer inbox address with every other registry patch. */
  async updateSessionRegistryIpcPath(
    ipcPath: string | undefined,
    ipcToken?: string,
  ): Promise<void> {
    if (!this.sessionRegistryActive) return;
    let applied = false;
    this.queueSessionRegistryWrite(async () => {
      const slot = this.sessionRegistrySlot;
      applied = await patchSessionRecord({ ipcPath, ipcToken }, slot);
      if (ipcPath === undefined || applied) return;
      // The advertise is one-shot: no later patch re-asserts ipcPath, and
      // every skip is transient (the fd-pressure window on this process's
      // own start-token read, or a momentary read error) — the same window
      // registration retries the same reads for. Without a retry here the
      // session would keep a live inbox no peer can ever discover.
      for (let attempt = 0; attempt < 2 && !applied; attempt += 1) {
        await delay(250);
        applied = await patchSessionRecord({ ipcPath, ipcToken }, slot);
      }
      if (!applied) {
        this.debugLogger.warn(
          'peer inbox address was not published to the session registry; peers cannot discover this session until it restarts',
        );
      }
    });
    await this.sessionRegistryWrite;
  }

  /** Drain queued patches, then remove this process's registered record. */
  async unregisterSessionRegistry(): Promise<void> {
    this.sessionRegistryActive = false;
    this.sessionRegistryWrite = this.sessionRegistryWrite
      .catch(() => {
        // Keep cleanup alive after a best-effort patch failure.
      })
      .then(async () => {
        if (!this.sessionRegistered) return;
        this.sessionRegistered = false;
        await unregisterSession(this.sessionRegistrySlot);
      })
      .catch(() => {
        // ignored: registry cleanup must not disrupt process teardown.
      });
    await this.sessionRegistryWrite;
  }

  private queueRuntimeStatusWrite(write: () => Promise<void>): void {
    this.runtimeStatusWrite = this.runtimeStatusWrite
      .catch(() => {
        // Keep later writes alive after a best-effort sidecar failure.
      })
      .then(write)
      .catch(() => {
        // ignored: runtime status must not disrupt session control flow.
      });
  }

  /**
   * Queue a session-registry patch on its own serial chain.
   *
   * The chain is separate from `runtimeStatusWrite` and is deliberately
   * never awaited by session-transition paths:
   *
   * - A sidecar write that rejects or hangs must not skip or block the
   *   patch — the two target independent failure domains (project-local
   *   `chats/` dir vs the global Qwen dir).
   * - The patch writes the HOME filesystem, while `/cd` flushes the
   *   sidecar chain: awaiting the patch there would hang `/cd` whenever
   *   HOME stalls while the project directory is healthy. Registry
   *   patches are best-effort by contract — `ps` settles a tick after
   *   the transition returns. Process cleanup drains the chain before
   *   unregistering so a late patch cannot recreate the deleted record.
   *
   * Patches still serialize among themselves so back-to-back /clear and
   * /cd transitions cannot interleave their read-modify-write.
   */
  private queueSessionRegistryWrite(write: () => Promise<void>): void {
    this.sessionRegistryWrite = this.sessionRegistryWrite
      .catch(() => {
        // Keep later patches alive after a best-effort patch failure.
      })
      .then(write)
      .catch(() => {
        // ignored: registry patches must not disrupt session control flow.
      });
  }

  private async flushRuntimeStatusWrites(): Promise<void> {
    await this.runtimeStatusWrite.catch(() => {
      // ignored: runtime status is best-effort.
    });
  }

  private async refreshCurrentRuntimeStatus(workDir: string): Promise<void> {
    const sessionId = this.sessionId;
    // The sidecar write and the registry patch ride separate chains
    // (see queueSessionRegistryWrite): a sidecar failure on the
    // project filesystem must neither skip the patch nor hang `/cd` on
    // the HOME write. The failure domains are independent.
    if (this.runtimeStatusEnabled) {
      const sidecarPath = this.storage.getRuntimeStatusPath(sessionId);
      this.queueRuntimeStatusWrite(async () => {
        await writeRuntimeStatus(sidecarPath, {
          sessionId,
          workDir,
          qwenVersion: this.cliVersion ?? null,
        });
      });
    }
    if (this.sessionRegistryActive) {
      this.queueSessionRegistryWrite(async () => {
        // The registry's DIRECTORY column is how a user tells two live
        // sessions apart, so a mid-session directory switch has to reach
        // it too — otherwise `qwen sessions ps` keeps advertising the
        // folder this session left. Unlike the /clear path, `name`
        // follows: it is derived from the directory's basename, which is
        // exactly what changed here.
        await patchSessionRecord(
          {
            cwd: workDir,
            name: deriveSessionName(workDir, sessionId),
          },
          this.sessionRegistrySlot,
        );
      });
    }
    await this.flushRuntimeStatusWrites();
  }

  /**
   * Returns the resumed session data if this session was resumed from a previous one.
   */
  getResumedSessionData(): ResumedSessionData | undefined {
    return this.sessionData;
  }

  shouldLoadMemoryFromIncludeDirectories(): boolean {
    return this.loadMemoryFromIncludeDirectories;
  }

  getImportFormat(): 'tree' | 'flat' {
    return this.importFormat;
  }

  getContentGeneratorConfig(): ContentGeneratorConfig {
    return (
      getRuntimeContentGenerator()?.contentGeneratorConfig ??
      this.contentGeneratorConfig
    );
  }

  getContentGeneratorConfigSources(): ContentGeneratorConfigSources {
    // If contentGeneratorConfigSources is empty (before initializeAuth),
    // get sources from ModelsConfig
    if (
      Object.keys(this.contentGeneratorConfigSources).length === 0 &&
      this.modelsConfig
    ) {
      return this.modelsConfig.getGenerationConfigSources();
    }
    return this.contentGeneratorConfigSources;
  }

  getModel(): string {
    return (
      this.getContentGeneratorConfig()?.model || this.modelsConfig.getModel()
    );
  }

  getCurrentModelRegistryBaseUrl(): string | null | undefined {
    return this.modelsConfig.getCurrentRegistryBaseUrl();
  }

  getModelPreferenceKey({
    includeInactive = false,
  }: { includeInactive?: boolean } = {}): string | undefined {
    if (!includeInactive) {
      return this.workspaceModelPreferences
        ? undefined
        : this.modelPreferenceDefaults?.key;
    }
    if (this.modelPreferenceDefaults) return this.modelPreferenceDefaults.key;
    const config = this.getContentGeneratorConfig();
    return config
      ? this.resolveModelPreferenceKey(
          config,
          this.getContentGeneratorConfigSources(),
        )
      : undefined;
  }

  usesWorkspaceModelPreferences(): boolean {
    return this.workspaceModelPreferences;
  }

  hasWorkspaceModelReasoningPreference(): boolean {
    const key = this.modelPreferenceDefaults?.key;
    return Boolean(
      this.workspaceModelPreferences &&
        key &&
        this.modelPreferences?.[key]?.reasoning,
    );
  }

  setWorkspaceModelPreferences(
    preferences: ModelPreferences,
    defaultEffort: string | undefined,
    preserveSessionReasoning = false,
  ): void {
    if (!this.workspaceModelPreferences) return;
    const defaults = this.modelPreferenceDefaults;
    const previous = defaults && this.modelPreferences?.[defaults.key];
    this.modelPreferences = preferences;
    this.modelPreferenceDefaultEffort =
      defaultEffort === 'none'
        ? 'none'
        : normalizeReasoningEffort(defaultEffort);
    if (!this.contentGeneratorConfig || !defaults) return;
    const current = preferences[defaults.key];
    const contextChanged = previous?.contextWindow !== current?.contextWindow;
    const reasoningChanged =
      !preserveSessionReasoning &&
      (previous?.reasoning?.enabled !== current?.reasoning?.enabled ||
        previous?.reasoning?.effort !== current?.reasoning?.effort);
    if (!contextChanged && !reasoningChanged) return;
    this.applyModelPreferences(
      this.contentGeneratorConfig,
      this.contentGeneratorConfigSources,
      defaults,
      { contextWindow: contextChanged, reasoning: reasoningChanged },
    );
    this.notifyModelChangeListeners();
  }

  getModelPreferenceContextLimit(): number {
    return (
      this.modelPreferenceDefaults?.contextWindowSize ??
      tokenLimit(stripRuntimeSnapshotPrefix(this.getModel()), 'input')
    );
  }

  setModelPreferences(
    preferences: ModelPreferences,
    changed?: 'reasoning' | 'contextWindow',
  ): void {
    if (this.modelPreferences === undefined) return;
    this.modelPreferences = preferences;
    if (!this.contentGeneratorConfig || !this.modelPreferenceDefaults) return;
    if (changed === 'reasoning') this.modelPreferenceSessionEffort = undefined;
    this.applyModelPreferences(
      this.contentGeneratorConfig,
      this.contentGeneratorConfigSources,
      this.modelPreferenceDefaults,
    );
    this.notifyModelChangeListeners();
  }

  private captureModelPreferenceDefaults(
    config: ContentGeneratorConfig,
    sources: ContentGeneratorConfigSources,
  ): ModelPreferenceDefaults | undefined {
    if (this.modelPreferences === undefined) return undefined;
    const key = this.resolveModelPreferenceKey(config, sources);
    if (!key) return undefined;
    return {
      key,
      reasoning: config.reasoning,
      contextWindowSize: config.contextWindowSize,
      reasoningSource: sources['reasoning'],
      contextWindowSource: sources['contextWindowSize'],
    };
  }

  private resolveModelPreferenceKey(
    config: ContentGeneratorConfig,
    sources: ContentGeneratorConfigSources,
  ): string | undefined {
    if (!config.authType || !config.model) return undefined;
    const registryEndpoint = this.getCurrentModelRegistryBaseUrl();
    const endpointSource = sources['baseUrl']?.kind;
    const endpoint =
      endpointSource === 'cli' ||
      endpointSource === 'env' ||
      endpointSource === 'settings'
        ? config.baseUrl
        : (registryEndpoint ?? config.baseUrl);
    return getModelPreferenceKey(config.authType, config.model, endpoint);
  }

  private applyModelPreferences(
    config: ContentGeneratorConfig,
    sources: ContentGeneratorConfigSources,
    defaults: ModelPreferenceDefaults,
    apply = { contextWindow: true, reasoning: true },
  ): void {
    const preference = this.modelPreferences?.[defaults.key];
    if (apply.contextWindow) {
      const contextWindow = preference?.contextWindow;
      const contextLimit =
        defaults.contextWindowSize ??
        tokenLimit(stripRuntimeSnapshotPrefix(config.model), 'input');
      config.contextWindowSize = defaults.contextWindowSize;
      sources['contextWindowSize'] = defaults.contextWindowSource;
      if (
        contextWindow !== undefined &&
        Number.isSafeInteger(contextWindow) &&
        contextWindow > 0 &&
        contextWindow <= contextLimit
      ) {
        config.contextWindowSize = contextWindow;
        sources['contextWindowSize'] = {
          kind: 'settings',
          settingsPath: 'model.preferences',
        };
      }
    }
    if (!apply.reasoning) return;

    config.reasoning = defaults.reasoning;
    sources['reasoning'] = defaults.reasoningSource;
    const sessionEffort = this.modelPreferenceSessionEffort;
    if (sessionEffort?.key === defaults.key) {
      setGeneratorReasoningEffort(config, sessionEffort.effort);
      return;
    }
    const reasoningPreference = preference?.reasoning;
    const requestModel = getRequestModel(config);
    const capability = resolveReasoningForModel(this, config);
    const canDisable =
      (requestModel !== config.model || config.thinkingMandatory !== true) &&
      capability?.canDisable !== false;
    config.reasoning = resolveModelPreferenceReasoning(
      config.reasoning,
      reasoningPreference,
      this.modelPreferenceDefaultEffort,
      canDisable,
      capability ?? getGptReasoningCapabilities(requestModel),
    );
    if (
      (reasoningPreference?.enabled === false && config.reasoning === false) ||
      reasoningPreference?.enabled === true ||
      (reasoningPreference?.effort && config.reasoning !== false)
    ) {
      sources['reasoning'] = {
        kind: 'settings',
        settingsPath: 'model.preferences',
      };
    } else if (
      !reasoningPreference?.effort &&
      config.reasoning === false &&
      this.modelPreferenceDefaultEffort === 'none' &&
      canDisable
    ) {
      sources['reasoning'] = {
        kind: 'settings',
        settingsPath: 'model.reasoningEffort',
      };
    }
  }

  /**
   * The auth type of the currently selected model, read from `ModelsConfig`
   * rather than the content generator config.
   *
   * Unlike {@link getAuthType}, this is usable before `refreshAuth` has run —
   * the tool registry is built during `initialize()`, which happens first (the
   * ACP bridge calls `initialize()` and only later `refreshAuth`). Callers that
   * need the selected model's provider entry at registry-build time must use
   * this.
   */
  getCurrentAuthType(): AuthType | undefined {
    return this.modelsConfig.getCurrentAuthType();
  }

  /**
   * Resolve the effective input modalities of the current primary model. The
   * content generator config always carries resolved modalities (name-based
   * detection fills them in, defaulting unknown models to text-only), which is
   * the same source the file reader uses to decide media support. Used to
   * decide whether the vision bridge should run.
   *
   * @returns The resolved input modalities. Unknown models are treated as
   * text-only so bridge features can conservatively adapt image inputs.
   */
  getEffectiveInputModalities(): InputModalities {
    return this.getContentGeneratorConfig()?.modalities ?? {};
  }

  /**
   * Get the human-readable display name for the currently selected model.
   * Resolves the model id to its name from the model registry.
   * Falls back to the raw model id when the model is not found.
   */
  getModelDisplayName(): string {
    return this.modelsConfig.getModelDisplayName(this.getModel());
  }

  onModelChange(listener: (model: string) => void): () => void {
    this.modelChangeListeners.add(listener);
    return () => {
      this.modelChangeListeners.delete(listener);
    };
  }

  private notifyModelChangeListeners(): void {
    this.publishModelEnv();
    const model = this.getModel();
    for (const listener of this.modelChangeListeners) {
      listener(model);
    }
  }

  onApprovalModeChange(
    listener: (
      mode: ApprovalMode,
      prePlanMode: ApprovalMode | undefined,
    ) => void,
  ): () => void {
    this.approvalModeChangeListeners.add(listener);
    return () => {
      this.approvalModeChangeListeners.delete(listener);
    };
  }

  private notifyApprovalModeChangeListeners(): void {
    if (isDerivedConfig(this)) return;
    for (const listener of this.approvalModeChangeListeners) {
      listener(this.approvalMode, this.prePlanMode);
    }
  }

  // Keeps QWEN_CODE_MODEL on the model that is actually active. A subprocess
  // has no other authoritative source: settings files miss /model switches and
  // describe the wrong home under QWEN_HOME isolation. Published per session —
  // every Config writes its OWN session's model, keyed on sessionId exactly
  // like the project dir, so in daemon mode each session's subprocesses read
  // theirs, not the first session's (a process-global slot alone would hold
  // whichever session booted first). The process-global slot is the
  // single-session CLI fallback, gated on the claiming instance so a throwaway
  // Config never clobbers the live session's value there.
  private publishModelEnv(): void {
    if (!process.env) {
      return;
    }
    const model = this.getModel();
    // Both registered per session: the identity is what /review's same-model
    // gate compares, and in daemon mode one process-global slot holds
    // whichever session booted first — handing a later session that value
    // would qualify its model with ANOTHER session's provider, which passes
    // gates the bare id would have failed.
    registerSessionModel(this.sessionId, model, this.resolvedModelIdentity());
    if (this.ownsModelEnvSlot) {
      process.env['QWEN_CODE_MODEL'] = model;
      process.env['QWEN_CODE_MODEL_IDENTITY'] = this.resolvedModelIdentity();
    }
  }

  /**
   * The active model qualified by WHERE it resolves — what a bare id cannot
   * say.
   *
   * A model id is unique only inside one provider configuration: two auth
   * types, or two registry endpoints, can expose the same name over different
   * underlying models. Anything that treats "same id" as "same model" is
   * wrong across such a pair, and /review's incremental anchor is exactly
   * that kind of consumer — it skips code on the strength of "the same model
   * already reviewed this". The discriminators are hashed rather than spelled
   * out because the value is persisted and displayed: a base URL can carry a
   * tenant or a token-bearing host, and eight hex characters separate the
   * configurations without publishing where they point. The bare id stays the
   * readable half, so a mismatch still names the model a human recognises.
   */
  private resolvedModelIdentity(
    model = this.getModel(),
    generatorConfig = this.getContentGeneratorConfig(),
  ): string {
    const authType = generatorConfig?.authType ?? '';
    const baseUrl =
      generatorConfig?.baseUrl ??
      (model === this.getModel()
        ? this.getCurrentModelRegistryBaseUrl()
        : undefined) ??
      '';
    if (authType === '' && baseUrl === '') return model;
    const digest = createHash('sha256')
      .update(`${authType}\u0000${baseUrl}`)
      .digest('hex')
      .slice(0, 8);
    return `${model}@${digest}`;
  }

  /**
   * Identity of the currently active model route for consumers that cache
   * route-specific state and must invalidate it when a model/auth/endpoint
   * switch swaps the content generator — e.g. LlmChat's API-reported
   * token counts (#9454). Same identity ⇒ same serialization target.
   */
  getModelRouteIdentity(
    model?: string,
    generatorConfig?: ContentGeneratorConfig,
  ): string {
    return this.resolvedModelIdentity(model, generatorConfig);
  }

  /**
   * Returns the configured fast model selector when it resolves to an available
   * model. Bare selectors stay bare and authType-qualified selectors keep their
   * authType prefix so selector-aware runtime paths can route cross-auth calls.
   */
  getFastModel({ requirePinnedEndpoint = false } = {}): string | undefined {
    const selector = this.resolveFastModelSelector();
    if (!selector) return undefined;

    const available = selector.authType
      ? this.getAllConfiguredModels([selector.authType])
      : this.getAllConfiguredModels();
    const pinnedEndpoint = this.fastModel?.trim().split('\0')[1];
    if (
      requirePinnedEndpoint &&
      pinnedEndpoint !== undefined &&
      !available.some(
        (model) =>
          model.id === selector.modelId &&
          model.baseUrl === pinnedEndpoint &&
          !model.voiceOnly &&
          !model.imageOnly &&
          !model.visionOnly,
      )
    ) {
      throw new Error(
        'Fast model is no longer configured at the selected endpoint',
      );
    }
    if (
      !available.some(
        (model) =>
          model.id === selector.modelId &&
          !model.voiceOnly &&
          !model.imageOnly &&
          !model.visionOnly,
      )
    ) {
      return undefined;
    }

    const rawSelector = resolveModelId(this.fastModel);
    if (!rawSelector?.authType) return selector.modelId;
    const qualified = `${rawSelector.authType}:${selector.modelId}`;
    const endpoint = this.pinnedAuxEndpoint(
      this.fastModel,
      selector.modelId,
      available,
    );
    return endpoint ? `${qualified}\0${endpoint}` : qualified;
  }

  /**
   * The endpoint a persisted aux selector (`authType:id\0<baseUrl>`) is pinned
   * to, in the registry-identity form consumers of the selector compare
   * against: the picker persists the row's effective baseUrl, while registry
   * keys and the forked-runtime guard use the declared one. An entry that
   * declares no endpoint needs no suffix — a bare selector resolves to it —
   * and an endpoint matching no configured entry is dropped, which keeps the
   * pre-existing first-match behaviour instead of unconfiguring the model.
   *
   * Matching is on the effective baseUrl (what the picker persists), which is
   * not unique across same-id entries: a row declaring no baseUrl shares the
   * auth type's default URL with a row that declares that same URL. When
   * several rows match, prefer the one that declared the endpoint
   * (`registryBaseUrl` set) so the pin deterministically re-attaches instead
   * of collapsing to whichever entry the config listed first. Residual
   * ambiguity: a pin on the no-declared-baseUrl row cannot be told apart from
   * a pin on the declaring row and resolves to the declaring one.
   */
  private pinnedAuxEndpoint(
    persisted: string | undefined,
    modelId: string,
    available: AvailableModel[],
  ): string | undefined {
    const endpoint = persisted?.trim().split('\0')[1];
    if (!endpoint) return undefined;
    const hits = available.filter(
      (model) => model.id === modelId && model.baseUrl === endpoint,
    );
    const matched =
      hits.find((model) => model.registryBaseUrl !== undefined) ?? hits[0];
    if (!matched) {
      this.debugLogger.warn(
        `Aux endpoint pin dropped for "${modelId}": no configured entry at ${formatVisionModelSettingForLog(endpoint)}; falling back to the first same-id match.`,
      );
      return undefined;
    }
    return matched.registryBaseUrl;
  }

  /**
   * Settings for the built-in WebSearch tool. Undefined when the feature was
   * never configured.
   */
  getWebSearchSettings(): WebSearchSettings | undefined {
    return this.webSearchSettings;
  }

  /**
   * Mutable web_search call count for the current session, shared with
   * derived Configs and reset by {@link startNewSession}.
   */
  getWebSearchSessionUsage(): { calls: number } {
    return this.webSearchSessionUsage;
  }

  private resolveFastModelSelector() {
    if (!this.fastModel) return undefined;
    try {
      const rawSelector = resolveModelId(this.fastModel);
      if (!rawSelector) return undefined;
      if (rawSelector.authType) return rawSelector;

      const currentAuthType = this.getContentGeneratorConfig()?.authType;
      if (!currentAuthType) {
        this.debugLogger.debug(
          'No active auth type; skipping bare fast model resolution',
        );
        return undefined;
      }

      return resolveModelId(this.fastModel, {
        currentAuthType,
        getAvailableModels: () =>
          this.getAllConfiguredModels([currentAuthType]),
      });
    } catch {
      return undefined;
    }
  }

  /**
   * Update the fast model at runtime (e.g., when the user runs `/model --fast <model>`).
   * Pass undefined or an empty string to clear the fast model override.
   */
  setFastModel(model: string | undefined): void {
    this.fastModel = model || undefined;
  }

  getAdvisorMaxUses(): number {
    return this.advisorMaxUses;
  }

  getAdvisorUseCount(): number {
    return this.advisorUsage.calls;
  }

  tryConsumeAdvisorUse(): boolean {
    if (
      this.advisorMaxUses > 0 &&
      this.advisorUsage.calls >= this.advisorMaxUses
    )
      return false;
    this.advisorUsage.calls += 1;
    return true;
  }

  getAdvisorModel(): string | undefined {
    return this.advisorModel;
  }

  async setAdvisorModel(model: string | undefined): Promise<boolean> {
    const normalizedModel = normalizeAdvisorModel(model);
    if (normalizedModel && this.getDisabledTools().has(ToolNames.ADVISOR)) {
      return false;
    }

    this.advisorModel = normalizedModel;
    if (!this.initialized || !this.toolRegistry) {
      return true;
    }

    await this.syncAdvisorToolRegistration(this.toolRegistry);
    await this.llmClient?.setTools();
    return true;
  }

  /**
   * Update the vision bridge model at runtime (e.g. `/model --vision <model>`).
   * Pass undefined or an empty string to clear the override and fall back to
   * same-provider auto-select.
   */
  setVisionModel(model: string | undefined): void {
    this.visionModel = model || undefined;
  }

  /**
   * Resolve the compaction model for chat compression (auto-compaction).
   * Priority: compactionModel (if set) → main model.
   */
  getCompactionModel(): string | undefined {
    const selector = this.resolveCompactionModelSelector();
    if (selector) {
      const available = selector.authType
        ? this.getAllConfiguredModels([selector.authType])
        : this.getAllConfiguredModels();
      if (
        !available.some(
          (m) =>
            m.id === selector.modelId &&
            !m.fastOnly &&
            !m.voiceOnly &&
            !m.imageOnly &&
            !m.visionOnly,
        )
      ) {
        return undefined;
      }
      const rawSelector = resolveModelId(this.compactionModel);
      if (!rawSelector?.authType) return selector.modelId;
      const qualified = `${rawSelector.authType}:${selector.modelId}`;
      const endpoint = this.pinnedAuxEndpoint(
        this.compactionModel,
        selector.modelId,
        available,
      );
      return endpoint ? `${qualified}\0${endpoint}` : qualified;
    }
    return this.getModel();
  }

  private resolveCompactionModelSelector() {
    if (!this.compactionModel) return undefined;
    try {
      const rawSelector = resolveModelId(this.compactionModel);
      if (!rawSelector) return undefined;
      if (rawSelector.authType) return rawSelector;

      const currentAuthType = this.getContentGeneratorConfig()?.authType;
      if (!currentAuthType) {
        this.debugLogger.debug(
          'No active auth type; skipping bare compaction model resolution',
        );
        return undefined;
      }

      return resolveModelId(this.compactionModel, {
        currentAuthType,
        getAvailableModels: () =>
          this.getAllConfiguredModels([currentAuthType]),
      });
    } catch {
      return undefined;
    }
  }

  /**
   * Update the compaction model at runtime (e.g. `/model --compaction <model>`).
   * Pass undefined or an empty string to clear the override and fall back to
   * the main model.
   */
  setCompactionModel(model: string | undefined): void {
    this.compactionModel = model || undefined;
  }

  /**
   * Update the image generation model and make the tool available immediately
   * when the selected provider route is valid.
   */
  async setImageModel(model: string | undefined): Promise<void> {
    this.imageModel = model || undefined;
    if (!this.initialized || !this.toolRegistry) {
      return;
    }
    if (this.isImageGenerationEnabled()) {
      await this.registerImageGenerationTool(this.toolRegistry);
      await this.toolRegistry.ensureTool(ToolNames.IMAGE_GEN);
    }
    await this.llmClient.setTools();
  }

  /**
   * Return the ordered list of fallback model IDs configured for this session.
   * The list is already normalized (deduplicated, capped at 3, blanks removed).
   * Returns an empty array when no fallbacks are configured.
   */
  getModelFallbacks(): readonly string[] {
    return this.modelFallbacks;
  }

  /**
   * Whether the model fallback chain should consult the per-session model
   * health ledger (experimental, opt-in). When false the chain behaves exactly
   * as it did before the ledger existed.
   */
  isModelAvailabilityTrackingEnabled(): boolean {
    return this.modelAvailabilityTracking;
  }

  /**
   * Session-scoped model health ledger, created lazily. Only consulted when
   * `isModelAvailabilityTrackingEnabled()` is true.
   */
  getModelAvailabilityService(): ModelAvailabilityService {
    this.modelAvailabilityService ??= new ModelAvailabilityService();
    return this.modelAvailabilityService;
  }

  /**
   * Read the active reasoning-effort tier from the live content-generator
   * config. Returns undefined when thinking is disabled (`reasoning: false`) or
   * no tier is set (the model/provider default applies).
   */
  getReasoningEffort(): ReasoningEffort | undefined {
    const reasoning = this.getContentGeneratorConfig()?.reasoning;
    // `!reasoning` already covers both `false` and `undefined` (both falsy).
    if (!reasoning) {
      return undefined;
    }
    return reasoning.effort;
  }

  /**
   * Return a higher-priority static DashScope knob that shadows the current
   * global effort on the tiered-effort Qwen families (qwen3.8-max, the
   * invitation-only latest-series previews, and qwen4), so interactive
   * callers can report the effective outcome instead of confirming a tier
   * that will not reach the wire. The provider resolves extra_body before
   * samplingParams before the unified reasoning setting; same-layer explicit
   * effort still wins budget.
   */
  getReasoningEffortOverride(): ReasoningEffortOverride | undefined {
    const cfg = this.getContentGeneratorConfig();
    if (!cfg || !DashScopeOpenAICompatibleProvider.isDashScopeProvider(cfg)) {
      return undefined;
    }

    const configuredReasoning = resolveReasoningForModel(this, cfg);
    const model = getRequestModel(cfg);
    const tieredModel = isTieredEffortWireModel(model, configuredReasoning);
    if (!tieredModel) return undefined;

    const currentEffort = this.getReasoningEffort();
    const selected = selectDashScopeThinkingKnob(
      model,
      cfg.extra_body,
      cfg.samplingParams,
      currentEffort,
      tieredModel,
    );
    if (
      !selected ||
      selected.source === 'reasoning' ||
      (selected.field === 'reasoning_effort' &&
        selected.value === currentEffort)
    ) {
      return undefined;
    }
    if (selected.field === 'enable_thinking' && selected.value === true) {
      // An on-switch never blocks the tier — the wire drops the switch and
      // ships it — so only a request-level effort override can still shadow
      // the current tier from under it.
      if (selected.source !== 'extra_body') {
        return undefined;
      }
      const below = selectDashScopeThinkingKnob(
        model,
        undefined,
        cfg.samplingParams,
        currentEffort,
        tieredModel,
      );
      if (
        below?.source === 'samplingParams' &&
        below.field === 'reasoning_effort' &&
        below.value !== currentEffort
      ) {
        return { source: below.source, field: below.field };
      }
      return undefined;
    }
    return { source: selected.source, field: selected.field };
  }

  /**
   * Update the reasoning-effort tier at runtime (e.g. `/effort high`). The
   * request pipeline reads `reasoning.effort` per request, so mutating the live
   * config in place takes effect on the next turn without an auth refresh.
   * Provider adapters clamp the tier to what the active model supports. Pass
   * undefined to clear the override and fall back to the model/provider default.
   *
   * No-op when thinking is explicitly disabled (`reasoning: false`) so effort
   * cannot silently re-enable it.
   */
  setReasoningEffort(effort: ReasoningEffort | undefined): void {
    // One rule for every config that carries the tier; a workflow agent's own
    // config goes through the same helper (see setGeneratorReasoningEffort).
    const applyEffort = (
      cfg: { reasoning?: ContentGeneratorConfig['reasoning'] } | undefined,
    ): void => {
      setGeneratorReasoningEffort(cfg, effort);
    };
    // The main session and a runtime (sub-agent) content generator may hold
    // distinct config objects; update whichever the request path reads.
    applyEffort(this.contentGeneratorConfig);
    const runtimeCfg = getRuntimeContentGenerator()?.contentGeneratorConfig;
    if (runtimeCfg && runtimeCfg !== this.contentGeneratorConfig) {
      applyEffort(runtimeCfg);
    }
    if (this.modelPreferences === undefined || this.workspaceModelPreferences) {
      // Keep the rebuildable source in sync so a later refreshAuth keeps the tier.
      applyEffort(this.modelsConfig?.getGenerationConfig());
    } else if (
      this.modelPreferenceDefaults &&
      this.contentGeneratorConfig?.reasoning !== false
    ) {
      this.modelPreferenceSessionEffort = {
        key: this.modelPreferenceDefaults.key,
        effort,
      };
    }
  }

  /**
   * Whether `model` is the same entry as the current primary model — matched on
   * the provider identity (auth type, and baseUrl when both carry one), not just
   * the bare id. The vision bridge must never route at the primary (it's the
   * text-only model the bridge works around), but a cross-provider namesake —
   * the same bare id on another provider/endpoint, e.g. `anthropic:shared-model`
   * vs an `openai` `shared-model` primary — is a different model and stays
   * eligible. When the primary's auth type is unknown we can't disambiguate, so
   * fall back to a conservative bare-id match (never risk hitting the primary).
   */
  isCurrentPrimaryModel(model: AvailableModel): boolean {
    if (model.id !== this.getModel()) return false;
    const cfg = this.getContentGeneratorConfig();
    const primaryAuthType = cfg?.authType;
    if (primaryAuthType === undefined) return true;
    if (model.authType !== primaryAuthType) return false;
    const primaryBaseUrl = cfg?.baseUrl;
    if (primaryBaseUrl !== undefined && model.baseUrl !== undefined) {
      return model.baseUrl === primaryBaseUrl;
    }
    return true;
  }

  /**
   * Resolve the user's explicit `visionModel` (set via `/model --vision`) into a
   * bridge selection. The selected id is auth-qualified so `runSideQuery`
   * resolves the exact provider route; the endpoint is looked up for the egress
   * notice. Returns `undefined` (so the caller falls back to
   * same-provider auto-select) when no explicit model is set, the selector can't
   * be parsed, the pinned model isn't actually configured, or it points at the
   * text-only primary itself — those guards keep a stale/typo'd pin from firing
   * the bridge at an unreachable, or non-image-capable, model.
   */
  private resolveVisionModelSelection():
    | VisionBridgeModelSelection
    | undefined {
    if (!this.visionModel) return undefined;
    const visionModelForLog = formatVisionModelSettingForLog(this.visionModel);
    const parsedSetting = parseVisionModelSetting(this.visionModel);
    if (!parsedSetting) {
      this.debugLogger.warn(
        `vision model pin '${visionModelForLog}' could not be parsed; falling back to auto-select`,
      );
      return undefined;
    }
    let selector;
    try {
      selector = resolveModelId(parsedSetting.selector);
    } catch {
      this.debugLogger.warn(
        `vision model pin '${visionModelForLog}' could not be parsed; falling back to auto-select`,
      );
      return undefined;
    }
    if (!selector) {
      this.debugLogger.warn(
        `vision model pin '${visionModelForLog}' resolved to no selector; falling back to auto-select`,
      );
      return undefined;
    }
    // Each guard below silently drops the pin (the hardest failure mode to
    // debug, hence the warn): skip selector-only models (a `settings.json`
    // pin can bypass the slash command's filter), and never route the bridge at
    // the primary entry itself (the text-only model the bridge works around) —
    // via the provider-aware identity check so a cross-provider namesake stays
    // eligible.
    const routeMatches = this.getAllConfiguredModels().filter(
      (m) =>
        m.id === selector.modelId &&
        (!selector.authType || m.authType === selector.authType) &&
        (!parsedSetting.baseUrl || m.baseUrl === parsedSetting.baseUrl) &&
        !m.fastOnly &&
        !m.voiceOnly &&
        !m.imageOnly &&
        !this.isCurrentPrimaryModel(m),
    );
    if (routeMatches.length > 1) {
      this.debugLogger.warn(
        `vision model pin '${visionModelForLog}' matched multiple configured routes; falling back to auto-select`,
      );
      return undefined;
    }
    const match = routeMatches[0];
    if (!match) {
      this.debugLogger.warn(
        `vision model pin '${visionModelForLog}' did not match a usable configured model ` +
          `(removed, mistyped, selector-only, or the primary itself); falling back to auto-select`,
      );
      return undefined;
    }
    const agentCapable = isFullTurnVisionCapable(match);
    return {
      id: getQualifiedVisionModelId(match),
      ...((parsedSetting.baseUrl ?? match.baseUrl) && {
        baseUrl: parsedSetting.baseUrl ?? match.baseUrl,
      }),
      ...(agentCapable && { agentCapable: true }),
    };
  }

  /**
   * The vision bridge model: the explicit `visionModel` (`/model --vision`) when
   * set, otherwise an auto-picked image-capable model on the SAME provider as
   * the text-only primary (see {@link selectVisionBridgeModel} — auto-select
   * never reaches across providers; an explicit override may). `runSideQuery`
   * resolves the chosen model's credentials by id.
   *
   * @returns The bridge model selection, or `undefined`.
   */
  getDefaultVisionBridgeModel(): VisionBridgeModelSelection | undefined {
    const explicit = this.resolveVisionModelSelection();
    if (explicit) return explicit;
    const contentGeneratorConfig = this.getContentGeneratorConfig();
    return selectVisionBridgeModel(
      this.getModel(),
      this.getAllConfiguredModels(),
      {
        authType: contentGeneratorConfig?.authType,
        baseUrl: contentGeneratorConfig?.baseUrl,
      },
    );
  }

  /**
   * Per-attempt timeout in milliseconds for the vision bridge transcription
   * call. Resolves the `visionBridgeTimeoutMs` setting; `undefined` means the
   * bridge's built-in default applies.
   */
  getVisionBridgeTimeoutMs(): number | undefined {
    return this.visionBridgeTimeoutMs;
  }

  /**
   * Update the vision bridge timeout at runtime (`/model --vision --timeout`).
   * Values the constructor would reject fall back to the built-in default.
   */
  setVisionBridgeTimeoutMs(timeoutMs: number | undefined): void {
    this.visionBridgeTimeoutMs = normalizeVisionBridgeTimeoutMs(timeoutMs);
  }

  /**
   * Set model programmatically (e.g., VLM auto-switch, fallback).
   * Delegates to ModelsConfig.
   */
  async setModel(
    newModel: string,
    metadata?: { reason?: string; context?: string },
  ): Promise<void> {
    await this.modelsConfig.setModel(newModel, metadata);
    // Also update contentGeneratorConfig for hot-update compatibility
    if (this.contentGeneratorConfig) {
      this.contentGeneratorConfig.model = newModel;
    }
    this.notifyModelChangeListeners();
  }

  /**
   * Handle model change from ModelsConfig.
   * This updates the content generator config with the new model settings.
   */
  private async handleModelChange(
    authType: AuthType,
    requiresRefresh: boolean,
    initializeIfNeeded?: boolean,
  ): Promise<void> {
    this.initialResolvedAuthType = undefined;
    if (!this.contentGeneratorConfig) {
      if (initializeIfNeeded || authType === AuthType.QWEN_SUBSCRIPTION)
        await this.refreshAuth(authType);
      return;
    }

    // Callers without model preferences keep the legacy live effort across
    // both the hot-update path and a full generator rebuild.
    const priorWorkspacePreference =
      this.hasWorkspaceModelReasoningPreference();
    const priorReasoningEffort =
      this.modelPreferences === undefined ||
      (this.workspaceModelPreferences && !priorWorkspacePreference)
        ? this.getReasoningEffort()
        : undefined;

    // Keep full history (including thought parts) on model switch.
    // Some OpenAI-compatible reasoning models (e.g. DeepSeek) require
    // reasoning_content to be preserved across turns.

    // Hot update path: only supported for qwen-oauth.
    // For other auth types we always refresh to recreate the ContentGenerator.
    //
    // Rationale:
    // - Non-qwen providers may need to re-validate credentials / baseUrl / envKey.
    // - ModelsConfig.applyResolvedModelDefaults can clear or change credentials sources.
    // - Refresh keeps runtime behavior consistent and centralized.
    if (authType === AuthType.QWEN_OAUTH && !requiresRefresh) {
      const { config, sources } = resolveContentGeneratorConfigWithSources(
        this,
        authType,
        this.modelsConfig.getGenerationConfig(),
        this.modelsConfig.getGenerationConfigSources(),
        {
          strictModelProvider:
            this.modelsConfig.isStrictModelProviderSelection(),
        },
      );
      const preferenceDefaults = this.captureModelPreferenceDefaults(
        config,
        sources,
      );
      this.modelPreferenceDefaults = preferenceDefaults;
      if (preferenceDefaults) {
        const applyReasoning =
          !this.workspaceModelPreferences ||
          priorWorkspacePreference ||
          this.hasWorkspaceModelReasoningPreference();
        this.applyModelPreferences(config, sources, preferenceDefaults, {
          contextWindow: true,
          reasoning: applyReasoning,
        });
        if (applyReasoning) {
          this.contentGeneratorConfig.reasoning = config.reasoning;
          this.contentGeneratorConfigSources['reasoning'] =
            sources['reasoning'];
        }
      }

      // Hot-update fields (qwen-oauth models share the same auth + client).
      // The reasoning update above is conditional so legacy callers retain
      // their live tier when switching models.
      this.contentGeneratorConfig.reasoningRouteBaseUrl =
        config.reasoningRouteBaseUrl;
      this.contentGeneratorConfig.model = config.model;
      this.contentGeneratorConfig.samplingParams = config.samplingParams;
      this.contentGeneratorConfig.contextWindowSize = config.contextWindowSize;
      this.contentGeneratorConfig.enableCacheControl =
        config.enableCacheControl;
      // Read by the DashScope metadata gate off this same object, so a
      // per-model override has to travel with the switch like the cache flags.
      this.contentGeneratorConfig.enableRequestMetadata =
        config.enableRequestMetadata;
      this.contentGeneratorConfig.forceGlobalCacheScope =
        config.forceGlobalCacheScope;
      this.contentGeneratorConfig.cacheRetention = config.cacheRetention;
      this.contentGeneratorConfig.cacheRetentionByBlock =
        config.cacheRetentionByBlock;
      this.contentGeneratorConfig.splitToolMedia = config.splitToolMedia;
      this.contentGeneratorConfig.toolResultContentFormat =
        config.toolResultContentFormat;
      // Modalities are model-derived: a hot switch between oauth models with
      // different image support must update them, or the vision-bridge gate and
      // image-stripping read the previous model's modalities.
      this.contentGeneratorConfig.modalities = config.modalities;
      this.contentGeneratorConfig.imageDetail = config.imageDetail;

      if ('model' in sources) {
        this.contentGeneratorConfigSources['model'] = sources['model'];
      }
      if ('modalities' in sources) {
        this.contentGeneratorConfigSources['modalities'] =
          sources['modalities'];
      }
      if ('imageDetail' in sources) {
        this.contentGeneratorConfigSources['imageDetail'] =
          sources['imageDetail'];
      }
      if ('samplingParams' in sources) {
        this.contentGeneratorConfigSources['samplingParams'] =
          sources['samplingParams'];
      }
      if ('enableCacheControl' in sources) {
        this.contentGeneratorConfigSources['enableCacheControl'] =
          sources['enableCacheControl'];
      }
      if ('enableRequestMetadata' in sources) {
        this.contentGeneratorConfigSources['enableRequestMetadata'] =
          sources['enableRequestMetadata'];
      }
      if ('forceGlobalCacheScope' in sources) {
        this.contentGeneratorConfigSources['forceGlobalCacheScope'] =
          sources['forceGlobalCacheScope'];
      }
      if ('cacheRetention' in sources) {
        this.contentGeneratorConfigSources['cacheRetention'] =
          sources['cacheRetention'];
      }
      if ('cacheRetentionByBlock' in sources) {
        this.contentGeneratorConfigSources['cacheRetentionByBlock'] =
          sources['cacheRetentionByBlock'];
      }
      if ('contextWindowSize' in sources) {
        this.contentGeneratorConfigSources['contextWindowSize'] =
          sources['contextWindowSize'];
      }
      if ('splitToolMedia' in sources) {
        this.contentGeneratorConfigSources['splitToolMedia'] =
          sources['splitToolMedia'];
      }
      if ('toolResultContentFormat' in sources) {
        this.contentGeneratorConfigSources['toolResultContentFormat'] =
          sources['toolResultContentFormat'];
      }
      if (
        priorReasoningEffort &&
        !this.hasWorkspaceModelReasoningPreference()
      ) {
        this.setReasoningEffort(priorReasoningEffort);
      }
      resetPreloadedContentGenerator(this.contentGenerator);
      return;
    }

    // Full refresh path. `refreshAuth` re-applies the reasoning effort it
    // captures, but on a model *switch* that capture is already stale: the
    // preceding switchModel() ran applyResolvedModelDefaults(), which overwrote
    // modelsConfig's `reasoning` with the new model's preset (undefined for most
    // models), BEFORE this callback fires. So refreshAuth reads `undefined` and
    // cannot restore the tier. Re-apply here from `priorReasoningEffort`, which
    // we captured off the still-intact live contentGeneratorConfig above. This is
    // a no-op when the new model disables thinking (`reasoning: false`), since
    // setReasoningEffort() skips that case and never silently re-enables it.
    await this.refreshAuth(authType);
    if (priorReasoningEffort && !this.hasWorkspaceModelReasoningPreference()) {
      this.setReasoningEffort(priorReasoningEffort);
    }
  }

  /**
   * Get available models for the current authType.
   * Delegates to ModelsConfig.
   */
  getAvailableModels(): AvailableModel[] {
    return this.modelsConfig.getAvailableModels();
  }

  /**
   * Get available models for a specific authType.
   * Delegates to ModelsConfig.
   */
  getAvailableModelsForAuthType(authType: AuthType): AvailableModel[] {
    return this.modelsConfig.getAvailableModelsForAuthType(authType);
  }

  /**
   * Get all configured models across authTypes.
   * Delegates to ModelsConfig.
   */
  getAllConfiguredModels(authTypes?: AuthType[]): AvailableModel[] {
    return this.modelsConfig.getAllConfiguredModels(authTypes);
  }

  /**
   * The managed endpoint allowlist (`model.allowedBaseUrls`) in effect at boot,
   * or undefined when no policy is configured. Exposed so the advisor-model
   * availability check can name the setting in its error message (issue #12805,
   * review R1-16: the error never named the setting).
   */
  getAllowedModelBaseUrls(): readonly string[] | undefined {
    return this.allowedModelBaseUrls;
  }

  /**
   * Whether the operator disabled the built-in Qwen OAuth personal-login
   * models (model.qwenOAuthBuiltinsDisabled). The derived-generator gate
   * (buildInheritedAgentContentGeneratorConfig) re-applies the resolver's
   * qwen-oauth policy with this flag (issue #12805).
   */
  getQwenOAuthBuiltinsDisabled(): boolean {
    return this.qwenOAuthBuiltinsDisabled === true;
  }

  /**
   * Whether the managed allowlist in effect came from workspace scope only:
   * the derived-generator gate then exempts the qwen-oauth dynamic endpoint
   * the same way the resolution gate does (issue #12805).
   */
  getAllowedBaseUrlsWorkspaceOnly(): boolean {
    return this.allowedBaseUrlsWorkspaceOnly === true;
  }

  /**
   * Models dropped from the registry by the managed endpoint allowlist, with
   * the resolved baseUrl each was judged against. Read-only diagnostics view;
   * empty when no policy dropped anything.
   */
  getAllowlistDroppedModels(): AllowlistDroppedModel[] {
    return this.modelsConfig.getAllowlistDroppedModels();
  }

  /**
   * Get the fully resolved provider model config (generationConfig defaults
   * applied) for a specific modelProviders entry.
   * Delegates to ModelsConfig.
   */
  getResolvedModelConfig(
    authType: AuthType,
    modelId: string,
    baseUrl?: string,
  ): ResolvedModelConfig | undefined {
    return this.modelsConfig.getResolvedModel(authType, modelId, baseUrl);
  }

  /**
   * Get the currently active runtime model snapshot.
   * Delegates to ModelsConfig.
   */
  getActiveRuntimeModelSnapshot(): RuntimeModelSnapshot | undefined {
    return this.modelsConfig.getActiveRuntimeModelSnapshot();
  }

  /**
   * Switch authType+model.
   * Supports both registry-backed models and runtime model snapshots.
   *
   * For runtime models, the modelId should be in format `$runtime|${authType}|${modelId}`.
   * This triggers a refresh of the ContentGenerator when required (always on authType changes).
   * For qwen-oauth model switches that are hot-update safe, this may update in place.
   *
   * @param authType - Target authentication type
   * @param modelId - Target model ID (or `$runtime|${authType}|${modelId}` for runtime models)
   * @param options - Additional options like requireCachedCredentials
   */
  async switchModel(
    authType: AuthType,
    modelId: string,
    options?: ModelSwitchOptions,
  ): Promise<void> {
    await this.modelsConfig.switchModel(authType, modelId, options);
    this.notifyModelChangeListeners();
  }

  getMaxSessionTurns(): number {
    return this.maxSessionTurns;
  }

  /**
   * The autonomous spend window armed on each new Goal, as the runtime's
   * `tokenBudgetGrant`: a positive integer, or `Infinity` when the operator
   * set `goalTokenBudget` to `0` or `-1` (Goals then run unbounded).
   */
  getGoalTokenBudgetGrant(): number {
    return this.goalTokenBudgetGrant;
  }

  /**
   * The Goal-turn window armed on each new Goal, as the runtime's
   * `turnBudgetGrant`: a positive integer, or `Infinity` when no ceiling is
   * configured (the default).
   */
  getGoalTurnBudgetGrant(): number {
    return this.goalTurnBudgetGrant;
  }

  /**
   * The active-time window armed on each new Goal, in milliseconds, as the
   * runtime's `activeTimeBudgetGrantMs`: a positive number, or `Infinity`
   * when no ceiling is configured (the default).
   */
  getGoalActiveTimeBudgetGrantMs(): number {
    return this.goalActiveTimeBudgetGrantMs;
  }

  getMaxSubagentDepth(): number {
    return this.maxSubagentDepth;
  }

  getMaxWallTimeSeconds(): number {
    return this.maxWallTimeSeconds;
  }

  getMaxToolCalls(): number {
    return this.maxToolCalls;
  }

  getClearContextOnIdle(): ClearContextOnIdleSettings {
    return this.clearContextOnIdle;
  }

  getSessionTokenLimit(): number {
    return this.sessionTokenLimit;
  }

  getEmbeddingModel(): string {
    return this.embeddingModel;
  }

  getSandbox(): SandboxConfig | undefined {
    return this.sandbox;
  }

  isRestrictiveSandbox(): boolean {
    const sandboxConfig = this.getSandbox();
    const seatbeltProfile = process.env['SEATBELT_PROFILE'];
    return (
      !!sandboxConfig &&
      sandboxConfig.command === 'sandbox-exec' &&
      !!seatbeltProfile &&
      seatbeltProfile.startsWith('restrictive-')
    );
  }

  getTargetDir(): string {
    return this.targetDir;
  }

  private getCurrentSessionArtifactMoves(
    oldStorage: Storage,
    newStorage: Storage,
  ): Array<{ from: string; to: string }> {
    const oldChatsDir = path.join(oldStorage.getProjectDir(), 'chats');
    const newChatsDir = path.join(newStorage.getProjectDir(), 'chats');
    return [
      `${this.sessionId}.jsonl`,
      `${this.sessionId}.prompt-time.json`,
      `${this.sessionId}.runtime.json`,
      `${this.sessionId}.worktree.json`,
      `${this.sessionId}.pr.json`,
      `${this.sessionId}.title.json`,
      `${this.sessionId}.branch.json`,
      `${this.sessionId}.artifacts.json`,
      `${this.sessionId}.goal.json`,
    ].map((fileName) => ({
      from: path.join(oldChatsDir, fileName),
      to: path.join(newChatsDir, fileName),
    }));
  }

  private moveFile(from: string, to: string): void {
    try {
      fs.renameSync(from, to);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
        throw error;
      }
      let copied = false;
      try {
        fs.copyFileSync(from, to);
        copied = true;
        fs.unlinkSync(from);
      } catch (fallbackError) {
        if (copied) {
          try {
            fs.unlinkSync(to);
          } catch {
            // Best-effort cleanup; surface the original fallback failure.
          }
        }
        throw fallbackError;
      }
    }
  }

  private moveCurrentSessionArtifacts(
    oldStorage: Storage,
    newStorage: Storage,
  ): void {
    const moved: Array<{ from: string; to: string }> = [];
    for (const { from, to } of this.getCurrentSessionArtifactMoves(
      oldStorage,
      newStorage,
    )) {
      if (!fs.existsSync(from)) {
        continue;
      }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      try {
        this.moveFile(from, to);
        moved.push({ from, to });
      } catch (error) {
        for (const movedArtifact of moved.reverse()) {
          try {
            fs.mkdirSync(path.dirname(movedArtifact.from), {
              recursive: true,
            });
            this.moveFile(movedArtifact.to, movedArtifact.from);
          } catch (rollbackError) {
            this.debugLogger.warn(
              'Failed to roll back moved session artifact',
              rollbackError,
            );
          }
        }
        throw error;
      }
    }
  }

  private async prepareSessionArtifactMigration(
    oldStorage: Storage,
    newStorage: Storage,
    oldDir: string,
    opts?: { skipProcessChdir?: boolean },
  ): Promise<void> {
    try {
      this.chatRecordingService?.finalize();
      await this.chatRecordingService?.flush();
    } catch (error) {
      this.debugLogger.debug(
        'Continuing session artifact migration after chat recording settle failed:',
        error,
      );
    }
    await this.flushRuntimeStatusWrites();
    try {
      this.moveCurrentSessionArtifacts(oldStorage, newStorage);
    } catch (error) {
      if (!opts?.skipProcessChdir) {
        try {
          process.chdir(oldDir);
        } catch (rollbackError) {
          this.debugLogger.warn(
            'Failed to roll back working directory after session artifact migration failed',
            rollbackError,
          );
        }
      }
      throw error;
    }
  }

  async relocateWorkingDirectory(
    newDir: string,
    expectedCanonicalDir?: string,
    opts?: { skipProcessChdir?: boolean; skipArtifactMigration?: boolean },
  ): Promise<{
    memoryRefreshError?: unknown;
    mcpRefreshError?: unknown;
  }> {
    if (this.shellExecutionSandbox) {
      assertShellSandboxCwd(this.shellExecutionSandbox, path.resolve(newDir));
    }
    if (isDerivedConfig(this)) {
      throw new Error('Derived Configs cannot relocate working directories');
    }
    if (this.sessionExecutionEngine === 'managed') {
      // Its Runtime worker is bound to the directory it was admitted in.
      throw new Error('A Managed session cannot change its directory.');
    }
    if (
      !opts?.skipArtifactMigration &&
      this.chatRecordingService?.hasWriteOwnership()
    ) {
      throw new SessionWriterUnavailableError();
    }
    const oldDir = opts?.skipProcessChdir
      ? this.cwd
      : fs.realpathSync(process.cwd());
    const targetPath = path.resolve(newDir);
    const expected = expectedCanonicalDir ?? fs.realpathSync(targetPath);
    if (!fs.statSync(targetPath).isDirectory()) {
      throw new Error(`Path is not a directory: ${targetPath}`);
    }
    const workspaceDirectories = WorkspaceContext.resolveRootDirectories(
      expected,
      this.explicitIncludeDirectories,
    );

    if (!opts?.skipProcessChdir) {
      process.chdir(targetPath);
      const actualCwd = fs.realpathSync(process.cwd());
      if (actualCwd !== expected) {
        process.chdir(oldDir);
        throw new Error(
          `Changed directory to ${actualCwd}, expected ${expected}.`,
        );
      }
    } else {
      // ACP path: validate realpath matches expected without calling
      // process.chdir — guards against TOCTOU swaps between the trust
      // check and the config state update.
      const actualCanonical = fs.realpathSync(targetPath);
      if (actualCanonical !== expected) {
        throw new Error(
          `Realpath mismatch: resolved ${actualCanonical}, expected ${expected}.`,
        );
      }
    }

    const oldStorage = this.storage;
    if (!opts?.skipArtifactMigration) {
      const newStorage = new Storage(expected, this.sessionRuntimeBaseDir);
      await this.prepareSessionArtifactMigration(
        oldStorage,
        newStorage,
        oldDir,
        opts,
      );
      this.storage = newStorage;
      this.chatRecordingService?.resetStoragePaths();
    }

    this.backgroundTaskRegistry.disposeResidentAgents();
    const worktreeRoot = this.projectMemoryBinding?.worktreeRoot;
    if (worktreeRoot && !isSubpath(worktreeRoot, expected)) {
      this.projectMemoryBinding = undefined;
    }
    this.targetDir = expected;
    this.cwd = expected;
    await this.hookSystem?.refreshFileWatchingForWorkingDirectory();
    resetPreloadedContentGenerator(this.contentGenerator);
    await this.refreshCurrentRuntimeStatus(expected);
    this.workspaceContext.applyRootDirectories(workspaceDirectories);
    this.fileDiscoveryService = null;
    // The pr-bound callback is registered once at session init; relocation
    // resets the service, so carry it onto the replacement instance — a
    // later `gh pr create` in this session must still reach the bridge.
    const sessionPrBoundCallback =
      this.sessionService?.getSessionPrBoundCallback();
    const sessionGoalChangedCallback =
      this.sessionService?.getSessionGoalChangedCallback();
    this.sessionService = undefined;
    if (sessionPrBoundCallback) {
      this.getSessionService().setSessionPrBoundCallback(
        sessionPrBoundCallback,
      );
    }
    if (sessionGoalChangedCallback) {
      this.getSessionService().setSessionGoalChangedCallback(
        sessionGoalChangedCallback,
      );
    }
    this.fileHistoryService = undefined;
    this.getFileReadCache().clear();
    this.memoryRecallMode = 'legacy';
    this.memoryCorpusRevision = '';
    this.memoryRecallModeInitialized = false;
    // The prompt was built for the previous workspace's roots; when the
    // refresh below throws (returned as memoryRefreshError), nothing
    // reassigns it, and the stale text keeps routing to search_memory while
    // the reset mode leaves that tool undeclared.
    this.autoMemoryPrompt = '';
    this.autoMemoryContext = '';

    let memoryRefreshError: unknown;
    try {
      await this.refreshHierarchicalMemory();
    } catch (error) {
      memoryRefreshError = error;
    }

    let mcpRefreshError: unknown;
    try {
      await this.waitForMcpReady();
      await this.refreshMcpServers();
    } catch (error) {
      mcpRefreshError = error;
    }

    return {
      ...(memoryRefreshError !== undefined && { memoryRefreshError }),
      ...(mcpRefreshError !== undefined && { mcpRefreshError }),
    };
  }

  /**
   * Stashes a one-shot context message that the next user prompt will
   * inject into the model (see {@link pendingStartupWorktreeNotice}). Called
   * from `llm.tsx` right after `loadCliConfig` when `--worktree` produced
   * a valid worktree. Pass `null` to clear (rarely needed).
   */
  setPendingStartupWorktreeNotice(notice: string | null): void {
    this.pendingStartupWorktreeNotice = notice;
  }

  /**
   * Reads and clears the pending startup-worktree notice. Returns `null`
   * when nothing is stashed (the common case). Each entry point (TUI /
   * headless / ACP) calls this on the model's first prompt; a non-null
   * return means the entry point should NOT additionally call
   * `restoreWorktreeContext()` for that prompt — startup overrides resume.
   */
  consumePendingStartupWorktreeNotice(): string | null {
    const v = this.pendingStartupWorktreeNotice;
    this.pendingStartupWorktreeNotice = null;
    return v;
  }

  getProjectRoot(): string {
    return this.targetDir;
  }

  getUserSettingsPath(): string {
    return this.userSettingsPath;
  }

  bindProjectMemoryToWorkspace(
    memoryBaseDir = this.projectMemoryBaseDir,
  ): void {
    this.projectMemoryBinding = {
      owner: { cwd: this.storage.getProjectRoot(), memoryBaseDir },
    };
  }

  bindProjectMemoryToWorktree(root: string, owner: ProjectMemoryOwner): void {
    this.projectMemoryBinding = { owner, worktreeRoot: root };
  }

  getProjectMemoryOwner(): ProjectMemoryOwner {
    return (
      this.projectMemoryBinding?.owner ?? {
        cwd: this.getProjectRoot(),
        memoryBaseDir: this.projectMemoryBaseDir,
      }
    );
  }

  getProjectAutoMemoryRoot(): string {
    return getAutoMemoryRoot(
      this.getProjectRoot(),
      this.getProjectMemoryOwner(),
    );
  }

  getCwd(): string {
    return this.targetDir;
  }

  getWorkspaceContext(): WorkspaceContext {
    return this.workspaceContext;
  }

  getToolRegistry(): ToolRegistry {
    return this.toolRegistry;
  }

  /**
   * Shuts down the Config and releases all resources.
   * This method is idempotent and safe to call multiple times.
   * It handles the case where initialization was not completed.
   */
  async shutdown(options?: {
    shutdownTelemetry?: boolean;
    skipSessionWriter?: boolean;
    strictResourceCleanup?: boolean;
  }): Promise<void> {
    // Derived Configs share parent resources; any replacement resource a profile
    // installs is owned and cleaned up by that profile.
    if (isDerivedConfig(this)) return;
    this.shutdownRequested = true;
    this.workflowModeEpoch++;
    this.workflowModeContext.retire();
    this.workflowModeListeners.clear();
    // What the session confirmed for autofix-pr ends with it: a daemon that
    // loads it again under the same id asks again.
    forgetAutofixPrSession(this.sessionId);
    void this.shutdownExecutionEnvironments().catch(() => undefined);
    this.settingsWatcher?.stopWatching();
    // Only a Config with a Runtime waits for it, so others close their
    // writer as soon as they did.
    if (this.managedRuntimeEnvironment || this.managedRuntimeClosing) {
      try {
        await this.closeManagedRuntime();
      } catch (error) {
        // A stop the registry cannot prove is reported, not fatal: M5c
        // keeps the engine quarantined on it.
        this.debugLogger.error(
          'Failed to stop the Managed Runtime worker:',
          error,
        );
      }
    }
    const closeWriter = () =>
      this.closeSessionWriter().catch((error) => {
        this.debugLogger.error(
          'Failed to release session writer lease:',
          error,
        );
      });
    const earlyWriterClose =
      !options?.skipSessionWriter &&
      this.initializationPromise !== undefined &&
      !this.initializationSucceeded
        ? closeWriter()
        : undefined;

    try {
      if (!options?.skipSessionWriter && !earlyWriterClose) {
        try {
          this.chatRecordingService?.finalize();
          await this.chatRecordingService?.flush();
        } catch {
          // Best-effort — don't block shutdown
        }
      }

      try {
        await this.shutdownResources(options?.strictResourceCleanup === true);
      } catch (error) {
        if (options?.strictResourceCleanup) throw error;
      }
    } finally {
      if (!options?.skipSessionWriter) {
        await (earlyWriterClose ?? closeWriter());
      }
      this.chatRecordingFailureListeners.clear();
      this.requestLifecycleListeners.clear();
      if (options?.shutdownTelemetry !== false && isTelemetrySdkInitialized()) {
        await shutdownTelemetry();
      }
    }
  }

  private async shutdownResources(
    waitForInitialization: boolean,
  ): Promise<void> {
    if (waitForInitialization) {
      try {
        await this.initializationPromise;
      } catch {
        // Partial initialization still needs resource cleanup.
      }
    } else if (this.initializationPromise && !this.initializationSettled) {
      this.scheduleResourceShutdownAfterInitialization();
      return;
    }
    return this.runResourceShutdown();
  }

  private scheduleResourceShutdownAfterInitialization(): void {
    if (
      this.resourceShutdownAfterInitializationScheduled ||
      !this.initializationPromise
    ) {
      return;
    }
    this.resourceShutdownAfterInitializationScheduled = true;
    void this.initializationPromise
      .then(
        () => this.runResourceShutdown(),
        () => this.runResourceShutdown(),
      )
      .catch((error) => {
        this.debugLogger.error(
          'Deferred Config resource cleanup failed:',
          error,
        );
      });
  }

  private runResourceShutdown(): Promise<void> {
    if (this.resourceShutdownPromise) {
      return this.resourceShutdownPromise;
    }
    const shutdown = this.shutdownResourcesOnce();
    this.resourceShutdownPromise = shutdown;
    const clear = () => {
      if (this.resourceShutdownPromise === shutdown) {
        this.resourceShutdownPromise = undefined;
      }
    };
    void shutdown.then(clear, clear);
    return shutdown;
  }

  private async shutdownResourcesOnce(): Promise<void> {
    this.getCodeModeSession()?.dispose();
    let resourceError: unknown;
    try {
      if (Object.hasOwn(this, 'hookSystem')) {
        await this.hookSystem?.close();
      }
      this.memoryManager.cancelMigrations();
      this.clearSessionRestoreProjection();
      // Drop this session's project-dir registry entry. It is registered during
      // initialization, so it is released here whenever that step completed —
      // in daemon mode, where one process serves many sessions, an unreleased
      // entry per session is a leak that grows for the life of the process.
      if (this.sessionProjectDirRegistered) {
        unregisterSessionProjectDir(this.sessionId);
        this.sessionProjectDirRegistered = false;
      }
      // Drop this session's model registry entry. It is registered at
      // construction (publishModelEnv), so it is released on every shutdown —
      // same daemon-mode leak rationale as the project dir above.
      unregisterSessionModel(this.sessionId);

      if (Object.hasOwn(this, 'goalRuntime')) {
        this.rejectGoalRestoreActivation?.(
          new GoalPersistenceUnavailableError('Goal runtime disposed'),
        );
        this.goalRestoreActivation = undefined;
        this.rejectGoalRestoreActivation = undefined;
        this.goalTurnHostUnbind?.();
        this.goalTurnHostUnbind = undefined;
        // Shutting down before the writer arrived: nothing will ever run
        // the deferred restore, so settle it rather than strand awaiters.
        this.settlePendingGoalRestore(
          new GoalPersistenceUnavailableError(
            'Config shut down before the session writer became available',
          ),
        );
        this.goalRuntime?.dispose();
      }

      // Stop this session's language servers before the rest of the
      // cleanup. A session Config holds its client before initialization
      // completes (loadCliConfig starts servers, then installs the client),
      // so gating on `initialized` would skip teardown exactly for the
      // sessions that die during startup; the daemon stays up and those
      // servers are the leak from #14751. Derived Configs never receive a
      // client, so the guard is the client itself. Kept out of the shared
      // try below so a stop() rejection can't skip the remaining cleanup.
      try {
        await this.lspClient?.stop?.();
      } catch (lspStopError) {
        this.debugLogger.error('Error stopping LSP client:', lspStopError);
      }

      if (this.initialized) {
        this.skillManager?.stopWatching();

        if (this.toolRegistry) {
          await this.toolRegistry.stop();
        }

        this.backgroundTaskRegistry.abortAll();
        this.monitorRegistry.abortAll({ notify: false });
        this.backgroundShellRegistry.abortAll();
        this.workflowRunRegistry.abortAll();
      }
    } catch (error) {
      resourceError = error;
      this.debugLogger.error('Error during Config shutdown:', error);
    }
    try {
      await this.shutdownExecutionEnvironments();
    } catch (cleanupError) {
      const errors =
        cleanupError instanceof AggregateError
          ? ([...cleanupError.errors] as unknown[])
          : [cleanupError];
      if (resourceError !== undefined) errors.unshift(resourceError);
      throw new AggregateError(
        errors,
        'Container execution cleanup failed during session shutdown.',
      );
    }
    if (resourceError !== undefined) throw resourceError;
    if (!this.initialized) return;
    try {
      await this.cleanupArenaRuntime();
      await this.cleanupTeamRuntime();
    } catch (error) {
      this.debugLogger.error('Error during session runtime cleanup:', error);
      throw error;
    }
  }

  getPromptRegistry(): PromptRegistry {
    return this.promptRegistry;
  }

  getResourceRegistry(): ResourceRegistry {
    return this.resourceRegistry;
  }

  getDebugMode(): boolean {
    return this.debugMode;
  }

  getQuestion(): string | undefined {
    return this.question;
  }

  getSystemPrompt(): string | undefined {
    return this.systemPrompt;
  }

  getAppendSystemPrompt(): string | undefined {
    const parts = [this.appendSystemPrompt, this.liveAppendSystemPrompt].filter(
      (part): part is string => Boolean(part?.trim()),
    );
    return parts.length > 0 ? parts.join('\n\n') : undefined;
  }

  setLiveAppendSystemPrompt(prompt: string | undefined): void {
    this.liveAppendSystemPrompt = prompt;
  }

  getOutputStyle(): OutputStyleDefinition | undefined {
    return this.outputStyle;
  }

  /**
   * Swaps the active output style. Callers that change it mid-session must
   * follow up with `LlmClient.refreshSystemInstruction()`, since the style
   * lives in the stable layer of an already-bound system instruction.
   */
  setOutputStyle(style: OutputStyleDefinition | undefined): void {
    this.outputStyle = style;
  }

  /** @deprecated Use getPermissionsAllow() instead. */
  getCoreTools(): string[] | undefined {
    if (this.shellExecutionSandbox)
      return [
        ToolNames.SHELL,
        ToolNames.TASK_STOP,
        ToolNames.READ_FILE,
        ToolNames.WRITE_FILE,
        ToolNames.EDIT,
        ToolNames.MONITOR,
        ToolNames.AGENT,
        ToolNames.EXEC,
        ToolNames.GLOB,
        ToolNames.LS,
        ToolNames.ASK_USER_QUESTION,
        ToolNames.STRUCTURED_OUTPUT,
      ];
    if (this.getBareMode()) {
      return DEFAULT_BARE_CORE_TOOLS;
    }
    return this.coreTools;
  }

  /**
   * Returns the merged allow-rules for PermissionManager.
   *
   * This merges all sources so that PermissionManager receives a single,
   * authoritative list:
   *   - settings.permissions.allow (persistent rules from all scopes)
   *   - allowedTools param (SDK / argv auto-approve list)
   *
   * Note: coreTools is intentionally excluded here — it has whitelist semantics
   * (only listed tools are registered), not auto-approve semantics. It is
   * handled separately via PermissionManager.coreToolsAllowList.
   *
   * CLI callers (loadCliConfig) already pre-merge argv into permissionsAllow
   * before constructing Config, so those fields will be empty for CLI usage.
   * SDK callers construct Config directly and rely on allowedTools.
   */
  getPermissionsAllow(): string[] {
    const base = this.permissionsAllow ?? [];
    const sdkAllow = [...(this.allowedTools ?? [])];
    if (sdkAllow.length === 0) return base.length > 0 ? base : [];
    const merged = [...base];
    for (const t of sdkAllow) {
      if (t && !merged.includes(t)) merged.push(t);
    }
    return merged;
  }

  getPermissionsAsk(): string[] {
    return this.permissionsAsk;
  }

  /**
   * Returns the `settings.tools.eager` allowlist: eager-by-default tool names
   * whose schemas remain eligible for the initial model request.
   *
   * `undefined` means "not configured — no restriction". An empty array is
   * an active allowlist that names nothing, which defers every
   * non-exempt tool. Consumed by
   * `PermissionManager.getToolRegistrationStatus` (#9827).
   */
  getEagerTools(): readonly string[] | undefined {
    return this.eagerTools;
  }

  /**
   * Returns the merged deny-rules for PermissionManager.
   *
   * Merges:
   *   - settings.permissions.deny (persistent rules from all scopes)
   *   - excludeTools param (SDK / argv blocklist)
   *
   * CLI callers pre-merge argv.excludeTools into permissionsDeny.
   */
  getPermissionsDeny(): string[] {
    const base = this.permissionsDeny ?? [];
    const sdkDeny = this.excludeTools ?? [];
    if (sdkDeny.length === 0) return base.length > 0 ? base : [];
    const merged = [...base];
    for (const t of sdkDeny) {
      if (t && !merged.includes(t)) merged.push(t);
    }
    return merged;
  }

  getToolDiscoveryCommand(): string | undefined {
    return this.toolDiscoveryCommand;
  }

  /**
   * Returns the pre-merged list of slash command names that should be hidden
   * from the CLI surface. Callers should treat this as a case-insensitive
   * denylist; `CommandService.create` handles the normalization.
   */
  getDisabledSlashCommands(): readonly string[] {
    return this.disabledSlashCommands;
  }

  /**
   * Returns the live set of skill names that are currently disabled.
   * Unlike `getDisabledSlashCommands()` (frozen snapshot), this delegates
   * to the provider supplied at construction so the CLI's `LoadedSettings`
   * mutations are visible without restarting the process.
   *
   * Names are lower-cased. Empty set when no provider was supplied.
   */
  getDisabledSkillNames(): ReadonlySet<string> {
    return this.disabledSkillNamesProvider?.() ?? EMPTY_DISABLED_SKILL_NAMES;
  }

  /** True when a startup migration-warning provider was attached. */
  hasSkillSettingsListsProvider(): boolean {
    return this.skillSettingsListsProvider !== null;
  }

  isSkillEnabled(skill: {
    name: string;
    authoredName?: string;
    level?: string;
    filePath?: string;
    extensionName?: string;
  }): boolean {
    // Two spellings of one skill: `name` is the registry identity, which for
    // an extension skill carries its owner (`rust:pdf`). The manifest and the
    // workspace extension-skill store both key on the authored spelling, so
    // that is what the ownership lookup and the stored state are asked for.
    // `authoredName` is absent whenever the two spellings are the same.
    if (
      skill.level === 'bundled' &&
      skill.name === BUNDLED_GENERATED_UI_SKILL &&
      !this.getBundledGeneratedUiStatus().enabled
    ) {
      return false;
    }
    const registryName = skill.name.trim().toLowerCase();
    const authoredName = authoredSkillName(skill).trim().toLowerCase();
    const extension =
      skill.level === 'extension'
        ? this.getExtensions().find(
            (candidate) =>
              candidate.name === skill.extensionName &&
              candidate.skills?.some(
                (owned) =>
                  owned.name.trim().toLowerCase() === authoredName &&
                  owned.filePath === skill.filePath,
              ),
          )
        : undefined;
    if (skill.level === 'extension' && !extension?.isActive) return false;
    // A restriction blocks under either spelling, so renaming a skill cannot
    // un-block it. `skills.enabled` is a grant and matches the registry
    // identity only: a bare `enabled: ['pdf']` opens nothing once `pdf` is
    // registered as `rust:pdf`.
    const disabledNames = this.getDisabledSkillNames();
    if (
      skillRestrictionNames(skill).some((entry) => disabledNames.has(entry))
    ) {
      return false;
    }
    if (!extension || this.enabledSkillNamesProvider?.().has(registryName)) {
      return true;
    }
    const state = this.extensionManager.getExtensionSkillState(
      extension.id,
      authoredSkillName(skill),
    );
    return state.workspaceEnabled ?? state.defaultEnabled;
  }

  /**
   * Returns skill discovery levels excluded through
   * `settings.skills.disabledLevels`.
   */
  getDisabledSkillLevels(): ReadonlySet<SkillLevel> {
    return this.disabledSkillLevels;
  }

  /**
   * Returns additional skill directories from `settings.skills.directories`.
   * Paths are raw (unexpanded); consumers must handle `~` expansion
   * (see `SkillManager.getSkillsBaseDirs`).
   */
  getCustomSkillDirs(): readonly string[] {
    return this.customSkillDirs;
  }

  /**
   * Returns the read-only set of tool names hidden from this Config's
   * ToolRegistry. Consulted by `ToolRegistry.registerTool` and
   * `ToolRegistry.registerFactory` to skip registration.
   *
   * Mutability semantics: the snapshot is
   * mutable via `setDisabledTools()` so the daemon's
   * `setWorkspaceToolEnabled` route can re-sync the set after a
   * `tools.disabled` settings write — without that sync, the
   * documented "toggle + restart" workflow would re-register the
   * just-disabled MCP tool against the bootstrap snapshot.
   *
   * Already-registered tools are NOT retroactively unregistered:
   * `ToolRegistry` consults the set at registration time only, so a
   * mid-session disable only takes effect on the next `registerTool`
   * call (next ACP child spawn, MCP rediscover, etc.). This matches
   * the documented "toggling does not unregister live tools"
   * contract.
   *
   * See `disabledTools` in ConfigParameters and `setDisabledTools`
   * for the runtime sync entry point.
   */
  getDisabledTools(): ReadonlySet<string> {
    return this.disabledTools;
  }

  /**
   * Deferred-tool names that should be visible from session start.
   * Sourced from `settings.tools.visible`.
   *
   * These tools bypass `shouldDefer` in `getFunctionDeclarations()`
   * and are excluded from `getDeferredToolSummary()` so they appear
   * as first-class tools to the model.
   */
  getVisibleTools(): ReadonlySet<string> {
    return this.visibleTools;
  }

  /**
   * Percentage of the context window used as the session-start budget for
   * preloading deferred tools. See
   * {@link ConfigParameters.toolSearchThreshold}.
   */
  getToolSearchThreshold(): number {
    return this.toolSearchThreshold;
  }

  getCodeModeOnly(): boolean {
    return this.toolMode === ToolMode.CodeModeOnly;
  }

  getCodeModeSession(): CodeModeSession | undefined {
    return Object.hasOwn(this, 'codeModeSession')
      ? this.codeModeSession
      : undefined;
  }

  getFreeform(): boolean {
    return this.freeform;
  }

  getToolMode(): ToolModeValue {
    return this.toolMode;
  }

  /**
   * Replace the in-process `disabledTools`
   * snapshot with a fresh set sourced from the workspace settings.
   * Intended for the `qwen serve` mutation surface
   * (`setWorkspaceToolEnabled` → ACP `qwen/control/...` → here): the
   * settings file is the source of truth, and this setter keeps the
   * in-memory Config in sync so a subsequent MCP rediscovery / next
   * tool registration honors the just-toggled value.
   *
   * Already-registered tools are NOT retroactively unregistered
   * `ToolRegistry` consults the set at registration time only, which
   * matches the documented "toggling does not unregister live tools"
   * contract.
   */
  setDisabledTools(disabled: ReadonlySet<string>): void {
    this.disabledTools = new Set(disabled);
  }

  getToolCallCommand(): string | undefined {
    return this.toolCallCommand;
  }

  getMcpServerCommand(): string | undefined {
    return this.mcpServerCommand;
  }

  /**
   * optional workspace-shared MCP transport pool
   * injected by the daemon-mode `QwenAgent`. When set, the wrapping
   * `ToolRegistry` threads it into `McpClientManager`, which delegates
   * non-SDK MCP server discovery to the pool instead of spawning its
   * own per-session `McpClient`. Standalone `qwen` (non-daemon) leaves
   * this `undefined` and the manager keeps its previous behavior.
   *
   * Eagerly instantiated by `QwenAgent` (per Q6 resolved); the
   * pool itself is lazy w.r.t. actual MCP work — it spawns nothing
   * until the first `acquire()` from a session.
   */
  private mcpTransportPool?: import('../tools/mcp-transport-pool.js').McpTransportPool;

  setMcpTransportPool(
    pool: import('../tools/mcp-transport-pool.js').McpTransportPool | undefined,
  ): void {
    this.mcpTransportPool = pool;
  }

  getMcpTransportPool():
    | import('../tools/mcp-transport-pool.js').McpTransportPool
    | undefined {
    return this.mcpTransportPool;
  }

  /**
   * T2.8: return the raw settings-layer MCP servers map (without the
   * runtime overlay or extension contributions). Used by
   * `McpClientManager.addRuntimeMcpServer` to detect shadow-over-
   * settings (a runtime entry whose name collides with a pre-existing
   * settings entry).
   */
  getSettingsMcpServers(): Record<string, MCPServerConfig> | undefined {
    return this.mcpServers;
  }

  /**
   * Session-injected + `--mcp-config` ("top-tier") servers captured at boot, so
   * the hot-reload subscriber can re-assemble the effective MCP map exactly the
   * way boot did. See sub-task 3 and `assembleMcpServers`.
   */
  getTopTierMcpServers(): Record<string, MCPServerConfig> | undefined {
    return this.topTierMcpServers;
  }

  /**
   * The merged MCP server map (settings + extensions + runtime overlay) WITHOUT
   * any admission filtering. `getMcpServers()` is this map with the
   * `allowedMcpServers` filter applied; the unfiltered form is what tells us a
   * server is "configured" regardless of allow-list / excluded / pending gating
   * (used to classify why a server is unavailable — see
   * {@link getMcpServerUnavailableReason}).
   */
  private getMergedMcpServers(
    includeBundledGeneratedUi = true,
  ): Record<string, MCPServerConfig> {
    const mcpServers = { ...(this.mcpServers || {}) };
    const extensions = this.getActiveExtensions();
    for (const extension of extensions) {
      Object.entries(extension.config.mcpServers || {}).forEach(
        ([key, server]) => {
          if (mcpServers[key]) return;
          mcpServers[key] = {
            ...server,
            extensionName: extension.config.name,
            ...(extension.artifactGeneration !== undefined
              ? {
                  extensionArtifactRevision: `${extension.id}:${extension.artifactGeneration}`,
                }
              : {}),
          };
        },
      );
    }

    // T2.8 — runtime layer wins over settings + extensions (shadow semantics)
    for (const [name, cfg] of this.runtimeMcpServers) {
      mcpServers[name] = cfg;
    }

    if (
      includeBundledGeneratedUi &&
      this.bundledGeneratedUiActive &&
      this.bundledGeneratedUi.server
    ) {
      mcpServers[BUNDLED_GENERATED_UI_SERVER] = this.bundledGeneratedUi.server;
    }
    return mcpServers;
  }

  // A channel session the daemon creates for an IM bot comes through the
  // daemon bridge too, but its user reads the reply in the IM client.
  private rendersMcpApps(): boolean {
    return this.mcpAppHostSupported && this.sessionSourceType !== 'channel';
  }

  private generatedUiUnavailableReason({
    enabled = this.bundledGeneratedUiSetting,
    requireAssets = true,
  }: {
    enabled?: boolean;
    requireAssets?: boolean;
  } = {}): BundledGeneratedUiStatus['reason'] {
    if (!enabled) return 'setting-disabled';
    if (!this.rendersMcpApps()) return 'unsupported-client';
    if (
      this.getBareMode() ||
      this.isSafeMode() ||
      this.sandbox ||
      this.shellExecutionSandbox ||
      this.executionEnvironment ||
      this.sessionExecutionEngine === 'managed' ||
      this.provisionalWorkspace ||
      this.getSessionSourceType() === 'agent-host'
    ) {
      return 'unsupported-runtime';
    }
    if (!this.isTrustedFolder()) return 'workspace-untrusted';
    if (this.bundledGeneratedUi.unavailableReason) {
      return this.bundledGeneratedUi.unavailableReason;
    }
    if (
      requireAssets &&
      (!this.bundledGeneratedUi.server || !this.bundledGeneratedUi.skillsDir)
    ) {
      return 'assets-missing';
    }
    if (
      this.topTierMcpServers?.[BUNDLED_GENERATED_UI_SERVER] ||
      this.getMergedMcpServers(false)[BUNDLED_GENERATED_UI_SERVER]
    ) {
      return 'provider-conflict';
    }
    const qualified = `mcp__${BUNDLED_GENERATED_UI_SERVER}__${BUNDLED_GENERATED_UI_TOOL}`;
    if (
      (this.allowedMcpServers &&
        !matchesAnyServerPattern(
          BUNDLED_GENERATED_UI_SERVER,
          this.allowedMcpServers,
        )) ||
      this.isMcpServerDisabled(BUNDLED_GENERATED_UI_SERVER) ||
      this.isMcpServerPendingApproval(BUNDLED_GENERATED_UI_SERVER) ||
      [...this.disabledTools].some(
        (name) =>
          name === BUNDLED_GENERATED_UI_TOOL ||
          name === qualified ||
          normalizeMcpToolName(name) === qualified,
      )
    ) {
      return 'policy-disabled';
    }
    return undefined;
  }

  private initializeBundledGeneratedUi(
    options?: ConfigInitializeOptions,
  ): void {
    if (this.prepareBundledGeneratedUi) {
      this.bundledGeneratedUi = Object.freeze(
        this.prepareBundledGeneratedUi(this.isTrustedFolder()),
      );
      this.bundledGeneratedUiSetting = this.bundledGeneratedUi.enabled;
      this.prepareBundledGeneratedUi = undefined;
    }
    const reason =
      this.bundledGeneratedUi.enabled &&
      this.rendersMcpApps() &&
      (options?.disableBundledGeneratedUi || options?.skipSkillManager)
        ? 'unsupported-runtime'
        : this.generatedUiUnavailableReason();
    this.bundledGeneratedUiActive = reason === undefined;
    this.bundledGeneratedUiStatus = {
      version: 1,
      enabled: this.bundledGeneratedUiActive,
      ...(reason ? { reason } : {}),
    };
    // A disabled setting or a client without MCP Apps is an expected state,
    // and so is any reason while the feature is only on by default.
    if (
      reason &&
      reason !== 'setting-disabled' &&
      reason !== 'unsupported-client' &&
      this.bundledGeneratedUi.explicit
    ) {
      const warning = `Bundled Generated UI is unavailable (${reason}). Restart the owning session after resolving it.`;
      this.warnings.push(warning);
      this.debugLogger.warn(warning);
    }
  }

  getBundledGeneratedUiStatus(): BundledGeneratedUiStatus {
    if (!this.bundledGeneratedUiActive) {
      return this.bundledGeneratedUiStatus
        ? { ...this.bundledGeneratedUiStatus }
        : { version: 1, enabled: false, reason: 'setting-disabled' };
    }
    const reason = this.generatedUiUnavailableReason();
    return reason
      ? { version: 1, enabled: false, reason }
      : { version: 1, enabled: true };
  }

  needsGeneratedUiRestart(): boolean {
    const reason = this.bundledGeneratedUiStatus?.reason;
    return (
      !this.bundledGeneratedUiActive &&
      !this.shutdownRequested &&
      (reason === 'setting-disabled' ||
        reason === 'policy-disabled' ||
        reason === 'provider-conflict') &&
      this.generatedUiUnavailableReason({
        enabled: true,
        requireAssets: false,
      }) === undefined
    );
  }

  /**
   * Applies a reloaded `experimental.generatedUi`. Only a session that started
   * with the feature active can change its status, which adds the bundled
   * server to its MCP servers or drops it. A now-eligible session that did
   * not activate the feature at startup needs to be recreated.
   */
  async applyGeneratedUiSetting(
    enabled: boolean,
    { deferMcpReconcile = false }: { deferMcpReconcile?: boolean } = {},
  ): Promise<{ changed: boolean; restartRequired: boolean }> {
    if (!this.bundledGeneratedUiActive) {
      return {
        changed: false,
        restartRequired: enabled && this.needsGeneratedUiRestart(),
      };
    }
    const wasEnabled = this.getBundledGeneratedUiStatus().enabled;
    this.bundledGeneratedUiSetting = enabled;
    const changed = this.getBundledGeneratedUiStatus().enabled !== wasEnabled;
    if (changed) {
      const reconciliation = (async () => {
        try {
          // Startup discovery may already have read the previous server list.
          await this.waitForMcpReady();
          if (this.shutdownRequested) return;
          await this.refreshMcpServers();
          if (deferMcpReconcile && !this.shutdownRequested) {
            await this.llmClient?.setTools();
          }
        } catch (error) {
          this.debugLogger.warn(
            `Generated UI MCP reconcile failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      })();
      if (!deferMcpReconcile) await reconciliation;
    }
    return { changed, restartRequired: false };
  }

  getBundledGeneratedUiSkillsDir(): string | undefined {
    // Discovery keeps the prepared skill cached. isSkillEnabled controls use.
    return this.bundledGeneratedUiActive
      ? this.bundledGeneratedUi.skillsDir
      : undefined;
  }

  isBundledGeneratedUiServer(serverName: string): boolean {
    return (
      serverName === BUNDLED_GENERATED_UI_SERVER &&
      this.bundledGeneratedUiActive &&
      this.getMergedMcpServers()[serverName] === this.bundledGeneratedUi.server
    );
  }

  assertGeneratedUiServerNotReplaced(
    servers: Record<string, MCPServerConfig> | undefined,
  ): void {
    if (
      this.bundledGeneratedUiActive &&
      servers?.[BUNDLED_GENERATED_UI_SERVER]
    ) {
      throw new Error(
        'Generated UI is already active as a bundled provider. Restart the owning session to configure a manual generated-ui server.',
      );
    }
  }

  getMcpServers(): Record<string, MCPServerConfig> | undefined {
    if (
      this.executionEnvironment ||
      this.shellExecutionSandbox ||
      this.sessionExecutionEngine === 'managed'
    ) {
      return {};
    }
    // Safe mode distrusts LOCAL/ambient state (settings.json, extensions,
    // project `.mcp.json`) — not the caller's own explicit, per-invocation
    // request. `topTierMcpServers` (ACP `session/new`'s `mcpServers` field,
    // `--mcp-config`) is that explicit request, so it survives safe mode;
    // everything `getMergedMcpServers()` would otherwise fold in does not.
    // Still runs through the `allowedMcpServers` filter below like any other
    // source — safe mode isn't an exemption from a session's own
    // `--allowed-mcp-server-names` upper bound (Copilot review, PR #7827).
    let mcpServers = this.isSafeMode()
      ? { ...this.topTierMcpServers }
      : this.getMergedMcpServers();

    if (
      this.bundledGeneratedUiActive &&
      !this.getBundledGeneratedUiStatus().enabled
    ) {
      delete mcpServers[BUNDLED_GENERATED_UI_SERVER];
    }
    if (this.allowedMcpServers) {
      mcpServers = Object.fromEntries(
        Object.entries(mcpServers).filter(([key]) =>
          matchesAnyServerPattern(key, this.allowedMcpServers),
        ),
      );
    }

    // Note: We no longer filter out excluded servers here.
    // The UI layer should check isMcpServerDisabled() to determine
    // whether to show a server as disabled.

    return mcpServers;
  }

  getExcludedMcpServers(): string[] | undefined {
    return this.excludedMcpServers;
  }

  setExcludedMcpServers(excluded: string[]): void {
    this.excludedMcpServers = excluded;
  }

  getMcpToolIdleTimeoutMs(): number {
    return this.mcpToolIdleTimeoutMs;
  }

  isMcpServerDisabled(serverName: string): boolean {
    if (matchesAnyServerPattern(serverName, this.excludedMcpServers))
      return true;
    // Extension-bundled servers can be disabled individually via extension
    // preferences. Only the extension that actually contributed the server is
    // consulted, so a same-named server from another source (e.g. a shadowing
    // user config) is never affected. The owner lookup mirrors the
    // getMcpServers() merge (user/project config wins, then first active
    // extension) without rebuilding the merged map — this predicate runs per
    // server in discovery loops and on every resource read.
    if (this.mcpServers?.[serverName]) return false;
    for (const extension of this.getActiveExtensions()) {
      if (extension.config.mcpServers?.[serverName]) {
        return (
          this.extensionManager
            ?.getDisabledMcpServers(extension.config.name)
            .includes(serverName) ?? false
        );
      }
    }
    return false;
  }

  /**
   * True for a project-scoped (`.mcp.json`) server that the user has not
   * approved (pending or rejected). The discovery layer skips these BEFORE any
   * stdio spawn / transport / health check, so inspecting an untrusted
   * `.mcp.json` has no side effects. See issue #4615.
   */
  isMcpServerPendingApproval(serverName: string): boolean {
    return this.pendingMcpServers?.includes(serverName) ?? false;
  }

  /**
   * Drop a project server from the pending-approval set after the user approves
   * it mid-session (via the startup dialog), so a subsequent
   * `discoverToolsForServer` connects it instead of skipping it. See issue
   * #4615. No-op for servers that were never pending.
   */
  approveMcpServerForSession(serverName: string): void {
    if (!this.pendingMcpServers) {
      return;
    }
    this.pendingMcpServers = this.pendingMcpServers.filter(
      (name) => name !== serverName,
    );
  }

  isProjectHooksPendingApproval(): boolean {
    return this.projectHooksPendingApproval === true;
  }

  /**
   * The hooks block this session's approval gate covers, as loaded at
   * startup. An approval decision carrying a hash must match this exact
   * subject; a different hash names a block nobody here reviewed.
   */
  getProjectHooksApprovalSubject():
    | ConfigParameters['projectHooksApprovalSubject']
    | undefined {
    return this.projectHooksApprovalSubject;
  }

  isProjectHooksApprovalGated(): boolean {
    return (
      this.projectHooksPendingApproval !== undefined &&
      !(
        this.projectHooksYoloExempt &&
        this.getApprovalMode() === ApprovalMode.YOLO
      )
    );
  }

  /**
   * Set by the CLI when the user decides on the project hooks mid-session
   * (approval dialog, `/hooks` reload). Takes effect on the next hook reload.
   */
  setProjectHooksPendingApproval(pending: boolean, rejected = false): void {
    this.projectHooksPendingApproval = pending;
    this.projectHooksRejected = rejected;
    // A mid-session decision supersedes the startup approval state: clearing
    // the gate here means the user just approved this exact block.
    this.projectHooksApproved = !pending && !rejected;
  }

  isProjectHooksRejected(): boolean {
    return (
      this.projectHooksPendingApproval === true && this.projectHooksRejected
    );
  }

  addMcpServers(servers: Record<string, MCPServerConfig>): void {
    this.assertGeneratedUiServerNotReplaced(servers);
    if (this.shellExecutionSandbox && Object.keys(servers).length)
      throw new Error('Tool execution sandbox does not support MCP servers.');
    if (this.initialized) {
      throw new Error('Cannot modify mcpServers after initialization');
    }
    this.mcpServers = { ...this.mcpServers, ...servers };
  }

  /**
   * Replace the settings-layer MCP server map at runtime (hot-reload).
   * Unlike {@link addMcpServers}, this bypasses the `initialized` guard and
   * REPLACES (not merges) so removals take effect. The runtime overlay
   * ({@link addRuntimeMcpServer}) and extension contributions are unaffected —
   * {@link getMcpServers} still layers them on top. See sub-task 3.
   */
  setMcpServers(servers: Record<string, MCPServerConfig> | undefined): void {
    this.assertGeneratedUiServerNotReplaced(servers);
    if (this.shellExecutionSandbox && Object.keys(servers ?? {}).length)
      throw new Error('Tool execution sandbox does not support MCP servers.');
    this.mcpServers = servers;
  }

  /**
   * Replace the allow-list of MCP server names at runtime (hot-reload). When
   * set, {@link getMcpServers} only yields servers whose name is in this list.
   * `allowedMcpServers` is consulted as a filter inside `getMcpServers()`, so
   * without this setter an allow-list edit would silently require a restart.
   */
  setAllowedMcpServers(allowed: string[] | undefined): void {
    this.allowedMcpServers = allowed;
  }

  getAllowedMcpServers(): string[] | undefined {
    return this.allowedMcpServers;
  }

  /**
   * The startup `--allowed-mcp-server-names` upper bound (the CLI flag only),
   * or undefined if the flag was not passed. The hot-reload recompute caps the
   * settings-derived allow-list to this so a runtime settings edit can narrow
   * MCP admission but never widen it beyond what the launch flag permitted.
   */
  getCliAllowedMcpServerNames(): string[] | undefined {
    return this.cliAllowedMcpServerNames;
  }

  /**
   * Replace the pending-approval set of gated MCP server names at runtime
   * (hot-reload). The discovery layer skips these BEFORE any connection side
   * effect, so a hot-reload must recompute them (#4615) lest it connect a
   * newly-added but unapproved `.mcp.json`/workspace server.
   */
  setPendingMcpServers(pending: string[] | undefined): void {
    this.pendingMcpServers = pending;
  }

  /**
   * Snapshot of the three connection-admission lists consulted by discovery,
   * used by the hot-reload subscriber as the pre-image to diff against. Paired
   * with {@link setExcludedMcpServers} / {@link setAllowedMcpServers} /
   * {@link setPendingMcpServers}.
   */
  getMcpGating(): {
    excluded?: string[];
    allowed?: string[];
    pending?: string[];
  } {
    return {
      excluded: this.excludedMcpServers,
      allowed: this.allowedMcpServers,
      pending: this.pendingMcpServers,
    };
  }

  /**
   * Names of MCP servers removed from config during this session by a runtime
   * reconcile and not since re-added. "Removed" means gone from the merged map
   * (settings + extensions + runtime), NOT merely filtered out by an admission
   * gate — a server that is still configured but excluded / not-allowed /
   * pending is reported via {@link getMcpServerUnavailableReason} instead.
   * Consumed by the tool-not-found path.
   */
  getRecentlyRemovedMcpServers(): string[] {
    return [...this.recentlyRemovedMcpServers];
  }

  /** All configured MCP server names (merged, before admission gating). */
  getMcpServerNames(): string[] {
    return Object.keys(this.getMergedMcpServers());
  }

  /**
   * Why a given MCP server is currently unavailable (its tools aren't usable),
   * or `undefined` if it is configured and admitted (so a missing tool is a
   * genuine "not found" / disconnected, not an admission decision). Lets the
   * tool-not-found path explain the right recovery action. Covers every
   * admission gate:
   * - `removed`: deleted from config this session (see
   *   {@link getRecentlyRemovedMcpServers}).
   * - `not_allowed`: filtered out by the `mcp.allowed` allow-list.
   * - `excluded`: in the `mcp.excluded` list.
   * - `pending_approval`: a gated server awaiting approval (#4615).
   */
  getMcpServerUnavailableReason(
    serverName: string,
  ): McpServerUnavailableReason | undefined {
    if (this.recentlyRemovedMcpServers.has(serverName)) return 'removed';
    if (!(serverName in this.getMergedMcpServers())) return undefined;
    if (
      this.allowedMcpServers &&
      !matchesAnyServerPattern(serverName, this.allowedMcpServers)
    ) {
      return 'not_allowed';
    }
    if (matchesAnyServerPattern(serverName, this.excludedMcpServers))
      return 'excluded';
    if (this.isMcpServerPendingApproval(serverName)) return 'pending_approval';
    return undefined;
  }

  /**
   * Apply a new settings-layer MCP map and incrementally reconcile live
   * connections (connect added, disconnect removed, restart changed; unchanged
   * servers untouched). Safe no-op before {@link initialize}. A shared
   * "reconcile in progress" guard serializes against a concurrent caller (e.g.
   * `/reload`): a request arriving mid-flight is coalesced into a single
   * follow-up pass so the latest config always wins. See sub-task 3.
   */
  async reinitializeMcpServers(
    servers: Record<string, MCPServerConfig> | undefined,
  ): Promise<void> {
    this.debugLogger.debug(
      `[mcp-hot-reload] reinitializeMcpServers: servers=[${Object.keys(
        servers ?? {},
      ).join(
        ', ',
      )}] initialized=${this.initialized} inProgress=${this.mcpReconcileInProgress}`,
    );

    // Track which servers were DELETED from config this session (gone from the
    // merged map), so the tool-not-found path can say "removed this session"
    // vs an admission-gate reason. The merged map is independent of the
    // admission gates (allowed/excluded/pending), so the diff is unaffected by
    // the gating setters the hot-reload caller applied just before this — no
    // pre-gating snapshot needed. Re-added names self-heal.
    const prevConfigured = new Set(Object.keys(this.getMergedMcpServers()));
    this.setMcpServers(servers);
    const nextConfigured = new Set(Object.keys(this.getMergedMcpServers()));
    for (const name of nextConfigured) {
      this.recentlyRemovedMcpServers.delete(name);
    }
    for (const name of prevConfigured) {
      if (!nextConfigured.has(name)) {
        this.recentlyRemovedMcpServers.add(name);
      }
    }
    await this.refreshMcpServers();
  }

  private async refreshMcpServers(): Promise<void> {
    if (
      this.shellExecutionSandbox ||
      this.sessionExecutionEngine === 'managed'
    ) {
      return;
    }
    if (!this.initialized) {
      // No tool registry yet — boot-time discovery will pick up the new map.
      this.debugLogger.debug(
        '[mcp-hot-reload] not initialized yet — deferring to boot-time discovery (no-op)',
      );
      return;
    }

    if (this.mcpReconcileInProgress) {
      // Coalesce: a pass is already running. Mark that the desired state
      // advanced so its drain loop runs again with the latest config, and
      // await that in-flight pass — NOT a resolved promise — so this caller
      // does not proceed before its coalesced change is actually reconciled.
      this.mcpReconcilePending = true;
      this.debugLogger.debug(
        '[mcp-hot-reload] reconcile already in flight — coalescing into a follow-up pass',
      );
      return this.mcpReconcilePromise ?? Promise.resolve();
    }
    this.mcpReconcileInProgress = true;
    const registry = this.getToolRegistry();
    // Assign before the first await so a coalesced caller can await this pass.
    const runReconcile = (async () => {
      try {
        this.debugLogger.debug(
          '[mcp-hot-reload] running incremental reconcile (pass 1)',
        );
        await registry
          .getMcpClientManager()
          .discoverAllMcpToolsIncremental(this);
        // The pool path returns an in-flight promise, so re-run after any
        // coalesced change to ensure the latest effective config is applied.
        let pass = 1;
        while (this.mcpReconcilePending) {
          this.mcpReconcilePending = false;
          pass += 1;
          this.debugLogger.debug(
            `[mcp-hot-reload] running coalesced incremental reconcile (pass ${pass})`,
          );
          await registry
            .getMcpClientManager()
            .discoverAllMcpToolsIncremental(this);
        }
        this.debugLogger.debug(
          `[mcp-hot-reload] reconcile complete after ${pass} pass(es); live servers=[${Object.keys(
            this.getMcpServers() ?? {},
          ).join(', ')}]`,
        );
      } catch (err) {
        this.debugLogger.error(
          `[mcp-hot-reload] reconcile failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
        );
        throw err;
      } finally {
        this.mcpReconcileInProgress = false;
        // A failed pass must not leak a pending drain into the next reconcile.
        this.mcpReconcilePending = false;
        this.mcpReconcilePromise = undefined;
      }
    })();
    this.mcpReconcilePromise = runReconcile;
    // Propagate failure to this caller and every coalesced caller.
    await runReconcile;
  }

  /**
   * Add a runtime-only MCP server. Unlike `addMcpServers`, this does NOT
   * touch `this.mcpServers` (settings layer) and does not enforce the
   * `initialized` guard — the whole point is post-init mutation from the
   * daemon surface. `getMcpServers()` will overlay these entries on top
   * of the settings layer (Task 5).
   */
  addRuntimeMcpServer(name: string, config: MCPServerConfig): void {
    this.assertGeneratedUiServerNotReplaced({ [name]: config });
    if (this.shellExecutionSandbox)
      throw new Error('Tool execution sandbox does not support MCP servers.');
    this.runtimeMcpServers.set(name, config);
  }

  /**
   * Snapshot the runtime-only MCP servers added via `addRuntimeMcpServer`.
   * Returns a shallow copy so callers can't mutate the private map.
   *
   * Reverse tool channel (issue #5626): a per-session Config built by
   * `newSessionConfig` is independent from the bootstrap/workspace Config and
   * never re-reads runtime additions (they live outside the settings layer
   * `loadCliConfig` reloads). The daemon uses this getter to propagate the
   * bootstrap Config's runtime MCP servers into a freshly created session
   * Config so a session created AFTER a client MCP server was registered still
   * discovers the client-hosted tools. Empty when nothing was runtime-added,
   * so the inheritance step is a no-op in the common case.
   */
  getRuntimeMcpServers(): Record<string, MCPServerConfig> {
    return Object.fromEntries(this.runtimeMcpServers);
  }

  /**
   * Remove a runtime-only MCP server previously added via
   * `addRuntimeMcpServer`. Returns `true` if the entry existed and was
   * removed, `false` otherwise.
   */
  removeRuntimeMcpServer(name: string): boolean {
    return this.runtimeMcpServers.delete(name);
  }

  isLspEnabled(): boolean {
    return (
      this.lspEnabled &&
      !this.shellExecutionSandbox &&
      !this.getBareMode() &&
      !this.provisionalWorkspace
    );
  }

  getLspClient(): LspClient | undefined {
    return this.lspClient;
  }

  getLspStatusSnapshot(): LspStatusSnapshot {
    if (!this.isLspEnabled()) {
      return this.createLspStatusSnapshot(false);
    }

    const clientSnapshot = this.lspClient?.getStatusSnapshot?.();
    if (clientSnapshot) {
      return {
        ...clientSnapshot,
        enabled: true,
        initializationError:
          this.lspInitializationError ?? clientSnapshot.initializationError,
      };
    }

    if (this.lspClient) {
      return {
        ...this.createLspStatusSnapshot(true, this.lspInitializationError),
        statusUnavailable: true,
      };
    }

    return this.createLspStatusSnapshot(
      true,
      this.lspInitializationError ?? 'LSP client is not initialized',
    );
  }

  private createLspStatusSnapshot(
    enabled: boolean,
    initializationError?: string,
  ): LspStatusSnapshot {
    return {
      enabled,
      configuredServers: 0,
      readyServers: 0,
      failedServers: 0,
      inProgressServers: 0,
      notStartedServers: 0,
      servers: [],
      ...(initializationError ? { initializationError } : {}),
    };
  }

  /**
   * Allows wiring an LSP client after Config construction but before initialize().
   */
  setLspClient(client: LspClient | undefined): void {
    if (this.shellExecutionSandbox && client)
      throw new Error('Tool execution sandbox does not support LSP.');
    if (this.initialized) {
      throw new Error('Cannot set LSP client after initialization');
    }
    this.lspClient = client;
  }

  setLspInitializationError(error: Error | string | undefined): void {
    if (this.initialized) {
      throw new Error('Cannot set LSP status after initialization');
    }
    this.setRuntimeLspInitializationError(error);
  }

  private setRuntimeLspInitializationError(
    error: Error | string | undefined,
  ): void {
    this.lspInitializationError =
      error instanceof Error ? error.message : error;
  }

  async reinitializeLsp(): Promise<LspServiceReinitializeResult | undefined> {
    if (!this.isLspEnabled() || !this.lspClient?.reinitialize) {
      return undefined;
    }
    try {
      const result = await this.lspClient.reinitialize();
      if (result.reconcile.failed.length > 0) {
        this.setRuntimeLspInitializationError(
          `LSP reload partially failed: ${result.reconcile.failed.join(', ')}`,
        );
      } else {
        this.setRuntimeLspInitializationError(undefined);
      }
      return result;
    } catch (error) {
      this.setRuntimeLspInitializationError(
        error instanceof Error ? error : String(error),
      );
      throw error;
    }
  }

  getSessionSubagents(): SubagentConfig[] {
    return this.sessionSubagents;
  }

  setSessionSubagents(subagents: SubagentConfig[]): void {
    if (this.initialized) {
      throw new Error('Cannot modify sessionSubagents after initialization');
    }
    this.sessionSubagents = subagents;
  }

  getSdkMode(): boolean {
    return this.sdkMode;
  }

  setSdkMode(value: boolean): void {
    this.sdkMode = value;
  }

  getUserMemory(): string {
    return this.userMemory;
  }

  getStaticSystemPrefix(): string | undefined {
    return this.staticSystemPrefix;
  }

  setStaticSystemPrefix(prefix: string | undefined): void {
    this.staticSystemPrefix = prefix;
  }

  /**
   * The tool names declared to the model when this session's system prompt was
   * built. The prompt gates its tool-specific text on this set (#12032), and
   * `/context` reads the same set so its system-prompt row describes the text
   * the request actually carries rather than what the registry holds now — the
   * two genuinely diverge after a mid-session ToolSearch reveal, because a
   * reveal rewrites the declarations without rebuilding the prompt.
   *
   * `undefined` until `startChat` records it, which the prompt builder reads as
   * "every tool is declared" and renders exactly as it did before gating.
   */
  getPromptToolSnapshot(): ReadonlySet<string> | undefined {
    return this.promptToolSnapshot;
  }

  setPromptToolSnapshot(names: ReadonlySet<string> | undefined): void {
    this.promptToolSnapshot = names;
  }

  getPromptAgentReachable(): boolean {
    return this.promptAgentReachable;
  }

  setPromptAgentReachable(reachable: boolean): void {
    this.promptAgentReachable = reachable;
  }

  /** Managed-memory policy for the system prompt, without legacy indexes. */
  getAutoMemoryPrompt(): string {
    return this.autoMemoryPrompt;
  }

  /** Latest legacy catalog; scoped maintenance configs suppress it. */
  getAutoMemoryContext(): string {
    // Scoped maintenance configs override the policy getter to suppress session
    // memory. Respect that override rather than inheriting the parent's catalog.
    return this.memoryRecallMode === 'legacy' && this.getAutoMemoryPrompt()
      ? this.autoMemoryContext
      : '';
  }

  getMemoryRecallMode(): MemoryRecallMode {
    return this.memoryRecallMode;
  }

  async prepareMemoryRecallTransition(): Promise<
    PreparedMemoryRecallTransition | undefined
  > {
    if (!this.getManagedAutoMemoryEnabled()) return undefined;
    if (!this.getStructuredMemoryRecallEnabled()) return undefined;
    if (this.memoryRecallMode === 'structured') return undefined;
    const status = await this.scanMemoryRecallCorpusStatus();
    if (!status.ready) {
      this.memoryCorpusRevision = status.revision;
      return undefined;
    }
    const projectRoot = this.getProjectRoot();
    const owner = this.getProjectMemoryOwner();
    const teamEnabled = this.getTeamMemoryEnabled() && this.isTrustedFolder();
    const configuredProjectRoot = getAutoMemoryRoot(projectRoot, owner);
    // Index rebuilds refresh the legacy MEMORY.md artifacts; the structured
    // prompt is built from scans, not these indexes, so a tier that cannot be
    // read or written (EACCES, a rejected root) must not block the
    // transition — the failed tier's staleness is visible to the next scan.
    await Promise.all(
      [
        ...getProjectMetadataMigrationRoots(
          projectRoot,
          this.isTrustedFolder(),
          owner,
        ).map((root) =>
          root === configuredProjectRoot
            ? rebuildManagedAutoMemoryIndex(projectRoot, owner)
            : rebuildAutoMemoryIndexAtRoot(root, 'project', owner),
        ),
        rebuildUserAutoMemoryIndex(),
        ...(teamEnabled ? [rebuildTeamAutoMemoryIndex(projectRoot)] : []),
      ].map((pending) =>
        pending.catch((error: unknown) => {
          this.debugLogger.debug(
            `Memory index rebuild failed during recall transition: ${error instanceof Error ? error.message : String(error)}`,
          );
        }),
      ),
    );
    const autoMemoryPrompt = await buildStructuredAutoMemoryPrompt(
      configuredProjectRoot,
      getUserAutoMemoryRoot(),
      teamEnabled ? getTeamAutoMemoryRoot(projectRoot) : undefined,
    );
    const confirmed = await this.scanMemoryRecallCorpusStatus();
    if (confirmed.revision !== status.revision) return undefined;
    return {
      from: 'legacy',
      to: 'structured',
      revision: confirmed.revision,
      autoMemoryPrompt,
      previousRevision: this.memoryCorpusRevision,
      previousAutoMemoryPrompt: this.autoMemoryPrompt,
    };
  }

  async confirmMemoryRecallTransition(
    transition: PreparedMemoryRecallTransition,
  ): Promise<boolean> {
    if (transition.from !== this.memoryRecallMode) return false;
    const status = await this.scanMemoryRecallCorpusStatus();
    return (
      status.revision === transition.revision &&
      (status.ready ? 'structured' : 'legacy') === transition.to
    );
  }

  commitMemoryRecallTransition(
    transition: PreparedMemoryRecallTransition,
  ): void {
    if (transition.from !== this.memoryRecallMode) return;
    this.memoryRecallMode = transition.to;
    this.memoryCorpusRevision = transition.revision;
    this.autoMemoryPrompt = transition.autoMemoryPrompt;
    this.memoryRecallModeInitialized = true;
  }

  rollbackMemoryRecallTransition(
    transition: PreparedMemoryRecallTransition,
  ): void {
    if (this.memoryRecallMode !== transition.to) return;
    this.memoryRecallMode = transition.from;
    this.memoryCorpusRevision = transition.previousRevision;
    this.autoMemoryPrompt = transition.previousAutoMemoryPrompt;
  }

  private scanMemoryRecallCorpusStatus(): Promise<MemoryMetadataCorpusStatus> {
    return scanMemoryMetadataCorpusStatus({
      projectRoot: this.getProjectRoot(),
      projectMemoryOwner: this.getProjectMemoryOwner(),
      teamMemoryEnabled: this.getTeamMemoryEnabled(),
      trustedProject: this.isTrustedFolder(),
    });
  }

  getOutputLanguageFilePath(): string | undefined {
    return this.outputLanguageFilePath;
  }

  setOutputLanguageFilePath(filePath: string): void {
    this.outputLanguageFilePath = filePath;
  }

  setUserMemory(newUserMemory: string): void {
    this.userMemory = newUserMemory;
  }

  getMemoryFileCount(): number {
    return this.memoryFileCount;
  }

  setMemoryFileCount(count: number): void {
    this.memoryFileCount = count;
  }

  /** @deprecated Use `getMemoryFileCount`; retained until a future major release. */
  getGeminiMdFileCount(): number {
    return this.getMemoryFileCount();
  }

  /** @deprecated Use `setMemoryFileCount`; retained until a future major release. */
  setGeminiMdFileCount(count: number): void {
    this.setMemoryFileCount(count);
  }

  /** Display paths of the currently loaded context (memory) files. */
  getContextFilePaths(): string[] {
    return this.loadedContextFilePaths;
  }

  setContextFilePaths(paths: string[]): void {
    this.loadedContextFilePaths = paths;
  }

  getArenaManager(): ArenaManager | null {
    return this.arenaManager;
  }

  setArenaManager(manager: ArenaManager | null): void {
    if (this.shellExecutionSandbox && manager)
      throw new Error('Tool execution sandbox does not support agent arenas.');
    this.arenaManager = manager;
    this.arenaManagerChangeCallback?.(manager);
  }

  /**
   * Register a callback invoked whenever the arena manager changes.
   * Pass `null` to unsubscribe. Only one subscriber is supported.
   */
  onArenaManagerChange(
    cb: ((manager: ArenaManager | null) => void) | null,
  ): void {
    this.arenaManagerChangeCallback = cb;
  }

  getArenaAgentClient(): ArenaAgentClient | null {
    return this.arenaAgentClient;
  }

  getAgentsSettings(): AgentsCollabSettings {
    return this.agentsSettings;
  }

  // ─── Team Manager ──────────────────────────────────────────

  getTeamManager(): TeamManager | null {
    return this.teamManager;
  }

  setTeamManager(manager: TeamManager | null): void {
    if (this.shellExecutionSandbox && manager)
      throw new Error('Tool execution sandbox does not support agent teams.');
    this.teamManager = manager;
    for (const cb of this.teamManagerChangeCallbacks) {
      cb(manager);
    }
  }

  /**
   * Register a callback invoked whenever the team manager changes.
   * Pass `null` to unsubscribe a previously registered callback.
   * Multiple subscribers are supported.
   */
  onTeamManagerChange(
    cb: ((manager: TeamManager | null) => void) | null,
    previous?: (manager: TeamManager | null) => void,
  ): void {
    if (previous) {
      this.teamManagerChangeCallbacks.delete(previous);
    }
    if (cb) {
      this.teamManagerChangeCallbacks.add(cb);
    }
  }

  getTeamContext(): TeamContext | null {
    return this.teamContext;
  }

  setTeamContext(ctx: TeamContext | null): void {
    this.teamContext = ctx;
  }

  /**
   * Clean up Team runtime — stops all teammates and clears state.
   */
  async cleanupTeamRuntime(): Promise<void> {
    if (isDerivedConfig(this)) {
      throw new Error('Derived Configs cannot clean up Team runtime');
    }
    const manager = this.teamManager;
    if (!manager) {
      return;
    }
    await manager.cleanup();
    this.setTeamManager(null);
    this.setTeamContext(null);
  }

  /** The worktree settings for consumers beyond symlink-only callers. */
  getWorktreeSettings(): Readonly<WorktreeSettings> {
    return this.worktreeSettings;
  }

  /**
   * Configured `worktree.root` relative path (undefined when using default
   * `.qwen/worktrees`).
   */
  getWorktreeRoot(): string | undefined {
    return this.getWorktreeSettings().root;
  }

  /**
   * Convenience accessor for `worktree.symlinkDirectories` — returns an
   * empty array when the setting is unset, so callers can pass the
   * result directly into the GitWorktreeService loop without nullchecks.
   */
  getWorktreeSymlinkDirectories(): readonly string[] {
    return this.getWorktreeSettings().symlinkDirectories ?? [];
  }

  /**
   * Clean up Arena runtime. When `force` is true (e.g., /arena select --discard),
   * always removes worktrees regardless of preserveArtifacts.
   */
  async cleanupArenaRuntime(force?: boolean): Promise<void> {
    if (isDerivedConfig(this)) {
      throw new Error('Derived Configs cannot clean up Arena runtime');
    }
    const manager = this.arenaManager;
    if (!manager) {
      return;
    }
    if (!force && this.agentsSettings.arena?.preserveArtifacts) {
      await manager.cleanupRuntime();
    } else {
      await manager.cleanup();
    }
    this.setArenaManager(null);
  }

  getApprovalMode(): ApprovalMode {
    return this.approvalMode;
  }

  getSessionApprovalMode(): ApprovalMode {
    if (isDerivedConfig(this)) {
      return (Object.getPrototypeOf(this) as Config).getSessionApprovalMode();
    }
    return this.getApprovalMode();
  }

  /**
   * Returns the AUTO approval mode classifier settings (hints + environment).
   * Returns an empty object when no settings are configured.
   */
  getAutoModeSettings(): AutoModeSettings {
    return this.permissionsAutoMode;
  }

  /**
   * Returns the AUTO mode denialTracking state for the current session.
   * Used by the scheduler to decide whether to fall back from classifier
   * evaluation to manual approval. Session-scoped, never persisted.
   */
  getAutoModeDenialState(): AutoModeDenialState {
    return this.autoModeDenialState;
  }

  /**
   * Replace the AUTO mode denialTracking state. Caller produces the new
   * state via one of the pure transitions in `permissions/denialTracking.ts`
   * (recordAllow / recordBlock / recordUnavailable / recordFallback*).
   */
  setAutoModeDenialState(state: AutoModeDenialState): void {
    this.autoModeDenialState = state;
  }

  /**
   * Returns the approval mode that was active before entering plan mode.
   * Falls back to DEFAULT if no pre-plan mode was recorded.
   */
  getPrePlanMode(): ApprovalMode {
    return this.prePlanMode ?? ApprovalMode.DEFAULT;
  }

  getPlanExecutionMode(): ApprovalMode | undefined {
    return Object.hasOwn(this, 'planExecutionMode')
      ? this.planExecutionMode
      : undefined;
  }

  setPlanMode(enabled: boolean, executionMode: ApprovalMode): void {
    if (isDerivedConfig(this)) {
      throw new Error('Derived Configs cannot change plan workflow mode');
    }
    if (executionMode === ApprovalMode.PLAN) {
      throw new Error('Plan is not an execution approval mode');
    }
    if (
      this.isSessionAgentSession?.() === true &&
      executionMode !== ApprovalMode.DEFAULT
    ) {
      throw new Error(SESSION_AGENT_APPROVAL_MODE_ERROR);
    }
    if (!this.isTrustedFolder() && executionMode !== ApprovalMode.DEFAULT) {
      throw new TrustGateError(
        'Cannot enable privileged approval modes in an untrusted folder.',
      );
    }
    const previousMode = this.approvalMode;
    const previousExecutionMode = this.planExecutionMode;
    if (enabled) this.planExecutionMode = executionMode;
    try {
      this.setApprovalMode(enabled ? ApprovalMode.PLAN : executionMode);
    } catch (error) {
      this.planExecutionMode = previousExecutionMode;
      throw error;
    }
    if (
      enabled &&
      previousMode === ApprovalMode.PLAN &&
      previousExecutionMode !== executionMode
    ) {
      this.notifyApprovalModeChangeListeners();
    }
  }

  getApprovalModeRevision(): number {
    return this.approvalModeRevision;
  }

  private getManualPlanExitNoticeEventState(): ManualPlanExitNoticeEventState {
    if (
      !Object.prototype.hasOwnProperty.call(
        this,
        'manualPlanExitNoticeEventState',
      ) &&
      Object.prototype.hasOwnProperty.call(this, 'approvalMode')
    ) {
      const inheritedEvent = this.manualPlanExitNoticeEventState;
      this.manualPlanExitNoticeEventState = inheritedEvent
        ? { ...inheritedEvent }
        : { version: 0, kind: 'clear' };
    }
    return this.manualPlanExitNoticeEventState;
  }

  private getOwnManualPlanExitNoticeCursorState(): ManualPlanExitNoticeCursorState {
    if (
      !Object.prototype.hasOwnProperty.call(
        this,
        'manualPlanExitNoticeCursorState',
      )
    ) {
      this.manualPlanExitNoticeCursorState = { seenVersion: 0 };
    }
    return this.manualPlanExitNoticeCursorState;
  }

  setApprovalMode(
    mode: ApprovalMode,
    options?: {
      /** @deprecated Model origin no longer changes plan-exit approval. */
      enteredByModel?: boolean;
      /**
       * Set by ExitPlanModeTool for user/leader-approved plan exits. Only the
       * root Session Config may stamp the session-global workflow revision;
       * derived agent configs still clear their local plan-exit notice.
       * Every other PLAN → non-PLAN transition (Shift+Tab, /approval-mode,
       * /plan, ACP setSessionMode, confirm-and-switch) is a manual exit the
       * model was never told about, and queues a one-shot system reminder.
       */
      fromApprovedPlanExit?: boolean;
      /** Suppress a synthetic restore exit notice without approving the plan. */
      fromSessionRestore?: boolean;
    },
  ): void {
    // Specialized execution overlays install an own method that owns
    // child-local approval state; a bare derived Config must stay immutable.
    if (
      isDerivedConfig(this) &&
      !Object.prototype.hasOwnProperty.call(this, 'setApprovalMode')
    ) {
      throw new Error('Derived Configs cannot change approval mode');
    }
    if (
      // Optional call: per-agent configs built over a partial parent (e.g.
      // InProcessBackend's) may not carry the method.
      this.isSessionAgentSession?.() === true &&
      mode !== ApprovalMode.DEFAULT &&
      mode !== ApprovalMode.PLAN
    ) {
      throw new Error(SESSION_AGENT_APPROVAL_MODE_ERROR);
    }
    if (
      !this.isTrustedFolder() &&
      mode !== ApprovalMode.DEFAULT &&
      mode !== ApprovalMode.PLAN
    ) {
      throw new TrustGateError(
        'Cannot enable privileged approval modes in an untrusted folder.',
      );
    }
    // Strip over-broad allow rules (Bash interpreter wildcards, any Agent /
    // Skill allow) on AUTO entry; restore them on AUTO exit. Settings on
    // disk are NEVER touched — this is a runtime-only adjustment of the
    // active PermissionManager rule set. The PermissionManager is `null`
    // until initialize() is called, so skip the hook on early-startup
    // mode changes (the strip will happen via initialize for AUTO-default
    // sessions).
    const fromMode = this.approvalMode;
    if (this.permissionManager) {
      if (mode === ApprovalMode.AUTO && fromMode !== ApprovalMode.AUTO) {
        this.permissionManager.stripDangerousRulesForAutoMode();
      } else if (fromMode === ApprovalMode.AUTO && mode !== ApprovalMode.AUTO) {
        this.permissionManager.restoreDangerousRules();
      }
    }
    // Update all mode bookkeeping only after fallible transition work has
    // succeeded, so callers never observe a partially applied mode change.
    let noticeEvent =
      Config.prototype.getManualPlanExitNoticeEventState.call(this);
    if (!Object.prototype.hasOwnProperty.call(this, 'approvalMode')) {
      noticeEvent = { ...noticeEvent };
      this.manualPlanExitNoticeEventState = noticeEvent;
    }
    if (mode === ApprovalMode.PLAN && fromMode !== ApprovalMode.PLAN) {
      if (!isDerivedConfig(this)) {
        this.goalProposalApprovalController?.abort();
      }
      this.prePlanMode = fromMode;
      noticeEvent.version++;
      noticeEvent.kind = 'clear';
    } else if (mode !== ApprovalMode.PLAN && fromMode === ApprovalMode.PLAN) {
      this.prePlanMode = undefined;
      noticeEvent.version++;
      noticeEvent.kind =
        options?.fromApprovedPlanExit || options?.fromSessionRestore
          ? 'clear'
          : 'manual-exit';
      if (
        options?.fromApprovedPlanExit &&
        Object.getPrototypeOf(this) === Config.prototype
      ) {
        this.approveSessionWorkflowPlanRevision();
      }
    }
    // Any deliberate mode change invalidates the AUTO denialTracking signal.
    if (fromMode !== mode) {
      this.autoModeDenialState = resetDenialState();
      // ...and the session-commit registry behind the AUTO-mode
      // `git commit --amend` exemption, per its contract ("cleared on session
      // end or mode switch"): exemptions must not carry across a boundary
      // where the user re-decides how much the agent may do unattended.
      // Clearing is fail-closed. Gated on a real transition so a no-op re-set,
      // which several callers do, cannot drop registrations still in use.
      // Root Config only, like the workflow-revision stamp above: a derived
      // overlay's `setApprovalMode` delegates here, and a subagent flipping
      // its own mode is child-local, not a decision about the root session's
      // autonomy. Clearing there cost the root a false "not made by the agent
      // in this session" block on its own commit.
      //
      // PLAN is excluded on both legs for the same reason. `enter_plan_mode`
      // is model-callable from AUTO and `exit_plan_mode` restores it, so the
      // round trip is two real transitions that end in the posture it started
      // in — and PLAN cannot execute a commit, so the excursion cannot add an
      // exemption either. Clearing on it bought nothing and cost the agent a
      // false block on its own commit, with no escape from inside AUTO.
      if (
        !isDerivedConfig(this) &&
        mode !== ApprovalMode.PLAN &&
        fromMode !== ApprovalMode.PLAN
      ) {
        clearSessionCommits();
      }
    }
    this.approvalMode = mode;
    if (mode !== ApprovalMode.PLAN) this.planExecutionMode = undefined;
    if (fromMode !== mode) {
      this.approvalModeRevision++;
      if (!isDerivedConfig(this)) {
        this.notifyApprovalModeChangeListeners();
      }
    }
  }

  /**
   * Claims the latest manual plan-exit notice for this conversation.
   */
  takePendingManualPlanExitNotice(): ManualPlanExitNotice | undefined {
    const event = Config.prototype.getManualPlanExitNoticeEventState.call(this);
    const cursor =
      Config.prototype.getOwnManualPlanExitNoticeCursorState.call(this);
    if (event.version <= cursor.seenVersion) {
      return undefined;
    }

    cursor.seenVersion = event.version;
    if (
      event.kind !== 'manual-exit' ||
      this.approvalMode === ApprovalMode.PLAN
    ) {
      return undefined;
    }

    return {
      version: event.version,
      currentMode: this.approvalMode,
    };
  }

  restorePendingManualPlanExitNotice(version: number): void {
    const event = Config.prototype.getManualPlanExitNoticeEventState.call(this);
    const cursor =
      Config.prototype.getOwnManualPlanExitNoticeCursorState.call(this);
    if (
      event.version === version &&
      event.kind === 'manual-exit' &&
      this.approvalMode !== ApprovalMode.PLAN &&
      cursor.seenVersion === version
    ) {
      cursor.seenVersion = Math.max(0, version - 1);
    }
  }

  consumePendingManualPlanExitNotice(): boolean {
    return (
      Config.prototype.takePendingManualPlanExitNotice.call(this) !== undefined
    );
  }

  /**
   * Returns the directory where this session's plan file is stored.
   */
  getPlansDir(): string {
    return this.plansDir;
  }

  /**
   * The plans-directory state (`plansDirectoryConfigured` / `plansDir`) is
   * installed by the canonical Config constructor and inherited by derived
   * Configs through the prototype chain. Derived agent/worktree profiles
   * rebind `targetDir` to their own workspace, but the plan file stays in
   * the owning base's plans directory — so the containment check must
   * compare against the plans owner's project root, not the derived
   * workspace. A teammate whose cwd differs from the parent project root
   * would otherwise fail the assertion, and `savePlanBestEffort` would
   * swallow the throw into a debug warning, silently dropping the plan.
   */
  private getPlansAnchorTargetDir(): string {
    // The canonical Config owns `plansDirectoryConfigured`; a derived
    // Config that owns it is its own anchor. Otherwise walk the prototype
    // chain to the plans-owning base.
    if (
      Object.prototype.hasOwnProperty.call(this, 'plansDirectoryConfigured')
    ) {
      return this.targetDir;
    }
    let current: object | null = Object.getPrototypeOf(this);
    while (current !== null && current !== Config.prototype) {
      if (
        Object.prototype.hasOwnProperty.call(
          current,
          'plansDirectoryConfigured',
        )
      ) {
        return (current as Config).targetDir;
      }
      current = Object.getPrototypeOf(current);
    }
    return this.targetDir;
  }

  private assertPlansDirWithinTargetDir(): void {
    if (!this.plansDirectoryConfigured) {
      return;
    }

    Storage.assertPathWithinDirectory(
      this.plansDir,
      this.getPlansAnchorTargetDir(),
      `plansDirectory must resolve within the project root.`,
    );
  }

  private assertPlanFilePathWithinTargetDir(filePath: string): void {
    if (!this.plansDirectoryConfigured) {
      return;
    }

    Storage.assertPathWithinDirectory(
      filePath,
      this.getPlansAnchorTargetDir(),
      `plansDirectory must resolve within the project root.`,
    );
  }

  private addLegacyPlanLocationWarning(): void {
    try {
      if (!this.plansDirectoryConfigured) {
        return;
      }

      const legacyPlansDir = Storage.getPlansDir();
      const legacyPlanFiles = this.getPlanFileNames(legacyPlansDir);
      if (legacyPlanFiles.length === 0) {
        return;
      }

      const configuredPlanFiles = new Set(this.getPlanFileNames(this.plansDir));
      const hiddenLegacyPlanFiles = legacyPlanFiles.filter(
        (fileName) => !configuredPlanFiles.has(fileName),
      );
      if (hiddenLegacyPlanFiles.length === 0) {
        return;
      }

      this.warnings.push(
        `Warning: Saved plan files exist at ${legacyPlansDir}, but ` +
          `plansDirectory is configured to use ${this.plansDir}. Move ` +
          `existing plan files to ${this.plansDir} if you want to keep ` +
          `using them.`,
      );
    } catch (err: unknown) {
      const message = `Failed to check legacy plan directory migration warning: ${
        err instanceof Error ? err.message : String(err)
      }`;
      this.warnings.push(message);
      this.debugLogger.warn(message, err);
    }
  }

  private getPlanFileNames(plansDir: string): string[] {
    try {
      return fs.readdirSync(plansDir).filter((entry) => entry.endsWith('.md'));
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return [];
      }
      if (code === 'EACCES' || code === 'EPERM') {
        const message = `Failed to read plan directory ${plansDir}: ${
          err instanceof Error ? err.message : String(err)
        }`;
        this.warnings.push(message);
        this.debugLogger.warn(message, err);
        return [];
      }
      throw err;
    }
  }

  /**
   * Returns the file path for this session's plan file.
   */
  getPlanFilePath(): string {
    return path.join(
      this.plansDir,
      `${Storage.sanitizePlanSessionId(this.sessionId)}.md`,
    );
  }

  /**
   * Saves a plan to disk for the current session.
   */
  savePlan(plan: string): void {
    this.assertPlansDirWithinTargetDir();
    const filePath = this.getPlanFilePath();
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    // Write to a temp file first, then atomically rename to avoid
    // leaving a corrupted file if the process crashes mid-write.
    const tmpPath = filePath + '.tmp';
    fs.writeFileSync(tmpPath, plan, 'utf-8');
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') {
        throw err;
      }

      fs.copyFileSync(tmpPath, filePath);
      fs.unlinkSync(tmpPath);
    }
    try {
      this.assertPlanFilePathWithinTargetDir(filePath);
    } catch (err) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Ignore rollback errors; the containment check already failed.
      }
      throw err;
    }
  }

  /**
   * Loads the plan for the current session, or returns undefined if none exists.
   */
  loadPlan(): string | undefined {
    this.assertPlansDirWithinTargetDir();
    const filePath = this.getPlanFilePath();
    this.assertPlanFilePathWithinTargetDir(filePath);
    try {
      return fs.readFileSync(filePath, 'utf-8');
    } catch (error: unknown) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        return undefined;
      }
      throw error;
    }
  }

  getInputFormat(): 'text' | 'stream-json' {
    return this.inputFormat;
  }

  getIncludePartialMessages(): boolean {
    return this.includePartialMessages;
  }

  getAccessibility(): AccessibilitySettings {
    return this.accessibility;
  }

  getShowResponseTokensPerSecond(): boolean {
    return this.showResponseTokensPerSecond;
  }

  getTelemetryEnabled(): boolean {
    return this.telemetrySettings.enabled ?? false;
  }

  isTelemetryInitializationDeferred(): boolean {
    return this.telemetryInitializationDeferred;
  }

  getTelemetryLogPromptsEnabled(): boolean {
    return this.telemetrySettings.logPrompts ?? true;
  }

  getTelemetryUserId(): string | undefined {
    return this.telemetrySettings.userId;
  }

  getTelemetryIncludeSensitiveSpanAttributes(): boolean {
    return this.telemetrySettings.includeSensitiveSpanAttributes ?? false;
  }

  getTelemetrySensitiveSpanAttributeMaxLength(): number {
    return this.telemetrySettings.sensitiveSpanAttributeMaxLength;
  }

  getTelemetryOtlpEndpoint(): string | undefined {
    return this.telemetrySettings.otlpEndpoint ?? DEFAULT_OTLP_ENDPOINT;
  }

  getTelemetryOtlpProtocol(): 'grpc' | 'http' {
    return this.telemetrySettings.otlpProtocol ?? 'grpc';
  }

  getTelemetryOtlpTracesEndpoint(): string | undefined {
    return this.telemetrySettings.otlpTracesEndpoint;
  }

  getTelemetryOtlpLogsEndpoint(): string | undefined {
    return this.telemetrySettings.otlpLogsEndpoint;
  }

  getTelemetryOtlpMetricsEndpoint(): string | undefined {
    return this.telemetrySettings.otlpMetricsEndpoint;
  }

  getTelemetryTarget(): TelemetryTarget {
    return this.telemetrySettings.target ?? DEFAULT_TELEMETRY_TARGET;
  }

  getTelemetryResourceAttributes(): Record<string, string> {
    return this.telemetrySettings.resourceAttributes ?? {};
  }

  getTelemetryMetricsIncludeSessionId(): boolean {
    return this.telemetrySettings.metrics?.includeSessionId ?? false;
  }

  getTelemetryResourceAttributeWarnings(): readonly string[] {
    return this.telemetrySettings.resourceAttributeWarnings ?? [];
  }

  /**
   * Whether to inject W3C `traceparent` on outbound `fetch` requests
   * (LLM SDKs, MCP, WebFetch, etc.). Default false — see
   * `OutboundCorrelationSettings` for rationale.
   */
  getOutboundCorrelationPropagateTraceContext(): boolean {
    return this.outboundCorrelationSettings.propagateTraceContext ?? false;
  }

  /**
   * Whether `customHeaders` values may carry runtime placeholders. See
   * {@link OutboundCorrelationSettings.allowDynamicHeaderValues}; consumed by
   * `core/outbound-dynamic-headers.ts`.
   */
  getOutboundAllowDynamicHeaderValues(): boolean {
    return this.outboundCorrelationSettings.allowDynamicHeaderValues ?? false;
  }

  getTelemetryOutfile(): string | undefined {
    return this.telemetrySettings.outfile;
  }

  getGitCoAuthor(): GitCoAuthorSettings {
    return this.gitCoAuthor;
  }

  getLlmClient(): LlmClient {
    return this.llmClient;
  }

  /** @deprecated Use `getLlmClient`; retained until a future major release. */
  getGeminiClient(): LlmClient {
    return this.getLlmClient();
  }

  private getOwnActiveTodoReminders(): Map<string, string> {
    if (!Object.prototype.hasOwnProperty.call(this, 'activeTodoReminders')) {
      this.activeTodoReminders = new Map();
    }
    return this.activeTodoReminders;
  }

  private getOwnActiveTodoWorkChainOwners(): Map<string, string> {
    if (
      !Object.prototype.hasOwnProperty.call(this, 'activeTodoWorkChainOwners')
    ) {
      this.activeTodoWorkChainOwners = new Map();
    }
    return this.activeTodoWorkChainOwners;
  }

  private getOwnActiveTodoReminderTurns(): Map<string, number> {
    if (
      !Object.prototype.hasOwnProperty.call(this, 'activeTodoReminderTurns')
    ) {
      this.activeTodoReminderTurns = new Map();
    }
    return this.activeTodoReminderTurns;
  }

  getActiveTodoWorkChainOwner(
    promptId: string,
    fallbackOwner = promptId,
  ): string {
    return (
      this.getOwnActiveTodoWorkChainOwners().get(promptId) ?? fallbackOwner
    );
  }

  getActiveTodoReminder(promptId: string): string | undefined {
    return this.getOwnActiveTodoReminders().get(
      this.getActiveTodoWorkChainOwner(promptId),
    );
  }

  /**
   * The owner of the prompt id that last WROTE the session-scoped plan file
   * (i.e. a real, non-no-op `todo_write`). The continuation guard only
   * carries a registered reminder when the foreground head still owns the
   * authoritative plan; an isolated cron/notification/Goal turn that rewrites
   * the plan under its own owner must not re-deliver the foreground's stale
   * snapshot.
   */
  getActiveTodoPlanWriterOwner(): string | undefined {
    return this.activeTodoPlanWriterOwner;
  }

  /**
   * Records the owner of the prompt id that just wrote the session plan file.
   * Called only from the real write path of `todo_write` (never the no-op
   * `isDeepStrictEqual` short-circuit), so a foreign no-op write cannot
   * suppress a still-accurate continuation.
   */
  recordActiveTodoPlanWriter(promptId: string): void {
    this.activeTodoPlanWriterOwner = this.getActiveTodoWorkChainOwner(promptId);
  }

  /**
   * Reads the reminder for injection, re-issuing it only every
   * ACTIVE_TODO_REMINDER_REFRESH_TURNS tool turns: each injected copy lands in
   * chat history permanently, so per-turn injection would grow the context
   * linearly with tool turns. `force` is for turn-start injections (retry /
   * related automatic turns) and for the mid-turn injection when a top-level
   * Agent tool result returns (delegation advanced the plan while the parent
   * earned only one tool turn, so the cadence cannot come due on its own).
   * Both always need the context and reset the cadence.
   */
  takeActiveTodoReminder(promptId: string, force = false): string | undefined {
    const owner = this.getActiveTodoWorkChainOwner(promptId);
    const reminder = this.getOwnActiveTodoReminders().get(owner);
    if (!reminder) return undefined;
    const turns = this.getOwnActiveTodoReminderTurns();
    const elapsed = (turns.get(owner) ?? 0) + 1;
    if (!force && elapsed < ACTIVE_TODO_REMINDER_REFRESH_TURNS) {
      turns.set(owner, elapsed);
      return undefined;
    }
    turns.set(owner, 0);
    return reminder;
  }

  setActiveTodoReminder(promptId: string, reminder: string | undefined): void {
    const reminders = this.getOwnActiveTodoReminders();
    const owner = this.getActiveTodoWorkChainOwner(promptId);
    if (reminder) {
      reminders.set(owner, reminder);
      // The todo_write result itself just presented the full state.
      this.getOwnActiveTodoReminderTurns().set(owner, 0);
    } else {
      // `todo_write` passes `undefined` only once the list has no unfinished
      // items, and the plan file it just wrote is session-scoped. Clearing
      // only the caller's owner strands the foreground reminder when a
      // related automatic turn (cron/notification/subagent/Goal) completes
      // the shared plan, so the next ordinary turn re-chains a finished plan
      // (#10953). A non-completion write always passes a reminder string, so
      // `undefined` here is unambiguous completion: clear session-wide.
      reminders.clear();
      this.getOwnActiveTodoReminderTurns().clear();
      this.activeTodoPlanWriterOwner = undefined;
    }
  }

  startActiveTodoWorkChain(promptId: string, continuedFrom?: string): void {
    const reminders = this.getOwnActiveTodoReminders();
    const owners = this.getOwnActiveTodoWorkChainOwners();
    if (!continuedFrom) {
      reminders.clear();
      owners.clear();
      this.getOwnActiveTodoReminderTurns().clear();
      owners.set(promptId, promptId);
      return;
    }

    const owner = this.getActiveTodoWorkChainOwner(continuedFrom);
    for (const reminderOwner of reminders.keys()) {
      if (reminderOwner !== owner) reminders.delete(reminderOwner);
    }
    // Re-point the chain to `promptId` without dropping still-live related
    // automatic turns that resolve to `owner`: their completion todo_write
    // must still reach the shared owner to delete a finished plan.
    // `owners.clear()` orphans those mappings (and their release call is
    // already skipped once a UserQuery cleared the automatic-turn id set), so
    // a completed plan's reminder survives and keeps reporting unfinished
    // work. Drop only entries whose mapped owner is being discarded.
    for (const [mappedPromptId, mappedOwner] of owners) {
      if (mappedOwner !== owner) owners.delete(mappedPromptId);
    }
    // Drop the superseded foreground head: every continuing ordinary turn
    // re-points the chain, and without pruning the previous head each of them
    // would accumulate as a dead `promptId -> owner` entry for the life of
    // the session. Still-live related automatic turns mapping to `owner` are
    // preserved by the loop above, so their completion todo_write still
    // reaches the shared owner.
    owners.delete(continuedFrom);
    owners.set(promptId, owner);
  }

  startAutomaticActiveTodoWorkChain(
    promptId: string,
    continuedFrom?: string,
  ): void {
    const reminders = this.getOwnActiveTodoReminders();
    const owners = this.getOwnActiveTodoWorkChainOwners();
    const owner = continuedFrom
      ? this.getActiveTodoWorkChainOwner(continuedFrom)
      : promptId;
    owners.set(promptId, owner);
    if (owner === promptId) reminders.delete(owner);
  }

  endAutomaticActiveTodoWorkChain(promptId: string): void {
    const owners = this.getOwnActiveTodoWorkChainOwners();
    const owner = this.getActiveTodoWorkChainOwner(promptId);
    owners.delete(promptId);
    if (![...owners.values()].includes(owner)) {
      this.getOwnActiveTodoReminders().delete(owner);
    }
  }

  /**
   * Clears all active-todo reminder state (reminders, work-chain owners, and
   * cadence counters) without a session transition. Used when history is
   * discarded (rewind / restore / setHistory) so a reminder describing the
   * discarded timeline cannot survive and steer the model back to work that
   * no longer exists. `startNewSession` funnels its per-session clear through
   * here too.
   */
  clearActiveTodoReminders(): void {
    this.getOwnActiveTodoReminders().clear();
    this.getOwnActiveTodoWorkChainOwners().clear();
    this.getOwnActiveTodoReminderTurns().clear();
    this.activeTodoPlanWriterOwner = undefined;
  }

  /**
   * Session-scoped memory pressure monitor. Derived Configs inherit the
   * parent's monitor until this getter installs an own monitor backed by the
   * inherited pressure config snapshot. This mirrors getFileReadCache().
   */
  getMemoryPressureMonitor(): MemoryPressureMonitor | undefined {
    if (!Object.prototype.hasOwnProperty.call(this, 'memoryPressureMonitor')) {
      const inheritedMonitor = this.memoryPressureMonitor;
      if (inheritedMonitor) {
        const inheritedConfig = this.memoryPressureConfig;
        if (!inheritedConfig) {
          throw new Error(
            'Inherited memory pressure monitor is missing config',
          );
        }
        this.memoryPressureConfig = { ...inheritedConfig };
        this.memoryPressureMonitor = new MemoryPressureMonitor(
          this,
          this.memoryPressureConfig,
        );
      }
    }
    return this.memoryPressureMonitor;
  }

  getCronScheduler(): CronScheduler {
    if (!this.cronScheduler) {
      this.cronScheduler = new CronScheduler(
        this.getProjectRoot(),
        this.getCronRecurringMaxAgeDays() * 24 * 60 * 60 * 1000,
        // Gates run with this session's cwd, environment and permission
        // state — in the daemon that is the ACP child's, not the daemon's.
        { runGate: createCronGateRunner(this) },
      );
    }
    return this.cronScheduler;
  }

  /**
   * Days a recurring cron job lives before auto-expiring; `Infinity`
   * means no expiry. Resolved once at construction (see
   * `resolveCronRecurringMaxAgeDays`) so mid-session env changes cannot
   * make the tool description, tool output, and scheduler disagree.
   */
  getCronRecurringMaxAgeDays(): number {
    return this.cronRecurringMaxAgeDays;
  }

  isCronEnabled(): boolean {
    if (this.shellExecutionSandbox) return false;
    if (process.env['QWEN_CODE_DISABLE_CRON'] === '1') return false;
    return this.cronEnabled;
  }

  /**
   * Whether the built-in `list_directory` tool is enabled. Opt-in: the tool
   * is disabled by default and turns on through the
   * `tools.listDirectory.enabled` setting or by being explicitly listed in
   * the `coreTools` allowlist.
   *
   * Permission rules deliberately do NOT enable it. `permissions.allow` is
   * pure auto-approval and does not decide what gets registered (#10075),
   * and `tools.eager` only demotes unlisted tools to deferred — it never
   * promotes a disabled tool into existence.
   */
  isLsToolEnabled(): boolean {
    if (this.lsToolEnabled) return true;
    return (
      this.getCoreTools()?.some(
        (name) => parseRule(name).toolName === ToolNames.LS,
      ) ?? false
    );
  }

  isTodoWriteEnabled(): boolean {
    return this.todoWriteEnabled;
  }

  isAgentTeamEnabled(): boolean {
    if (this.shellExecutionSandbox) return false;
    // Agent team is experimental and opt-in: enabled via settings or env var
    if (process.env['QWEN_CODE_ENABLE_AGENT_TEAM'] === '1') return true;
    return this.agentTeamEnabled;
  }

  isUnifiedAgentLoopEnabled(surface: AgentLoopSurface): boolean {
    return resolveAgentLoopSwitch({
      env: process.env['QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP'],
      setting: this.unifiedAgentLoopEnabled,
      surface,
      surfaceDefault: UNIFIED_SURFACE_DEFAULTS[surface],
      variable: 'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP',
    });
  }

  isEventBusAgentLoopEnabled(surface: AgentLoopSurface): boolean {
    return resolveAgentLoopSwitch({
      env: process.env['QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP'],
      setting: this.eventBusAgentLoopEnabled,
      surface,
      surfaceDefault: EVENT_BUS_SURFACE_DEFAULTS[surface],
      variable: 'QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP',
    });
  }

  /** Whether the caller needs tool settlement before it reuses the agent or workspace. */
  requiresAgentToolSettlement(): boolean {
    return false;
  }

  /**
   * The loop path a surface runs: unified off -> legacy; otherwise the kernel
   * only when the event-bus switch is on AND the surface's execution branch
   * actually enters it, else shared. Speculation and the Hosted Harness never
   * read the event-bus switch (their rounds always run on the shared loop), so
   * both are capped at shared even with both switches on.
   */
  getAgentLoopPath(surface: AgentLoopSurface): AgentLoopPath {
    if (!this.isUnifiedAgentLoopEnabled(surface)) return 'legacy';
    if (!this.isEventBusAgentLoopEnabled(surface)) return 'shared';
    if (surface === 'speculation' || surface === 'hosted') return 'shared';
    return 'kernel';
  }

  /**
   * Whether persistent workspace Agents may answer @-mentions in chat
   * sessions.
   *
   * Independent of {@link isAgentTeamEnabled}: neither flag implies the other,
   * and enabling this one permits collaboration without opening any Agent to
   * an outside caller — that stays a separate, explicit act.
   */
  isAgentCollaborationEnabled(): boolean {
    if (process.env['QWEN_CODE_ENABLE_AGENT_COLLABORATION'] === '1') {
      return true;
    }
    return this.agentCollaborationEnabled;
  }

  isArtifactEnabled(): boolean {
    if (this.shellExecutionSandbox) return false;
    // Publishing writes outside the project and opens a browser, so it is
    // limited to interactive or managed preview sessions, excluding SDK use.
    // Managed previews render in Web Shell instead of opening a host browser.
    // QWEN_CODE_DISABLE_ARTIFACT
    // hard-disables both artifact tools; QWEN_CODE_ENABLE_ARTIFACT remains as
    // a compatibility override for old configs that explicitly disabled them.
    if (process.env['QWEN_CODE_DISABLE_ARTIFACT'] === '1') return false;
    if (this.sdkMode) return false;
    if (!this.interactive && !this.isArtifactSnapshotsEnabled()) return false;
    if (process.env['QWEN_CODE_ENABLE_ARTIFACT'] === '1') return true;
    return this.artifactEnabled;
  }

  private sessionSourceService?: SessionSourceService;
  private sessionSourceServiceFactory?: () => SessionSourceService;

  setSessionSourceServiceFactory(factory: () => SessionSourceService): void {
    this.sessionSourceServiceFactory = factory;
    this.sessionSourceService = factory();
  }

  getSessionSourceService(): SessionSourceService | undefined {
    return Object.hasOwn(this, 'sessionSourceService')
      ? this.sessionSourceService
      : undefined;
  }

  private generatedUiStateService?: GeneratedUiStateService;
  private generatedUiStateServiceFactory?: () => GeneratedUiStateService;

  setGeneratedUiStateServiceFactory(
    factory: () => GeneratedUiStateService,
  ): void {
    this.generatedUiStateServiceFactory = factory;
    this.generatedUiStateService = factory();
  }

  getGeneratedUiStateService(): GeneratedUiStateService | undefined {
    return Object.hasOwn(this, 'generatedUiStateService')
      ? this.generatedUiStateService
      : undefined;
  }

  isRecordArtifactEnabled(): boolean {
    if (!this.artifactRecordingSupported) return false;
    if (process.env['QWEN_CODE_DISABLE_ARTIFACT'] === '1') return false;
    if (this.sdkMode) return false;
    if (process.env['QWEN_CODE_ENABLE_ARTIFACT'] === '1') return true;
    return this.artifactEnabled;
  }

  getArtifactPublisherKind(): 'local' | 'host' | 'oss' {
    return this.artifactPublisher;
  }

  isArtifactSnapshotsEnabled(): boolean {
    return this.artifactSnapshotsEnabled && this.chatRecordingEnabled;
  }

  setArtifactSnapshotsEnabled(enabled: boolean): void {
    this.artifactSnapshotsEnabled = enabled;
  }

  getArtifactHostConfig(): ArtifactHostConfig | undefined {
    return this.artifactHost;
  }

  getArtifactOssConfig(): ArtifactOssConfig | undefined {
    return this.artifactOss;
  }

  isOmniEnabled(): boolean {
    // Bare mode means the minimal toolset and no experimental pipelines:
    // gating here (the single choke point) keeps every omni surface off —
    // tool registration, content normalization, the ffmpeg runtime
    // assertion, and the delivery gate — and deliberately wins over the
    // env-var opt-in below.
    if (this.bareMode) return false;
    // Omni is experimental and opt-in: enabled via settings or env var.
    if (process.env['QWEN_CODE_ENABLE_OMNI'] === '1') return true;
    return this.omniEnabled;
  }

  getOmniMaxUploadFileBytes(): number | undefined {
    return this.omniMaxUploadFileBytes;
  }

  getOmniMaxEstimatedTokens(): number | undefined {
    return this.omniMaxEstimatedTokens;
  }

  getOmniMaxDurationSeconds(): number | undefined {
    return this.omniMaxDurationSeconds;
  }

  getOmniUrlDownloadMaxFileBytes(): number | undefined {
    return this.omniUrlDownloadMaxFileBytes;
  }

  getOmniUploadUrlTtlHours(): number | undefined {
    return this.omniUploadUrlTtlHours;
  }

  getOmniUploadConfig(): OmniUploadConfig | undefined {
    return this.omniUploadConfig;
  }

  getOmniPolicyToolsSettings(): OmniPolicyToolsSettings | undefined {
    return this.omniPolicyTools;
  }

  async loadOmniMediaReader(): Promise<typeof import('../omni/index.js')> {
    return import('../omni/index.js');
  }

  /** Normalized `omni.processing` view. Undefined until tool warmup
   * completes (or when omni is disabled). */
  getOmniProcessingConfig(): NormalizedOmniProcessingConfig | undefined {
    return this.omniProcessingConfig;
  }

  /** Normalized `omni.memory` view. Undefined until initialize()
   * completes (or when omni is disabled). */
  getOmniMemoryConfig(): NormalizedOmniMemoryConfig | undefined {
    return this.omniMemoryConfig;
  }

  /** Normalize `omni.memory` on first use (idempotent). Called from
   * createToolRegistry — which runs BEFORE initialize()'s omni
   * normalization block and needs `recall.mode` to gate the recall
   * tool's registration (D10) — and again from initialize() as a
   * no-op backstop. Invalid settings throw OmniMemoryConfigError:
   * startup-fatal on both paths. */
  private async ensureOmniMemoryConfig(): Promise<NormalizedOmniMemoryConfig> {
    if (!this.omniMemoryConfig) {
      const { normalizeOmniMemoryConfig } = await import(
        '../services/media-memory/config.js'
      );
      this.omniMemoryConfig = normalizeOmniMemoryConfig(this.omniMemory);
    }
    return this.omniMemoryConfig;
  }

  /** Session registry binding persistent media-memory identities to the
   * opaque `resourceId` handles the model references (M §5.2). One
   * instance per session; a handle is only meaningful in the session
   * that minted it. */
  getOmniMediaResourceRegistry(): MediaResourceRegistry {
    this.omniMediaResourceRegistry ??= new MediaResourceRegistry();
    return this.omniMediaResourceRegistry;
  }

  getOmniQuarantineRetentionDays(): number {
    // A zero/negative/NaN setting would make the recovery sweep treat the
    // whole quarantine as expired (or break its cutoff comparisons) —
    // fall back to the default instead of propagating nonsense.
    const days = this.omniQuarantineRetentionDays;
    return typeof days === 'number' && Number.isFinite(days) && days > 0
      ? days
      : 7;
  }

  getOmniQuarantineMaxBytes(): number {
    const bytes = this.omniQuarantineMaxBytes;
    return typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0
      ? bytes
      : 5 * 1024 * 1024 * 1024;
  }

  getOmniStorageRetentionDays(): number {
    // Zero/negative/NaN/sub-day values would gut the retention grace the
    // GC's multi-process argument leans on — fall back to the default
    // instead (the schema promises `minimum: 1`; enforce it here too,
    // since settings loading never validates jsonSchemaOverride).
    const days = this.omniStorageRetentionDays;
    return typeof days === 'number' && Number.isFinite(days) && days >= 1
      ? days
      : 14;
  }

  getOmniStorageMaxTotalBytes(): number {
    const bytes = this.omniStorageMaxTotalBytes;
    return typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0
      ? bytes
      : 20 * 1024 * 1024 * 1024;
  }

  resolveImageGenerationModel(
    setting: string | undefined,
  ): ImageGenerationConfig | undefined {
    const parsedSetting = parseVisionModelSetting(setting);
    if (!parsedSetting) return undefined;

    let selector;
    try {
      selector = resolveModelId(parsedSetting.selector);
    } catch {
      return undefined;
    }
    if (!selector) return undefined;

    if (
      selector.authType === AuthType.QWEN_SUBSCRIPTION &&
      (!parsedSetting.baseUrl ||
        parsedSetting.baseUrl === QWEN_SUBSCRIPTION_BASE_URL) &&
      !new QwenSubscriptionSession().isSignedIn()
    ) {
      return {
        model: selector.modelId,
        baseUrl: new URL('/api/v1', QWEN_SUBSCRIPTION_BASE_URL).href,
        authType: AuthType.QWEN_SUBSCRIPTION,
      };
    }

    const routeMatches = this.getAllConfiguredModels().filter(
      (model) =>
        isImageGenerationCapable(model) &&
        !model.fastOnly &&
        !model.voiceOnly &&
        model.id === selector.modelId &&
        (!selector.authType || model.authType === selector.authType) &&
        (!parsedSetting.baseUrl || model.baseUrl === parsedSetting.baseUrl),
    );
    if (routeMatches.length !== 1) return undefined;

    const match = routeMatches[0]!;
    if (match.authType === AuthType.QWEN_SUBSCRIPTION) {
      if (!match.subscriptionScenes?.includes('image')) return undefined;
      return {
        model: match.id,
        baseUrl: new URL('/api/v1', QWEN_SUBSCRIPTION_BASE_URL).href,
        authType: AuthType.QWEN_SUBSCRIPTION,
      };
    }
    const apiKeyEnv = match.envKey?.trim();
    const configuredBaseUrl = match.registryBaseUrl?.trim();
    if (!apiKeyEnv || !configuredBaseUrl) return undefined;

    const baseUrl = normalizeImageGenerationBaseUrl(
      parsedSetting.baseUrl ?? configuredBaseUrl,
    );
    if (!baseUrl) return undefined;

    return {
      model: match.id,
      baseUrl,
      apiKeyEnv,
    };
  }

  getImageGenerationConfig(): ImageGenerationConfig | undefined {
    if (this.bareMode || this.safeMode) return undefined;
    return this.resolveImageGenerationModel(this.imageModel);
  }

  isImageGenerationEnabled(): boolean {
    if (this.shellExecutionSandbox) return false;
    return this.getImageGenerationConfig() !== undefined;
  }

  shouldAutoOpenArtifact(): boolean {
    if (this.isArtifactSnapshotsEnabled()) return false;
    if (process.env['QWEN_ARTIFACT_NO_AUTO_OPEN'] === '1') return false;
    return this.artifactAutoOpen && !this.isBrowserLaunchSuppressed();
  }

  isWorkflowsEnabled(): boolean {
    if (this.shellExecutionSandbox) return false;
    if (this.provisionalWorkspace) return false;
    // Workflows are opt-in via settings, env, or the bundled review skill.
    // P1 also honors a kill switch: QWEN_CODE_DISABLE_WORKFLOWS=1 forces off
    if (process.env['QWEN_CODE_DISABLE_WORKFLOWS'] === '1') return false;
    if (process.env['QWEN_CODE_ENABLE_WORKFLOWS'] === '1') return true;
    return this.workflowsEnabled ?? false;
  }

  setWorkflowsEnabled(enabled: boolean | undefined): void {
    this.workflowsEnabled = enabled;
    this.refreshWorkflowMode();
  }

  /**
   * Applies a reloaded `tools.workflowsEnabled`. When the settings leave it
   * unset, workflows the bundled review skill turned on stay on: that enable
   * never came from settings, and undoing it on an unrelated settings change
   * would end the review's background runs. A value the settings do give
   * replaces it.
   */
  applyWorkflowsEnabledSetting(enabled: boolean | undefined): void {
    if (enabled === undefined && this.workflowsEnabledByReviewSkill) return;
    this.workflowsEnabledByReviewSkill = false;
    this.setWorkflowsEnabled(enabled);
  }

  isWorkflowModeSupported(): boolean {
    return (
      !isDerivedConfig(this) &&
      this.chatRecordingEnabled &&
      this.sessionExecutionEngine !== 'managed' &&
      !this.executionEnvironment &&
      this.sessionSourceType !== 'agent' &&
      this.sessionSourceType !== 'agent-host' &&
      !this.shutdownRequested &&
      !this.sessionWriterShutdownRequested
    );
  }

  getWorkflowMode(): WorkflowModeState {
    if (!this.isWorkflowModeSupported()) {
      return {
        requested: false,
        available: false,
        effective: false,
        reason: 'unsupported',
      };
    }
    const requested = this.workflowModeContext.getRequested();
    if (!this.workflowModeReady) {
      return {
        requested,
        available: false,
        effective: false,
        reason: 'initializing',
      };
    }
    let available = false;
    try {
      available = resolveWorkflowContext(this) !== null;
    } catch {
      // A registry refresh can temporarily make authoring unavailable.
    }
    return {
      requested,
      available,
      effective: requested && available,
      ...(!available ? { reason: 'workflow_unavailable' } : {}),
    };
  }

  stageInitialWorkflowMode(enabled: boolean): void {
    if (typeof enabled !== 'boolean') {
      throw new Error('Workflow mode must be a boolean');
    }
    if (!this.isWorkflowModeSupported()) {
      throw new Error('Workflow mode is unsupported for this session');
    }
    if (this.initialized) {
      throw new Error(
        'Initial workflow mode must be staged before initialization',
      );
    }
    if (
      this.initialWorkflowMode !== undefined &&
      this.initialWorkflowMode !== enabled
    ) {
      throw new Error('Conflicting initial workflow mode values');
    }
    this.initialWorkflowMode = enabled;
  }

  async setWorkflowMode(enabled: boolean): Promise<WorkflowModeState> {
    if (typeof enabled !== 'boolean') {
      throw new Error('Workflow mode must be a boolean');
    }
    if (!this.isWorkflowModeSupported()) {
      throw new Error('Workflow mode is unsupported for this session');
    }
    if (getInvocationContext()?.workflowModeWriteAllowed === false) {
      throw new Error('Workspace is not trusted.');
    }
    if (!this.workflowModeReady) {
      throw new Error('Workflow mode is not initialized');
    }
    if (this.getLlmClient().isTelemetrySwapInProgress()) {
      throw new Error(
        'A session switch is in progress. Try again in a moment.',
      );
    }
    const epoch = this.workflowModeEpoch;
    const recorder = this.chatRecordingService;
    const write = this.workflowModeWriteTail.then(async () => {
      if (
        epoch !== this.workflowModeEpoch ||
        recorder !== this.chatRecordingService ||
        !this.isWorkflowModeSupported()
      ) {
        throw new Error('Workflow mode session changed');
      }
      const state = this.getWorkflowMode();
      if (enabled && !state.available) {
        throw new Error('Workflow mode is unavailable in this session');
      }
      if (!recorder) throw new SessionWriterUnavailableError();
      await recorder.recordSessionWorkflowMode(enabled);
      if (
        epoch !== this.workflowModeEpoch ||
        recorder !== this.chatRecordingService ||
        !this.isWorkflowModeSupported()
      ) {
        throw new Error('Workflow mode session changed');
      }
      const changed =
        !this.workflowModeContext.hasRecord() ||
        this.workflowModeContext.getRequested() !== enabled;
      this.workflowModeContext.setRequested(enabled);
      if (changed) this.workflowModePublishedState = undefined;
      this.refreshWorkflowMode();
      return this.getWorkflowMode();
    });
    this.workflowModeWriteTail = write.then(
      () => undefined,
      () => undefined,
    );
    return write;
  }

  onWorkflowModeChange(
    listener: (state: WorkflowModeState) => void,
  ): () => void {
    if (!this.isWorkflowModeSupported()) return () => {};
    this.workflowModeListeners.add(listener);
    return () => this.workflowModeListeners.delete(listener);
  }

  refreshWorkflowMode(): void {
    if (isDerivedConfig(this)) return;
    const state = Object.freeze(this.getWorkflowMode());
    this.workflowModeContext.observeAvailability(state.available);
    const previous = this.workflowModePublishedState;
    this.workflowModePublishedState = state;
    if (
      previous?.requested === state.requested &&
      previous.available === state.available &&
      previous.reason === state.reason
    ) {
      return;
    }
    for (const listener of this.workflowModeListeners) {
      try {
        listener(state);
      } catch (error) {
        this.debugLogger.warn('Workflow mode listener failed:', error);
      }
    }
  }

  resetWorkflowModeContext(): void {
    if (this.isWorkflowModeSupported()) {
      this.workflowModeContext.resetContext();
    }
  }

  hasWorkflowModeContext(): boolean {
    return (
      this.isWorkflowModeSupported() && this.workflowModeContext.hasContext()
    );
  }

  async captureWorkflowModeState(): Promise<WorkflowModeSnapshot> {
    // The swap latch blocks new writes; include any write already in flight.
    await this.workflowModeWriteTail;
    return this.isWorkflowModeSupported()
      ? this.workflowModeContext.snapshot()
      : new WorkflowModeContext().snapshot();
  }

  restoreWorkflowModeState(snapshot: WorkflowModeSnapshot): void {
    if (!this.isWorkflowModeSupported()) return;
    this.workflowModeEpoch++;
    this.workflowModeContext.restoreSnapshot(snapshot);
    this.chatRecordingService?.restoreSessionWorkflowMode(
      snapshot.recorded ? snapshot.requested : undefined,
    );
    // Rollback replays persisted history, which can omit live notices.
    this.workflowModeContext.resetContext();
    this.refreshWorkflowMode();
  }

  prepareWorkflowMode(keyword: WorkflowIntent | null): PreparedWorkflowMode {
    if (!this.isWorkflowModeSupported() || !this.workflowModeReady) {
      return { reminder: keyword?.reminder };
    }
    this.refreshWorkflowMode();
    let context = null;
    try {
      context = resolveWorkflowContext(this);
    } catch {
      // Keep a pending exit even when registry resolution fails.
    }
    return this.workflowModeContext.prepare(context, keyword);
  }

  getWorkflowKeywordTriggerEnabled(): boolean {
    return this.workflowKeywordTriggerEnabled;
  }

  setWorkflowKeywordTriggerEnabled(enabled: boolean): void {
    this.workflowKeywordTriggerEnabled = enabled;
  }

  async enableReviewWorkflow(): Promise<void> {
    if (
      this.shellExecutionSandbox ||
      this.workflowsEnabled === false ||
      !isTopLevelSession() ||
      this.getBareMode() ||
      this.provisionalWorkspace ||
      process.env['QWEN_CODE_DISABLE_WORKFLOWS'] === '1'
    ) {
      return;
    }
    if (await this.registerWorkflowTool(this.getToolRegistry())) {
      this.workflowsEnabledByReviewSkill ||= this.workflowsEnabled !== true;
      this.setWorkflowsEnabled(true);
      await this.getLlmClient().setTools();
    }
  }

  /**
   * Registers the `autofix_pr` tool on demand when the bundled `/autofix-pr`
   * skill activates, so ordinary sessions do not carry it in their tool list.
   */
  async enableAutofixPrTool(): Promise<void> {
    if (
      this.sessionExecutionEngine === 'managed' ||
      this.getExecutionEnvironment() ||
      this.shellExecutionSandbox ||
      this.getBareMode() ||
      this.provisionalWorkspace ||
      this.isWorkspaceAgentSession() ||
      !isTopLevelSession()
    ) {
      return;
    }
    const registry = this.getToolRegistry();
    if (!registry) return;
    if (await this.registerAutofixPrTool(registry)) {
      await this.getLlmClient()?.setTools();
    }
  }

  /**
   * Pure gate check — MUST stay a read. This method is reached
   * unconditionally by every revision read path
   * (`getSessionWorkflowPlanRevision`, `isSessionWorkflowTodoContextActive`),
   * including through `Object.create(base)` Config wrappers. An assignment
   * here would land as an OWN property on such a wrapper and permanently
   * shadow the session-global base value (a gate-off read in one subagent
   * would then hide revisions the base approves later). Invalidation
   * belongs in the explicit writers: `setSessionWorkflowEnabledProvider`
   * below clears on an explicit gate change, and the read paths already
   * gate on this method, so an off gate hides the revision without
   * destroying it.
   */
  isSessionWorkflowEnabled(): boolean {
    if (this.shellExecutionSandbox) return false;
    return (
      this.sessionWorkflowEnabledProvider?.() ?? this.sessionWorkflowEnabled
    );
  }

  setSessionWorkflowEnabledProvider(provider?: () => boolean): void {
    this.sessionWorkflowEnabledProvider = provider;
    if (!this.isSessionWorkflowEnabled()) {
      this.sessionWorkflowPlanRevision = undefined;
    }
  }

  /**
   * Registers the host's factory for subagents that declare an `executor`
   * block. `packages/core` has no ACP dependency, so the implementation lives
   * in the host package; see `ExternalAgentExecutor`.
   *
   * A definition that declares an executor while none is registered fails
   * loudly at spawn time rather than silently running in-process — silent
   * substitution is the exact failure mode this seam exists to prevent.
   */
  setExternalAgentExecutor(executor?: ExternalAgentExecutor): void {
    this.externalAgentExecutor = executor;
  }

  getExternalAgentExecutor(): ExternalAgentExecutor | undefined {
    return this.externalAgentExecutor;
  }

  getAgentExecutionBackend(): 'container' | undefined {
    return this.agentExecutionBackend;
  }

  getExecutionEnvironmentFactory(): ExecutionEnvironmentFactory | undefined {
    return this.shutdownRequested || this.executionShutdown.signal.aborted
      ? undefined
      : this.executionEnvironmentFactory;
  }

  getExecutionEnvironment(): ExecutionEnvironment | undefined {
    return this.executionEnvironment;
  }

  shutdownExecutionEnvironments(): Promise<void> {
    if (isDerivedConfig(this)) {
      return (
        Object.getPrototypeOf(this) as Config
      ).shutdownExecutionEnvironments();
    }
    this.executionShutdown.abort();
    if (this.executionCleanupPromise) return this.executionCleanupPromise;
    const cleanup = Promise.allSettled(
      [...(this.executionEnvironments ?? [])].map(async (pending) => {
        let environment: ExecutionEnvironment;
        try {
          environment = await pending;
        } catch (error) {
          if (error instanceof ExecutionCleanupError) {
            if (!error.retryCleanup) throw error;
            await error.retryCleanup();
          }
          this.executionEnvironments?.delete(pending);
          return;
        }
        await environment.dispose();
        this.executionEnvironments?.delete(pending);
      }),
    ).then((results) => {
      const errors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason as unknown] : [],
      );
      if (errors.length)
        throw new AggregateError(errors, errors.map(String).join('; '));
    });
    let timer: ReturnType<typeof setTimeout>;
    // Finish or report before the CLI's 2-second per-cleanup exit deadline.
    this.executionCleanupPromise = new Promise<void>((resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new ExecutionCleanupError(
              `Container cleanup is still pending for workspace ${this.getWorkingDir()}. Keep its workspace and inspect qwen-agent-* containers and qwen-agent-executor-* temporary directories before manual removal.`,
            ),
          ),
        1_000,
      );
      cleanup.then(resolve, reject);
    })
      .catch((error: unknown) => {
        // eslint-disable-next-line no-console -- exit cleanup errors must survive debug-only and best-effort callers
        console.warn(
          `Container execution cleanup incomplete: ${String(error)}`,
        );
        throw error;
      })
      .finally(() => clearTimeout(timer));
    // Keep a timed-out attempt shared until its underlying work settles.
    const clear = () => {
      this.executionCleanupPromise = undefined;
    };
    void cleanup.then(clear, clear);
    return this.executionCleanupPromise;
  }

  registerExecutionEnvironment(
    pending: Promise<ExecutionEnvironment>,
  ): () => void {
    if (isDerivedConfig(this)) {
      return (
        Object.getPrototypeOf(this) as Config
      ).registerExecutionEnvironment(pending);
    }
    this.executionEnvironments ??= new Set();
    this.executionEnvironments.add(pending);
    return () => this.executionEnvironments?.delete(pending);
  }

  getSessionWorkflowPlanRevision(): SessionWorkflowPlanRevision | undefined {
    if (!this.isSessionWorkflowEnabled()) return undefined;
    return this.sessionWorkflowPlanRevision;
  }

  setSessionWorkflowPlanRevision(
    revision: SessionWorkflowPlanRevision | undefined,
  ): void {
    if (
      !this.isSessionWorkflowEnabled() ||
      revision === undefined ||
      revision.planId.trim() === '' ||
      revision.sourceCallId.trim() === ''
    ) {
      this.sessionWorkflowPlanRevision = undefined;
      return;
    }

    const todoIds = Array.from(
      new Set(
        revision.todoIds.filter(
          (todoId): todoId is string =>
            typeof todoId === 'string' && todoId.trim() !== '',
        ),
      ),
    );
    this.sessionWorkflowPlanRevision =
      todoIds.length > 0
        ? {
            planId: revision.planId,
            sourceCallId: revision.sourceCallId,
            todoIds,
            ...(revision.approved ? { approved: true } : {}),
          }
        : undefined;
  }

  clearSessionWorkflowPlanRevision(): void {
    this.sessionWorkflowPlanRevision = undefined;
  }

  /**
   * Stamp the bound revision as approved. Runs on the PLAN → non-PLAN
   * transition of an approved exit_plan_mode on the root Session Config.
   */
  approveSessionWorkflowPlanRevision(): void {
    const revision = this.getSessionWorkflowPlanRevision();
    if (!revision || revision.approved) return;
    this.setSessionWorkflowPlanRevision({ ...revision, approved: true });
  }

  isSessionWorkflowTodoContextActive(): boolean {
    return (
      this.isSessionWorkflowEnabled() &&
      (this.approvalMode === ApprovalMode.PLAN ||
        this.sessionWorkflowPlanRevision !== undefined)
    );
  }

  /**
   * Whether the model may propose a session Goal through `propose_goal`.
   * Read from user/system settings only (see WORKSPACE_RESTRICTED_SETTINGS
   * in the CLI): a workspace must not be able to switch on a tool that asks
   * the user to start an autonomous loop.
   */
  getModelProposedGoals(): ModelProposedGoalsMode {
    return this.modelProposedGoals;
  }

  /**
   * Declares that the owning client renders MCP Apps (Web Shell through the
   * daemon). Call before initialize(); it decides whether the bundled
   * Generated UI provider can activate for this session.
   */
  setMcpAppHostSupported(supported: boolean): void {
    this.mcpAppHostSupported = supported;
  }

  setGoalProposalHostSupported(supported: boolean): void {
    this.goalProposalHostSupported = supported;
  }

  getGoalProposalHostSupported(): boolean {
    return this.goalProposalHostSupported;
  }

  setGoalProposalTurnKey(turnKey: string | undefined): boolean {
    if (this.goalProposalTurnKey === turnKey) return false;
    this.goalProposalTurnKey = turnKey;
    return true;
  }

  isGoalProposalAvailable(): boolean {
    return (
      resolveInteractionMode(this) === 'interactive' ||
      (this.goalProposalHostSupported && this.goalProposalTurnKey !== undefined)
    );
  }

  hasPendingGoalProposal(): boolean {
    return this.pendingGoalProposal !== undefined;
  }

  /** Parks a `propose_goal` approval until the proposing turn ends. */
  setPendingGoalProposal(proposal: PendingGoalProposal): boolean {
    if (this.pendingGoalProposal) return false;
    this.goalProposalApprovalController = new AbortController();
    if (this.approvalMode === ApprovalMode.PLAN) {
      this.goalProposalApprovalController.abort();
    }
    this.pendingGoalProposal = {
      ...proposal,
      approvalSignal: this.goalProposalApprovalController.signal,
    };
    return true;
  }

  /** Hands the parked approval to its owning turn, or clears it explicitly. */
  takePendingGoalProposal(
    expectedTurnKey?: string,
  ): PendingGoalProposal | undefined {
    const proposal = this.pendingGoalProposal;
    if (
      expectedTurnKey !== undefined &&
      proposal?.turnKey !== expectedTurnKey
    ) {
      return undefined;
    }
    this.pendingGoalProposal = undefined;
    return proposal;
  }

  /**
   * P5 T7: read the `skipWorkflowUsageWarning` setting. When `true`, the
   * `Workflow` tool suppresses the one-time banner that announces the
   * `QWEN_CODE_MAX_TOKENS_PER_WORKFLOW` env knob. The registry-side
   * `shouldShowUsageWarning()` latch is still session-scoped, so even
   * when this returns `false` the banner fires at most once per
   * process.
   */
  getSkipWorkflowUsageWarning(): boolean {
    return this.skipWorkflowUsageWarning;
  }

  /**
   * The dynamic-workflow size guideline in effect: stated in the Workflow tool
   * description, and the agent threshold of the large-run warning.
   */
  getWorkflowSizeGuideline(): WorkflowSizeGuidelineSetting {
    return resolveWorkflowSizeGuidelineSetting(this.workflowSizeGuideline);
  }

  /**
   * Whether the model may run only named workflows: its Workflow calls with an
   * inline `script` or a `scriptPath` are refused, and a script cannot nest
   * `workflow({scriptPath})`. Runs the host starts itself (ACP `run-saved`,
   * `run-script`, retry, rerun) are not the model's and are not restricted.
   * Fixed for the life of the session.
   */
  isWorkflowNameOnly(): boolean {
    return this.workflowNameOnly;
  }

  /**
   * Apply a guideline the user changed mid-session. Runs started afterwards use
   * it; the tool description keeps its startup value, so the caller also tells
   * the model.
   */
  setWorkflowSizeGuideline(size: WorkflowSizeGuideline | undefined): void {
    this.workflowSizeGuideline = isWorkflowSizeGuideline(size)
      ? size
      : undefined;
  }

  /**
   * Whether the turn loop should fire a fast-model call after each tool batch
   * to emit a `tool_use_summary` message. Mirrors Claude Code's
   * `CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES` gate, but defaults to on so the
   * compact-mode UI benefits without configuration.
   *
   * Env overrides (either direction): `QWEN_CODE_EMIT_TOOL_USE_SUMMARIES=0`
   * to force off, `=1` to force on.
   */
  getEmitToolUseSummaries(): boolean {
    const env = process.env['QWEN_CODE_EMIT_TOOL_USE_SUMMARIES'];
    if (env === '0' || env === 'false') return false;
    if (env === '1' || env === 'true') return true;
    return this.emitToolUseSummaries;
  }

  getEnableRecursiveFileSearch(): boolean {
    return this.fileFiltering.enableRecursiveFileSearch;
  }

  getFileFilteringEnableFuzzySearch(): boolean {
    return this.fileFiltering.enableFuzzySearch;
  }

  getFileFilteringRespectGitIgnore(): boolean {
    return this.fileFiltering.respectGitIgnore;
  }
  getFileFilteringRespectQwenIgnore(): boolean {
    return this.fileFiltering.respectQwenIgnore;
  }

  getFileFilteringOptions(): FileFilteringOptions {
    return {
      respectGitIgnore: this.fileFiltering.respectGitIgnore,
      respectQwenIgnore: this.fileFiltering.respectQwenIgnore,
      customIgnoreFiles: [...this.fileFiltering.customIgnoreFiles],
    };
  }

  /**
   * Gets custom file exclusion patterns from configuration.
   * TODO: This is a placeholder implementation. In the future, this could
   * read from settings files, CLI arguments, or environment variables.
   */
  getCustomExcludes(): string[] {
    // Placeholder implementation - returns empty array for now
    // Future implementation could read from:
    // - User settings file
    // - Project-specific configuration
    // - Environment variables
    // - CLI arguments
    return [];
  }

  getFileCheckpointingEnabled(): boolean {
    return !this.shellExecutionSandbox && this.fileCheckpointingEnabled;
  }

  enableFileCheckpointing(): void {
    if (this.shellExecutionSandbox)
      throw new Error(
        'File checkpointing is unavailable with tools.executionSandbox.',
      );
    this.fileCheckpointingEnabled = true;
    this.fileHistoryService = undefined;
  }

  getFileHistoryService(): FileHistoryService {
    if (!this.fileHistoryService) {
      const service = new FileHistoryService(
        this.sessionId,
        this.getFileCheckpointingEnabled(),
        this.cwd,
        (snapshot) => {
          if (this.fileHistoryService !== service) return;
          this.getChatRecordingService()?.recordFileHistorySnapshot(snapshot);
        },
      );
      this.fileHistoryService = service;
      const snapshots = this.sessionData?.fileHistorySnapshots;
      if (snapshots?.length && service.isEnabled()) {
        service.restoreFromSnapshots(snapshots);
        void service.validateRestoredSnapshots().catch((e) => {
          this.debugLogger.error(
            `FileHistory: validateRestoredSnapshots failed: ${e}`,
          );
        });
      }
    }
    return this.fileHistoryService;
  }

  getProxy(): string | undefined {
    return normalizeProxyUrl(this.proxy);
  }

  getWorkingDir(): string {
    return this.cwd;
  }

  getBugCommand(): BugCommandSettings | undefined {
    return this.bugCommand;
  }

  getFileService(): FileDiscoveryService {
    if (!this.fileDiscoveryService) {
      this.fileDiscoveryService = new FileDiscoveryService(
        this.targetDir,
        this.fileFiltering.customIgnoreFiles,
      );
    }
    return this.fileDiscoveryService;
  }

  getUsageStatisticsEnabled(): boolean {
    return this.usageStatisticsEnabled;
  }

  /**
   * Active extensions' `rules/` directories, for conditional context rules.
   *
   * The counterpart to {@link getExtensionContextFilePaths}: a context file is
   * resident on every request, while a rule is injected only when a tool call
   * touches a path its `paths:` matches (#12030). Directories that do not
   * exist are not filtered here — `loadRules` treats an unreadable directory as
   * empty, so a stat per extension per session would buy nothing.
   */
  getExtensionRuleSources(): ExtensionRuleSource[] {
    return this.getActiveExtensions()
      .filter((extension) => Boolean(extension.path))
      .map((extension) => ({
        name: extension.name,
        dir: path.join(extension.path, 'rules'),
      }));
  }

  getExtensionContextFilePaths(): string[] {
    const extensionContextFilePaths = this.getActiveExtensions().flatMap(
      (e) => e.contextFiles,
    );
    return [
      ...extensionContextFilePaths,
      ...(this.outputLanguageFilePath ? [this.outputLanguageFilePath] : []),
    ];
  }

  getExperimentalZedIntegration(): boolean {
    return this.experimentalZedIntegration;
  }

  getRestoreAskUserQuestion(): boolean {
    return this.restoreAskUserQuestion;
  }

  getPreserveRestorableAskUserQuestion(): boolean {
    return this.preserveRestorableAskUserQuestion;
  }

  /** Load/resume declined the re-hang: repair LLM history like flag-off. */
  suppressRestorableAskUserQuestionPreservation(): void {
    this.preserveRestorableAskUserQuestion = false;
  }

  isSessionWriterLeaseEnabled(): boolean {
    return this.sessionWriterLeaseEnabled;
  }

  getListExtensions(): boolean {
    return this.listExtensions;
  }

  getExtensionManager(): ExtensionManager {
    return this.extensionManager;
  }

  /**
   * Get the hook system instance if hooks are enabled.
   * Returns undefined if hooks are not enabled.
   */
  getHookSystem(): HookSystem | undefined {
    if (this.shellExecutionSandbox) return undefined;
    return this.hookSystem;
  }

  /**
   * Fast-path check: returns true only when hooks are enabled AND there are
   * registered hooks for the given event name. Callers can use this to skip
   * expensive MessageBus round-trips when no hooks are configured.
   */
  hasHooksForEvent(eventName: string, sessionId?: string): boolean {
    return (
      this.hookSystem?.hasHooksForEvent(
        eventName,
        sessionId ?? this.getSessionId(),
      ) ?? false
    );
  }

  /**
   * Check if all hooks are disabled.
   */
  getDisableAllHooks(): boolean {
    if (this.shellExecutionSandbox) return true;
    if (this.hookSystem?.isManaged()) return false;
    return this.disableAllHooks || this.getBareMode() || this.isSafeMode();
  }

  getStopHookBlockingCap(): number {
    return this.stopHookBlockingCap;
  }

  getManagedAutoMemoryEnabled(): boolean {
    if (this.shellExecutionSandbox) return false;
    return (
      this.enableManagedAutoMemory && !this.getBareMode() && !this.isSafeMode()
    );
  }

  /**
   * Whether the git-shared team memory tier is active. Opt-in: off unless the
   * `memory.enableTeamMemory` setting is on. `QWEN_CODE_MEMORY_TEAM` overrides
   * for tests / power users ('0' forces off, '1' forces on).
   */
  getTeamMemoryEnabled(): boolean {
    if (this.shellExecutionSandbox) return false;
    if (this.getBareMode() || this.provisionalWorkspace) {
      return false;
    }
    const override = process.env['QWEN_CODE_MEMORY_TEAM'];
    if (override === '0') {
      return false;
    }
    if (override === '1') {
      return true;
    }
    return this.enableTeamMemory;
  }

  /**
   * Whether the daemon/session should auto-sync team memory with the git
   * remote (pull + commit + push). Resolves the `memory.enableTeamMemorySync`
   * setting, with env `QWEN_CODE_MEMORY_TEAM_SYNC` ('0'/'1') as an override.
   * Off by default since it mutates the repo and pushes. Inert in bare mode.
   */
  getTeamMemorySyncEnabled(): boolean {
    if (this.shellExecutionSandbox) return false;
    if (this.getBareMode() || this.provisionalWorkspace) {
      return false;
    }
    const override = process.env['QWEN_CODE_MEMORY_TEAM_SYNC'];
    if (override === '0') {
      return false;
    }
    if (override === '1') {
      return true;
    }
    return this.enableTeamMemorySync;
  }

  /**
   * Whether the structured on-demand memory recall protocol may activate.
   * Opt-in: off unless the `memory.enableStructuredRecall` setting is on.
   * `QWEN_CODE_MEMORY_STRUCTURED_RECALL` overrides for tests / power users
   * ('0' forces off, '1' forces on).
   *
   * While this is off the corpus stays on the legacy protocol *and* the
   * metadata migration that would make it structured-ready is never
   * scheduled, so a disabled feature costs no forked-agent calls. Callers
   * that gate on it must not treat "off" as "migration still owed" — see the
   * `migration_pending` dream gates, which would otherwise suppress
   * consolidation for the life of the process.
   */
  getStructuredMemoryRecallEnabled(): boolean {
    if (this.shellExecutionSandbox) return false;
    if (this.getBareMode() || this.isSafeMode()) return false;
    const override = process.env['QWEN_CODE_MEMORY_STRUCTURED_RECALL'];
    if (override === '0') {
      return false;
    }
    if (override === '1') {
      return true;
    }
    return this.enableStructuredMemoryRecall;
  }

  isManagedMemoryAvailable(): boolean {
    if (this.shellExecutionSandbox) return false;
    return this.enableManagedAutoMemory && !this.getBareMode();
  }

  getManagedAutoDreamEnabled(): boolean {
    if (this.shellExecutionSandbox) return false;
    return (
      this.enableManagedAutoDream && !this.getBareMode() && !this.isSafeMode()
    );
  }

  getAutoSkillEnabled(): boolean {
    if (this.shellExecutionSandbox) return false;
    return (
      this.enableAutoSkill &&
      !this.getBareMode() &&
      !this.isSafeMode() &&
      !this.provisionalWorkspace
    );
  }

  /**
   * Toggle auto-skill for the running session. The startup value is copied from
   * settings, so persisting a settings change alone would not take effect until
   * the next launch; the skill-review scheduler reads `getAutoSkillEnabled()`
   * live, so flipping this stops (or resumes) reviews immediately.
   *
   * @remarks `getAutoSkillEnabled()` additionally gates on bare/safe mode, so
   * it can still return false after `setAutoSkillEnabled(true)`.
   */
  setAutoSkillEnabled(enabled: boolean): void {
    this.enableAutoSkill = enabled;
  }

  getAutoSkillConfirmEnabled(): boolean {
    return this.autoSkillConfirm && !this.getBareMode();
  }

  /**
   * Max runtime in minutes for background memory agents (extraction, dream,
   * remember, skill review). Resolves the `memory.agentTimeoutMinutes`
   * setting. Unset → each agent's built-in default; 0 → no time limit.
   */
  getMemoryAgentTimeoutMinutes(): number | undefined {
    return this.memoryAgentTimeoutMinutes;
  }

  /**
   * Max turns for background memory agents. Resolves the
   * `memory.agentMaxTurns` setting. Unset means each agent's built-in default;
   * 0 disables the turn limit.
   */
  getMemoryAgentMaxTurns(): number | undefined {
    return this.memoryAgentMaxTurns;
  }

  getPreventSystemSleepEnabled(): boolean {
    return this.preventSystemSleep && !this.isSafeMode();
  }

  /**
   * Return the MemoryManager instance created for this Config.
   * Use this to share background-task state (registry, drainer) with memory
   * module runtimes (extract, dream) instead of relying on module-level
   * globals.
   */
  getMemoryManager(): MemoryManager {
    return this.memoryManager;
  }

  /**
   * Get the message bus instance.
   * Returns undefined if not set.
   */
  getMessageBus(): MessageBus | undefined {
    return this.messageBus;
  }

  /**
   * Set the message bus instance.
   * This is called by the CLI layer to inject the MessageBus. The caller must
   * install the bus's HOOK_EXECUTION_REQUEST subscription BEFORE calling this,
   * because observers registered with {@link onMessageBusChange} are notified
   * here and may use the bus right away.
   */
  setMessageBus(messageBus: MessageBus): void {
    if (this.messageBus === messageBus) {
      return;
    }
    this.messageBus = messageBus;
    this.announceMessageBus(messageBus);
  }

  /**
   * Observes the hook MessageBus. The listener is called immediately when a
   * bus already exists, and again whenever a different bus replaces it.
   *
   * A bus is only ever announced AFTER its HOOK_EXECUTION_REQUEST subscription
   * is installed, so "I have a bus" always implies "this bus can run hooks".
   * Returns a disposer; a throwing listener is logged and ignored, because a
   * progress observer must never break hook initialization.
   */
  onMessageBusChange(listener: (bus: MessageBus) => void): () => void {
    this.messageBusListeners.add(listener);
    if (this.messageBus) {
      this.notifyMessageBusListener(listener, this.messageBus);
    }
    return () => {
      this.messageBusListeners.delete(listener);
    };
  }

  private notifyMessageBusListener(
    listener: (bus: MessageBus) => void,
    bus: MessageBus,
  ): void {
    try {
      // An async function is assignable to this listener type, and it runs
      // from inside initialize(), so a rejection must be handled here too.
      const result: unknown = listener(bus);
      if (result instanceof Promise) {
        result.catch((error: unknown) => {
          this.debugLogger.debug(`MessageBus observer failed: ${error}`);
        });
      }
    } catch (error) {
      this.debugLogger.debug(`MessageBus observer failed: ${error}`);
    }
  }

  private announceMessageBus(bus: MessageBus): void {
    // Copy first: a listener may dispose itself (or another) while notified.
    for (const listener of [...this.messageBusListeners]) {
      this.notifyMessageBusListener(listener, bus);
    }
  }

  /**
   * Get project-level hooks configuration.
   * Returns hooks from workspace settings, only in explicitly trusted folders.
   * Used by HookRegistry to load project-specific hooks with proper source attribution.
   */
  getProjectHooks(): { [K in HookEventName]?: HookDefinition[] } | undefined {
    return this.projectHooksPendingApproval === true
      ? undefined
      : this.readProjectHooks();
  }

  /**
   * The project hooks block `getProjectHooks()` withholds while approval is
   * pending or rejected. Reads the raw block, not the execution accessor, so
   * the listing can name the approval reason even when the trust gate would
   * also withhold it.
   */
  getWithheldProjectHooks():
    | { [K in HookEventName]?: HookDefinition[] }
    | undefined {
    return this.projectHooksPendingApproval === true
      ? this.readProjectHooksBlock()
      : undefined;
  }

  /**
   * The project hooks block the interactive trust gate withholds, for the
   * `/hooks` listing only — it shows what is configured but switched off.
   * Never feed this to the registry; `getProjectHooks()` is the execution
   * accessor. `undefined` when the trust gate is not what withholds them.
   */
  getTrustWithheldProjectHooks():
    | { [K in HookEventName]?: HookDefinition[] }
    | undefined {
    if (this.getBareMode() || this.isSafeMode()) {
      return undefined;
    }
    if (this.isExplicitlyTrustedFolder()) {
      return undefined;
    }
    // A cleared approval gate serves the block (approved, or nothing to
    // approve); the listing must not add a second, trust-disabled copy.
    // Exception: when the settings layer withheld the whole workspace
    // scope, the execution block is empty and the display-only copy is the
    // only record of what is configured — it must surface even though the
    // gate reads "cleared" for the empty block.
    if (
      this.isProjectHooksApprovalCleared() &&
      this.readProjectHooksBlock() !== undefined
    ) {
      return undefined;
    }
    // The settings layer drops the workspace scope entirely when the feature
    // is on and the folder untrusted; the display-only copy keeps the listing
    // able to show what is configured but withheld.
    return (
      this.readProjectHooksBlock() ??
      (this.projectHooksDisplayOnly as
        | { [K in HookEventName]?: HookDefinition[] }
        | undefined)
    );
  }

  /**
   * Whether the approval gate lets the project hooks block through: the gate
   * is active and not withholding. `pending === false` covers BOTH a genuine
   * approval and "no approvable object" (the CLI passes false when the
   * workspace contributes no hooks, e.g. an untrusted folder with the trust
   * feature on). In the latter case the block is empty, so execution is
   * unaffected — but diagnostic surfaces must not read this as "approved";
   * ask `getProjectHooks()` whether the hooks actually load.
   */
  private isProjectHooksApprovalCleared(): boolean {
    // A genuine stored approval is execution authority on its own — it
    // survives the YOLO exemption (where the pending flag is undefined).
    // The legacy cleared-gate reading stays for callers that only clear the
    // pending flag, but the explicit approved flag never doubles as
    // "nothing to approve".
    return (
      this.projectHooksApproved ||
      (this.isProjectHooksApprovalGated() &&
        this.projectHooksPendingApproval === false)
    );
  }

  private readProjectHooks():
    | { [K in HookEventName]?: HookDefinition[] }
    | undefined {
    if (this.getBareMode() || this.isSafeMode()) {
      return undefined;
    }
    // Repo-supplied hooks run with either authority: a cleared approval gate
    // (an approved block, or no approvable object — then the block is empty),
    // or explicit folder trust. Approval is the finer grant — it authorizes
    // these hooks, not the folder's other executable settings — so the trust
    // gate must not swallow it. Without an approval, explicit trust is
    // required in EVERY mode: a disabled folder-trust feature never
    // authorizes repo hooks, headless included. Embedders enable the feature
    // and record their managed directories in the trust store, or approve.
    if (
      !this.isProjectHooksApprovalCleared() &&
      !this.isExplicitlyTrustedFolder()
    ) {
      return undefined;
    }
    return this.readProjectHooksBlock();
  }

  private readProjectHooksBlock():
    | { [K in HookEventName]?: HookDefinition[] }
    | undefined {
    // The legacy merged `hooks` stands in only when no scope was supplied.
    const hooks =
      this.projectHooks ?? (this.hasScopedHooks() ? undefined : this.hooks);
    return hooks as { [K in HookEventName]?: HookDefinition[] } | undefined;
  }

  /**
   * Get user-level hooks configuration.
   * Returns hooks from user settings, always available regardless of folder trust.
   * Used by HookRegistry to load user-specific hooks with proper source attribution.
   */
  getUserHooks(): { [K in HookEventName]?: HookDefinition[] } | undefined {
    if (this.getBareMode() || this.isSafeMode()) {
      return undefined;
    }
    // The legacy merged `hooks` stands in only when no scope was supplied.
    // It may carry workspace hooks, so it shares the project approval gate.
    const hooks =
      this.userHooks ??
      (this.hasScopedHooks() || this.projectHooksPendingApproval === true
        ? undefined
        : this.hooks);
    return hooks as { [K in HookEventName]?: HookDefinition[] } | undefined;
  }

  /**
   * Get system-level hooks configuration.
   * Returns hooks from the System and SystemDefaults settings files, always
   * available regardless of folder trust. There is deliberately no fallback to
   * the legacy merged `hooks`: it carries no scope, and reading it here would
   * promote user or project hooks to administrator hooks.
   */
  getSystemHooks(): { [K in HookEventName]?: HookDefinition[] } | undefined {
    if (this.getBareMode() || this.isSafeMode()) {
      return undefined;
    }
    return this.systemHooks as
      | { [K in HookEventName]?: HookDefinition[] }
      | undefined;
  }

  /**
   * True when the caller supplied per-scope hooks, so the legacy merged
   * `hooks` must not be read as a second copy of them: the registry's
   * duplicate key includes the source, so each copy would register again.
   */
  private hasScopedHooks(): boolean {
    return (
      this.systemHooks !== undefined ||
      this.userHooks !== undefined ||
      this.projectHooks !== undefined
    );
  }

  /**
   * Replaces the settings-derived hook maps captured at construction. The CLI
   * calls this after re-reading the settings files so that
   * `HookSystem.reload()` sees edits made since startup. All four fields are
   * replaced together, as at construction, so a stale legacy `hooks` snapshot
   * can never resurface through the fallback in the getters. The bare, safe
   * mode and folder trust gates in the getters still apply.
   */
  setHooksFromSettings(hooks: {
    systemHooks?: Record<string, unknown>;
    userHooks?: Record<string, unknown>;
    projectHooks?: Record<string, unknown>;
    hooks?: Record<string, unknown>;
  }): void {
    // Under command-line YOLO the gate is exempt and the `/hooks` reload
    // does not re-derive the decision, so a replaced block must not keep
    // the old block's approval authority. Fail-closed by design: an
    // approval-only block stops until the session leaves YOLO (the
    // mode-change listener re-applies the store) or restarts.
    if (
      this.projectHooksYoloExempt &&
      this.getApprovalMode() === ApprovalMode.YOLO &&
      hooks.projectHooks !== this.projectHooks
    ) {
      this.projectHooksApproved = false;
    }
    this.systemHooks = hooks.systemHooks;
    this.userHooks = hooks.userHooks;
    this.projectHooks = hooks.projectHooks;
    this.hooks = hooks.hooks;
  }

  getExtensions(): Extension[] {
    if (this.shellExecutionSandbox) return [];
    const extensions = this.extensionManager.getLoadedExtensions();
    if (this.overrideExtensions) {
      const overrideExtensionNames = new Set(
        this.overrideExtensions.map((name) => name.toLowerCase()),
      );
      return extensions.filter((e) =>
        overrideExtensionNames.has(e.name.toLowerCase()),
      );
    } else {
      return extensions;
    }
  }

  getActiveExtensions(): Extension[] {
    return this.getExtensions().filter((e) => e.isActive);
  }

  getBlockedMcpServers(): Array<{ name: string; extensionName: string }> {
    const mcpServers = { ...(this.mcpServers || {}) };
    const extensions = this.getActiveExtensions();
    for (const extension of extensions) {
      Object.entries(extension.config.mcpServers || {}).forEach(
        ([key, server]) => {
          if (mcpServers[key]) return;
          mcpServers[key] = {
            ...server,
            extensionName: extension.config.name,
          };
        },
      );
    }
    const blockedMcpServers: Array<{ name: string; extensionName: string }> =
      [];

    if (this.allowedMcpServers) {
      Object.entries(mcpServers).forEach(([key, server]) => {
        const isAllowed = matchesAnyServerPattern(key, this.allowedMcpServers);
        if (!isAllowed) {
          blockedMcpServers.push({
            name: key,
            extensionName: server.extensionName || '',
          });
        }
      });
    }
    return blockedMcpServers;
  }

  getNoBrowser(): boolean {
    return this.noBrowser;
  }

  isBrowserLaunchSuppressed(): boolean {
    return this.getNoBrowser() || !shouldAttemptBrowserLaunch();
  }

  getIdeMode(): boolean {
    return !this.shellExecutionSandbox && this.ideMode;
  }

  getFolderTrustFeature(): boolean {
    return this.folderTrustFeature;
  }

  /**
   * Returns 'true' if the workspace is considered "trusted".
   * 'false' for untrusted.
   */
  getFolderTrust(): boolean {
    return this.folderTrust;
  }

  /**
   * Returns the whitelist of allowed HTTP hook URL patterns.
   * If empty, all URLs are allowed (subject to SSRF protection).
   */
  getAllowedHttpHookUrls(): string[] {
    return this.getBareMode() || this.isSafeMode()
      ? []
      : this.allowedHttpHookUrls;
  }

  /**
   * Returns whether HTTP hooks may target private/link-local IP ranges.
   * Only settable from trusted settings scopes (User/System/SystemDefaults).
   */
  getAllowPrivateNetworkHooks(): boolean {
    return this.getBareMode() || this.isSafeMode()
      ? false
      : this.allowPrivateNetworkHooks;
  }

  private getIdeWorkspaceTrust(): boolean | undefined {
    const dir = this.getTargetDir();
    const scope = ideContextStore.getWorkspaceTrustScope(dir);
    const isTrusted = this.experimentalZedIntegration
      ? scope?.isTrusted
      : ideContextStore.get()?.workspaceState?.isTrusted;
    if (isTrusted === undefined || scope?.root === undefined) return isTrusted;
    return this.trustFileDecisionBelowIdeRoot?.(dir, scope.root) ?? isTrusted;
  }

  isTrustedFolder(): boolean {
    return (
      this.getIdeWorkspaceTrust() ?? this.trustedFolder ?? !this.folderTrust
    );
  }

  isExplicitlyTrustedFolder(): boolean {
    const ideTrust = this.getIdeWorkspaceTrust();
    return (
      (this.folderTrust || ideTrust !== undefined) && this.isTrustedFolder()
    );
  }

  setIdeMode(value: boolean): void {
    if (this.shellExecutionSandbox && value)
      throw new Error(
        'Tool execution sandbox does not support IDE integration.',
      );
    this.ideMode = value;
  }

  getAuthType(): AuthType | undefined {
    return this.getContentGeneratorConfig()?.authType;
  }

  getCliVersion(): string | undefined {
    return this.cliVersion;
  }

  getChannel(): string | undefined {
    return this.channel;
  }

  /**
   * Get the file descriptor for dual output JSON event stream.
   * When set, the TUI mode will also emit structured JSON events to this fd.
   */
  getJsonFd(): number | undefined {
    return this.jsonFd;
  }

  /**
   * Get the file path for dual output JSON event stream.
   * When set, the TUI mode will also emit structured JSON events to this file.
   */
  getJsonFile(): string | undefined {
    return this.jsonFile;
  }

  /**
   * Get the JSON Schema the model's final output must conform to.
   * When set, the non-interactive CLI registers a synthetic
   * `structured_output` tool and ends the session on a valid call.
   */
  getJsonSchema(): Record<string, unknown> | undefined {
    return this.jsonSchema;
  }

  /**
   * Get the file path for remote input commands (bidirectional sync).
   * When set, the TUI mode will watch this file for JSONL commands written
   * by an external process and submit them as user messages.
   */
  getInputFile(): string | undefined {
    return this.inputFile;
  }

  /**
   * Get the default file encoding for new files.
   * @returns FileEncodingType
   */
  getDefaultFileEncoding(): FileEncodingType | undefined {
    return this.defaultFileEncoding;
  }

  /**
   * Get the current FileSystemService
   */
  getFileSystemService(): FileSystemService {
    return this.fileSystemService;
  }

  /**
   * Set a custom FileSystemService
   */
  setFileSystemService(fileSystemService: FileSystemService): void {
    if (this.shellExecutionSandbox) {
      throw new Error(
        'Internal sandbox does not support delegated filesystem services.',
      );
    }
    this.fileSystemService = fileSystemService;
  }

  getChatCompression(): ChatCompressionSettings | undefined {
    return this.chatCompression;
  }

  getAutoCompactThreshold(): number | undefined {
    const threshold = this.autoCompactThreshold;
    if (typeof threshold === 'number' && threshold > 0 && threshold <= 1) {
      return threshold;
    }
    return undefined;
  }

  isInteractive(): boolean {
    return this.interactive;
  }

  async getTerminalImageRenderSupport(): Promise<TerminalImageRenderSupport> {
    return this.terminalImageRenderSupportProvider
      ? this.terminalImageRenderSupportProvider()
      : {
          available: false,
          reason: 'No terminal image renderer is configured.',
        };
  }

  getUseRipgrep(): boolean {
    return this.useRipgrep;
  }

  getUseBuiltinRipgrep(): boolean {
    return this.useBuiltinRipgrep;
  }

  getShouldUseNodePtyShell(): boolean {
    return this.shouldUseNodePtyShell;
  }

  getSkipNextSpeakerCheck(): boolean {
    return this.skipNextSpeakerCheck;
  }

  getShellExecutionConfig(): ShellExecutionConfig {
    return this.shellExecutionConfig;
  }

  setShellExecutionConfig(config: ShellExecutionConfig): void {
    this.shellExecutionConfig = {
      terminalWidth:
        config.terminalWidth ?? this.shellExecutionConfig.terminalWidth,
      terminalHeight:
        config.terminalHeight ?? this.shellExecutionConfig.terminalHeight,
      showColor: config.showColor ?? this.shellExecutionConfig.showColor,
      // pager: undefined is a valid explicit clear; ?? would preserve the old value.
      pager: Object.prototype.hasOwnProperty.call(config, 'pager')
        ? config.pager
        : this.shellExecutionConfig.pager,
      maxBufferedOutputBytes:
        config.maxBufferedOutputBytes ??
        this.shellExecutionConfig.maxBufferedOutputBytes,
    };
  }
  getScreenReader(): boolean {
    return this.accessibility.screenReader ?? false;
  }

  /**
   * Effective per-turn tool-call cap. No cap (unset or a value <= 0) is
   * returned as Infinity so callers can compare unconditionally (mirrors
   * getTruncateToolOutputThreshold).
   */
  getMaxToolCallsPerTurn(): number {
    if (this.maxToolCallsPerTurn <= 0) {
      return Number.POSITIVE_INFINITY;
    }
    return this.maxToolCallsPerTurn;
  }

  getSkipStartupContext(): boolean {
    return this.skipStartupContext;
  }

  getBareMode(): boolean {
    return this.bareMode;
  }

  /**
   * Safe mode disables all user customizations (context files, hooks,
   * extensions, skills, MCP servers, rules) for troubleshooting.
   */
  isSafeMode(): boolean {
    return this.safeMode;
  }

  getTruncateToolOutputThreshold(): number {
    if (this.truncateToolOutputThreshold <= 0) {
      return Number.POSITIVE_INFINITY;
    }

    return this.truncateToolOutputThreshold;
  }

  isTruncateToolOutputThresholdExplicit(): boolean {
    return this.truncateToolOutputThresholdExplicit;
  }

  getTruncateToolOutputLines(): number {
    if (this.truncateToolOutputLines <= 0) {
      return Number.POSITIVE_INFINITY;
    }

    return this.truncateToolOutputLines;
  }

  /**
   * Configured default timeout (ms) for foreground shell commands, or
   * `undefined` when unset. The shell tool applies the precedence
   * per-call timeout > this setting > its built-in default, so returning
   * `undefined` here preserves the built-in fallback.
   */
  getShellDefaultTimeoutMs(): number | undefined {
    return this.shellDefaultTimeoutMs;
  }

  /**
   * Configured interval (ms) between silent-command heartbeats, or
   * `undefined` when unset (the shell tool falls back to its built-in
   * default). 0 disables heartbeats.
   */
  getShellHeartbeatIntervalMs(): number | undefined {
    return this.shellHeartbeatIntervalMs;
  }

  getToolOutputBatchBudget(): number {
    if (this.toolOutputBatchBudget <= 0) {
      return Number.POSITIVE_INFINITY;
    }

    return this.toolOutputBatchBudget;
  }

  trackToolResultBytes(n: number): void {
    this.toolResultBudget.bytesWritten += n;
  }

  getToolResultBytesWritten(): number {
    return this.toolResultBudget.bytesWritten;
  }

  getOutputFormat(): OutputFormat {
    return this.outputFormat;
  }

  /**
   * Returns the chat recording service.
   */
  getChatRecordingService(): ChatRecordingService | undefined {
    if (!this.chatRecordingEnabled) {
      return undefined;
    }
    if (!this.chatRecordingService) {
      this.chatRecordingService = this.createChatRecordingService();
    }
    return this.chatRecordingService;
  }

  getGoalRuntime(): GoalRuntime {
    if (
      !Object.hasOwn(this, 'goalRuntime') ||
      !this.chatRecordingEnabled ||
      !this.chatRecordingService ||
      !this.goalRuntime
    ) {
      throw new GoalPersistenceUnavailableError();
    }
    return this.goalRuntime;
  }

  async getGoalRuntimeReady(): Promise<GoalRuntime> {
    const runtime = this.getGoalRuntime();
    if (!Object.hasOwn(this, 'goalRuntimeReady') || !this.goalRuntimeReady) {
      throw new GoalPersistenceUnavailableError();
    }
    return this.goalRuntimeReady.then(() => runtime);
  }

  async getGoalRuntimePrepared(): Promise<GoalRuntime> {
    const runtime = this.getGoalRuntime();
    if (!this.sessionRestoreRuntime) return this.getGoalRuntimeReady();
    return runtime.getPreparedRestore().then(() => runtime);
  }

  async rebaseGoalRuntimeFromActiveTranscript(): Promise<void> {
    const runtime = this.getGoalRuntime();
    const recordingService = this.chatRecordingService;
    if (!recordingService) {
      throw new GoalPersistenceUnavailableError();
    }
    const records = await recordingService.readActiveTranscriptChain();
    this.goalTurnHostUnbind?.();
    this.goalTurnHostUnbind = undefined;
    runtime.dispose();
    this.initializeGoalRuntime(records);
    await this.goalRuntimeReady;
  }

  bindGoalTurnHost(host: GoalTurnHost): () => void {
    if (!Object.hasOwn(this, 'goalRuntime')) {
      throw new GoalPersistenceUnavailableError();
    }
    const generation = this.goalTurnHostGeneration + 1;
    this.goalTurnHostGeneration = generation;
    this.goalTurnHostUnbind?.();
    this.goalTurnHost = host;
    this.goalTurnHostUnbind = this.goalRuntime?.bindHost(host);

    return () => {
      if (
        this.goalTurnHostGeneration !== generation ||
        this.goalTurnHost !== host
      ) {
        return;
      }
      this.goalTurnHostUnbind?.();
      this.goalTurnHostUnbind = undefined;
      this.goalTurnHost = undefined;
    };
  }

  onChatRecordingFailure(listener: ChatRecordingFailureListener): () => void {
    this.chatRecordingFailureListeners.add(listener);
    return () => {
      this.chatRecordingFailureListeners.delete(listener);
    };
  }

  onRequestLifecycle(
    listener: (event: RequestLifecycleEvent) => void,
  ): () => void {
    this.requestLifecycleListeners.add(listener);
    return () => this.requestLifecycleListeners.delete(listener);
  }

  notifyRequestLifecycle(event: RequestLifecycleEvent): void {
    for (const listener of this.requestLifecycleListeners) {
      try {
        listener(event);
      } catch (error) {
        this.debugLogger.warn('Request lifecycle listener failed:', error);
      }
    }
  }

  private createChatRecordingService(): ChatRecordingService {
    return new ChatRecordingService(
      this,
      (event) => {
        this.notifyChatRecordingFailure(event);
      },
      this.sessionWriterLeaseEnabled,
      this.sessionRestoreRuntime?.recording,
    );
  }

  private initializeGoalRuntime(
    records?: readonly GoalRecoveryRecord[],
    restoreRuntime?: SessionRuntimeResumeState,
  ): void {
    this.rejectGoalRestoreActivation?.(
      new GoalPersistenceUnavailableError('Goal runtime replaced'),
    );
    this.goalRestoreActivation = undefined;
    this.rejectGoalRestoreActivation = undefined;
    this.goalTurnHostUnbind?.();
    this.goalTurnHostUnbind = undefined;
    // A runtime built here supersedes any restore still waiting on the
    // writer: its records belong to the outgoing session.
    this.settlePendingGoalRestore(
      new GoalPersistenceUnavailableError(
        'Goal runtime was replaced before the session writer became available',
      ),
    );
    // An approval belongs to the session that produced it.
    this.goalProposalApprovalController?.abort();
    this.goalProposalApprovalController = undefined;
    this.pendingGoalProposal = undefined;
    if (!this.chatRecordingService) {
      this.goalRuntime = undefined;
      this.goalRuntimeReady = undefined;
      return;
    }
    const recorder = this.chatRecordingService;
    const runtime = createGoalRuntime({
      journal: recorder,
      evidenceSource: recorder,
      // The recorder already sees every assistant turn's usage and every
      // tool result stamped with the Goal permit that produced it, so both
      // the spend and the turn's output are Goal-scoped at the point they
      // are recorded rather than reconstructed from session totals.
      ledger: recorder,
      verifier: createGoalVerifier(this),
      // No checkpoint verifier: the terminal verifier reads the transcript
      // tail directly, so nothing consumes checkpoint claims any more, and a
      // checkpoint that stalled three times used to stop the Goal for it.
      tokenBudgetGrant: this.goalTokenBudgetGrant,
      turnBudgetGrant: this.goalTurnBudgetGrant,
      activeTimeBudgetGrantMs: this.goalActiveTimeBudgetGrantMs,
    });
    // Every committed transition reaches telemetry from here, the one place
    // that holds both the runtime and the Config its loggers need. Subscribed
    // before the restore below starts, so the broadcast that republishes a
    // resumed session's Goal is seen and skipped rather than missed and then
    // mistaken for the next live transition.
    runtime.subscribe((snapshot, cause, meta) => {
      if (meta?.replayed) return;
      const event = goalStateEventFromSnapshot(snapshot, cause);
      if (event) logGoalState(this, event);
    });
    this.goalRuntime = runtime;
    if (this.goalTurnHost) {
      this.goalTurnHostUnbind = runtime.bindHost(this.goalTurnHost);
    }
    // Under a session-writer lease the recorder starts `inactive` and
    // rejects every write until `activateChatRecording()` hands it the
    // lease. A restore itself writes nothing, but it is not only a read:
    // activation replaces `sessionData` with the transcript loaded under
    // the lease, so a restore run now would work from the constructor's
    // possibly stale records, and a restored active Goal resumes its turn,
    // whose first transition would hit that guard. Wait for the writer.
    if (restoreRuntime) {
      const preparation = runtime.prepareRestore(records ?? []);
      let resolveActivation!: () => void;
      let rejectActivation!: (reason?: unknown) => void;
      const activation = new Promise<void>((resolve, reject) => {
        resolveActivation = resolve;
        rejectActivation = reject;
      });
      this.rejectGoalRestoreActivation = rejectActivation;
      this.goalRestoreActivation = () => {
        const started = runtime.activateRestoredWork();
        void started.then(resolveActivation, rejectActivation);
        return started;
      };
      this.goalRuntimeReady = Promise.all([preparation, activation]).then(
        () => runtime,
      );
    } else if (
      this.sessionWriterLeaseEnabled &&
      !recorder.hasWriteOwnership()
    ) {
      const ready = new Promise<GoalRuntime>((resolve, reject) => {
        this.pendingGoalRestore = { runtime, resolve, reject };
      });
      this.goalRuntimeReady = ready;
    } else {
      this.goalRuntimeReady = runtime
        .restore(records ?? [])
        .then(() => runtime);
    }
    // Restore itself writes nothing (the runtime's invariant); refresh the
    // list-facing goal projection once it settles, so a session journaled
    // before the sidecar existed gains its sidebar marker on this load.
    void this.goalRuntimeReady
      .then((restoredRuntime) => {
        recorder.refreshGoalProjection(restoredRuntime.getSnapshot().goal);
      })
      .catch(() => undefined);
  }

  /**
   * Run the restore that {@link initializeGoalRuntime} deferred because the
   * session writer was not yet accepting writes.
   *
   * Called once `activateChatRecording()` has handed the recorder its lease.
   * Deliberately re-reads the records from `sessionData`: activation
   * replaces it with the authoritative transcript loaded under the lease, so
   * the deferred restore sees newer records than the constructor did.
   */
  private startPendingGoalRestore(): void {
    const pending = this.pendingGoalRestore;
    if (!pending) return;
    this.pendingGoalRestore = undefined;
    if (pending.runtime !== this.goalRuntime) {
      pending.reject(
        new GoalPersistenceUnavailableError(
          'Goal runtime was replaced before the session writer became available',
        ),
      );
      return;
    }
    void pending.runtime
      .restore(this.sessionData?.conversation.messages ?? [])
      .then(
        () => pending.resolve(pending.runtime),
        (error: unknown) => pending.reject(error),
      );
  }

  /**
   * Fail a deferred restore that can never run — the writer never became
   * available, or the runtime it belonged to was replaced. Without this the
   * promise behind {@link getGoalRuntimeReady} would stay pending forever
   * and every awaiting caller would hang rather than see the failure.
   */
  private settlePendingGoalRestore(error: unknown): void {
    const pending = this.pendingGoalRestore;
    if (!pending) return;
    this.pendingGoalRestore = undefined;
    pending.reject(error);
  }

  private setSessionRestoreProjection(
    projection: SessionRestoreProjection | undefined,
  ): void {
    this.pendingSessionRestoreProjection = projection;
    this.sessionRestoreRuntime = projection
      ? { ...projection.runtime, conversationStartTime: projection.startTime }
      : undefined;
    this.restoredFileHistory = false;
  }

  private clearSessionRestoreProjection(): void {
    this.pendingSessionRestoreProjection = undefined;
    this.sessionRestoreRuntime = undefined;
    this.restoredFileHistory = false;
    this.rejectGoalRestoreActivation?.(
      new GoalPersistenceUnavailableError('Session restore was abandoned'),
    );
    this.goalRestoreActivation = undefined;
    this.rejectGoalRestoreActivation = undefined;
  }

  private notifyChatRecordingFailure(event: ChatRecordingFailureEvent): void {
    for (const listener of [...this.chatRecordingFailureListeners]) {
      try {
        const notification = listener(event);
        if (notification) {
          void notification.catch((error) => {
            this.debugLogger.debug(
              'Chat recording failure listener rejected:',
              error,
            );
          });
        }
      } catch (error) {
        this.debugLogger.debug('Chat recording failure listener threw:', error);
      }
    }
  }

  /**
   * Returns the transcript file path for the current session.
   * This is the path to the JSONL file where the conversation is recorded.
   * Returns empty string if chat recording is disabled.
   */
  getTranscriptPath(): string {
    if (!this.chatRecordingEnabled) {
      return '';
    }
    const projectDir = this.storage.getProjectDir();
    const sessionId = this.getSessionId();
    const safeFilename = `${sessionId}.jsonl`;
    return path.join(projectDir, 'chats', safeFilename);
  }

  async assertCanStartTurn(): Promise<void> {
    if (isDerivedConfig(this)) return;
    if (this.chatRecordingService?.hasWriteOwnership()) {
      await this.chatRecordingService.assertCanStartTurn();
    }
  }

  hasSessionWriteOwnership(): boolean {
    if (isDerivedConfig(this)) return false;
    return (
      (this.pendingSessionWriterLease !== undefined &&
        !this.pendingSessionWriterLease.isReleased) ||
      this.chatRecordingService?.hasWriteOwnership() === true
    );
  }

  setSessionWriterReclaimPolicy(policy: 'local' | 'never'): void {
    if (isDerivedConfig(this)) {
      throw new SessionWriterUnavailableError();
    }
    if (this.initialized) {
      throw new SessionWriterUnavailableError();
    }
    this.sessionWriterReclaimPolicy = policy;
  }

  setSessionWriterTakeoverPolicy(policy: 'never' | 'certified'): void {
    if (isDerivedConfig(this)) {
      throw new SessionWriterUnavailableError();
    }
    if (this.initialized) {
      throw new SessionWriterUnavailableError();
    }
    this.sessionWriterTakeoverPolicy = policy;
  }

  closeSessionWriter(options?: { handoff?: boolean }): Promise<void> {
    if (isDerivedConfig(this)) {
      throw new SessionWriterUnavailableError();
    }
    if (options?.handoff && this.sessionWriterTakeoverPolicy === 'certified') {
      this.sessionWriterHandoffRequested = true;
    }
    this.sessionWriterShutdownRequested = true;
    this.chatRecordingService?.beginClose({
      handoff: this.sessionWriterHandoffRequested,
    });
    this.startPendingSessionWriterRelease();
    if (this.sessionWriterClosePromise) return this.sessionWriterClosePromise;
    const pending = this.closeSessionWriterOnce();
    this.sessionWriterClosePromise = pending;
    void pending.catch(() => {
      if (this.sessionWriterClosePromise === pending) {
        this.sessionWriterClosePromise = undefined;
      }
    });
    return pending;
  }

  private async closeSessionWriterOnce(): Promise<void> {
    const failures: unknown[] = [];
    const activation = this.sessionWriterActivationPromise;
    try {
      await activation;
    } catch (error) {
      if (!(error instanceof SessionWriterShutdownError)) {
        failures.push(error);
      }
    }
    try {
      await this.chatRecordingService?.close({
        handoff: this.sessionWriterHandoffRequested,
      });
    } catch (error) {
      failures.push(error);
    }
    const pendingLease = activation
      ? undefined
      : this.pendingSessionWriterLease;
    if (pendingLease) {
      try {
        await this.startPendingSessionWriterRelease(pendingLease);
        if (
          this.pendingSessionWriterLease === pendingLease &&
          pendingLease.isReleased &&
          !pendingLease.isReleaseDurabilityPending
        ) {
          this.pendingSessionWriterLease = undefined;
        }
      } catch (error) {
        if (
          error instanceof SessionWriterLostError ||
          (pendingLease.isReleased && !pendingLease.isReleaseDurabilityPending)
        ) {
          this.pendingSessionWriterLease = undefined;
        }
        failures.push(error);
      } finally {
        if (this.pendingSessionWriterRelease?.lease === pendingLease) {
          this.pendingSessionWriterRelease = undefined;
        }
      }
    }
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, 'Session writer shutdown failed');
    }
  }

  private startPendingSessionWriterRelease(
    lease = this.pendingSessionWriterLease,
  ): Promise<void> | undefined {
    if (!lease) return undefined;
    const existing = this.pendingSessionWriterRelease;
    if (existing?.lease === lease) return existing.promise;
    // A Managed writer is ended by its failed activation, which alone knows
    // whether the log was written; releasing it early could delete the lock of
    // a log that already holds its header.
    if (this.sessionExecutionEngine === 'managed') return undefined;
    const promise = lease.release();
    this.pendingSessionWriterRelease = { lease, promise };
    void promise.catch(() => undefined);
    return promise;
  }

  getSessionRuntimeBaseDir(): string {
    return this.sessionRuntimeBaseDir;
  }

  /**
   * Gets or creates a SessionService for managing chat sessions.
   */
  getSessionService(): SessionService {
    if (!this.sessionService) {
      this.sessionService = new SessionService(this.storage.getProjectRoot(), {
        runtimeBaseDir: this.sessionRuntimeBaseDir,
        worktreeRoot: this.getWorktreeRoot(),
      });
    }
    return this.sessionService;
  }

  getFileExclusions(): FileExclusions {
    return this.fileExclusions;
  }

  getSubagentManager(): SubagentManager {
    return this.subagentManager;
  }

  getBackgroundTaskRegistry(): BackgroundTaskRegistry {
    return this.backgroundTaskRegistry;
  }

  getMonitorRegistry(): MonitorRegistry {
    return this.monitorRegistry;
  }

  getBackgroundAgentResumeService(): BackgroundAgentResumeService {
    if (!this.backgroundAgentResumeService) {
      this.backgroundAgentResumeService = new BackgroundAgentResumeService(
        this,
      );
    }
    return this.backgroundAgentResumeService;
  }

  async loadPausedBackgroundAgents(
    sessionId: string = this.getSessionId(),
  ): Promise<ReadonlyArray<import('../agents/background-tasks.js').AgentTask>> {
    if (sessionId !== this.getSessionId()) {
      this.debugLogger.warn(
        `Refusing to restore background agents for non-current session ${sessionId}.`,
      );
      return [];
    }
    const service = this.getBackgroundAgentResumeService();
    let recovered: ReadonlyArray<
      import('../agents/background-tasks.js').AgentTask
    >;
    try {
      recovered = await service.loadPausedBackgroundAgents(sessionId);
    } catch (error) {
      this.debugLogger.warn(
        `Background agent restore failed for session ${sessionId}; continuing without restored agents.`,
        error,
      );
      return [];
    }
    if (recovered.length > 0 && !this.getBareMode()) {
      this.pendingRecoveredAgentsNotice =
        service.buildRecoveredBackgroundAgentsModelNotice(recovered.length);
    }
    return recovered;
  }

  consumePendingRecoveredAgentsNotice(): string | null {
    const notice = this.pendingRecoveredAgentsNotice;
    this.pendingRecoveredAgentsNotice = null;
    return notice;
  }

  async resumeBackgroundAgent(
    agentId: string,
    initialInput?: import('../agents/runtime/agent-types.js').AgentExternalInput,
  ): Promise<import('../agents/background-tasks.js').AgentTask | undefined> {
    return this.getBackgroundAgentResumeService().resumeBackgroundAgent(
      agentId,
      initialInput,
    );
  }

  async reviveCompletedBackgroundAgent(
    agentId: string,
    initialInput?: import('../agents/runtime/agent-types.js').AgentExternalInput,
  ): Promise<import('../agents/background-tasks.js').AgentTask | undefined> {
    return this.getBackgroundAgentResumeService().reviveCompletedBackgroundAgent(
      agentId,
      initialInput,
    );
  }

  abandonBackgroundAgent(agentId: string): boolean {
    return this.getBackgroundAgentResumeService().abandonBackgroundAgent(
      agentId,
    );
  }

  getBackgroundShellRegistry(): BackgroundShellRegistry {
    return this.backgroundShellRegistry;
  }

  getWorkflowRunRegistry(): WorkflowRunRegistry {
    return this.workflowRunRegistry;
  }

  /**
   * The current turn's output-token target and starting point, written when
   * an interaction starts and read by a workflow at launch.
   */
  getTurnBudget(): TurnBudget {
    return this.turnBudget;
  }

  /**
   * Session-scoped cache that tracks Read / Edit / WriteFile operations
   * on files. The cache must be **per-Config-instance** so that each
   * subagent (which gets its own Config) does not inherit the parent's
   * recorded reads via the prototype chain.
   *
   * Derived Configs do not run instance field initializers, so the parent's
   * `fileReadCache` is initially reachable through the prototype chain. The
   * own-property check below lazily installs a fresh cache for each child.
   */
  getFileReadCache(): FileReadCache {
    if (!Object.prototype.hasOwnProperty.call(this, 'fileReadCache')) {
      // Install child-local state while keeping the field private to Config.
      (this as unknown as { fileReadCache: FileReadCache }).fileReadCache =
        new FileReadCache();
    }
    return this.fileReadCache;
  }

  /**
   * When true, ReadFile / Edit / WriteFile must bypass the session
   * FileReadCache entirely and behave as if it did not exist (no
   * `file_unchanged` placeholder, no future prior-read enforcement).
   * Intended as an escape hatch for sessions where the cache's "model
   * has already seen this content earlier in the conversation"
   * assumption is unreliable — e.g. after context compaction or
   * transcript transformation.
   */
  getFileReadCacheDisabled(): boolean {
    return this.fileReadCacheDisabled;
  }

  /**
   * Whether interactive permission prompts should be auto-denied.
   * True for background agents that have no UI to show prompts.
   * PermissionRequest hooks still run and can override the denial.
   */
  getShouldAvoidPermissionPrompts(): boolean {
    return false;
  }

  getSkillManager(): SkillManager | null {
    return this.skillManager;
  }

  /**
   * Registers a provider that returns model-invocable commands (e.g., bundled
   * skills, user/project file commands, MCP prompts). Called by the CLI's
   * CommandService after initialisation so that the startup snapshot and
   * per-turn drain can include these in the `<available_skills>` listing.
   *
   * Unlike `disabledSkillNamesProvider`, late attachment (after
   * `Config.initialize()` has warmed the tool registry) is supported:
   * `SkillTool.validateToolParams` consults this provider live rather than
   * relying on its construction-time snapshot (issue #9821).
   */
  setModelInvocableCommandsProvider(
    provider: () => ReadonlyArray<{ name: string; description: string }>,
  ): void {
    this.modelInvocableCommandsProvider = provider;
    if (this.skillManager) {
      clearCollectedSkillEntriesCache(this.skillManager);
    }
  }

  /**
   * Returns the registered model-invocable commands provider, or null if none
   * has been registered (e.g., in SDK mode).
   */
  getModelInvocableCommandsProvider():
    | (() => ReadonlyArray<{ name: string; description: string }>)
    | null {
    return this.modelInvocableCommandsProvider;
  }

  /**
   * Registers an executor that can invoke a model-invocable command by name
   * (e.g., MCP prompts). Returns the prompt content as a string, or null if
   * the command cannot be found or executed. Called by the CLI layer.
   */
  setModelInvocableCommandsExecutor(
    executor: (
      name: string,
      args?: string,
    ) => Promise<ModelInvocableCommandExecutorResult | null>,
  ): void {
    this.modelInvocableCommandsExecutor = executor;
  }

  /**
   * Returns the registered model-invocable commands executor, or null if none
   * has been registered (e.g., in SDK mode).
   */
  getModelInvocableCommandsExecutor():
    | ((
        name: string,
        args?: string,
      ) => Promise<ModelInvocableCommandExecutorResult | null>)
    | null {
    return this.modelInvocableCommandsExecutor;
  }

  /**
   * Records skill keys that were announced inline on a tool result by
   * `coreToolScheduler` (e.g. path-activated conditional skills). The
   * client's `drainSkillAndCommandReminders` consumes these to mark them as
   * announced and avoid a duplicate announcement in the same turn's tail
   * reminder. Keys use the `"skill:<name>"` format matching
   * `LlmClient.skillEntryKey`.
   */
  addInlineAnnouncedSkillKeys(keys: Iterable<string>): void {
    for (const k of keys) {
      this.pendingInlineAnnouncedSkillKeys.add(k);
    }
  }

  /**
   * Returns and clears the set of skill keys announced inline since the last
   * consumption. Idempotent — a second call returns an empty set until new
   * keys are added.
   */
  consumeInlineAnnouncedSkillKeys(): Set<string> {
    const result = this.pendingInlineAnnouncedSkillKeys;
    this.pendingInlineAnnouncedSkillKeys = new Set();
    return result;
  }

  getPermissionManager(): PermissionManager | null {
    return this.permissionManager;
  }

  /**
   * Whether this session carries a workspace-agent persona. This is the source
   * of truth for the agent tool guard and skill side effects.
   */
  isWorkspaceAgentSession(): boolean {
    return (
      this.isAgentCollaborationEnabled() && this.sessionSourceType === 'agent'
    );
  }

  getWorkflowAncestorTrustProvider():
    | WorkflowAncestorTrustProvider
    | undefined {
    return this.workflowAncestorTrustProvider;
  }

  getToolInvocationGuard(): ToolInvocationGuard | undefined {
    // A persisted Host session stays read-only even after collaboration is off.
    if (this.sessionSourceType === 'agent-host') {
      return createAgentHostToolInvocationGuard(
        this.toolInvocationGuard,
        this.getTargetDir(),
        (candidate) =>
          this.getWorkspaceContext().isPathWithinWorkspace(candidate),
      );
    }
    if (this.isWorkspaceAgentSession() && this.isSessionAgentSession()) {
      // Session-agents sessions skip the read-only ceiling (session-multi-agent design §8-1).
      return createSessionAgentToolInvocationGuard(
        this.toolInvocationGuard,
        this.workspaceAgentExecutionAllowedTools,
        this.workspaceAgentDisallowedTools,
      );
    }
    // An `agent` session no session-agents binding claims cannot get this far
    // (acpAgent refuses it at creation); the read-only ceiling is the
    // fail-closed default should one ever run.
    return this.isWorkspaceAgentSession()
      ? createAgentToolInvocationGuard(
          this.toolInvocationGuard,
          this.workspaceAgentExecutionAllowedTools,
        )
      : this.toolInvocationGuard;
  }

  getShellExecutionSandbox():
    | Readonly<ShellExecutionSandboxPolicy>
    | undefined {
    return this.shellExecutionSandbox;
  }

  /**
   * Returns the callback for persisting permission rules to settings files.
   * Returns undefined if no callback was provided (e.g. SDK mode).
   */
  getOnPersistPermissionRule():
    | ((
        scope: 'project' | 'user',
        ruleType: 'allow' | 'ask' | 'deny',
        rule: string,
      ) => Promise<void>)
    | undefined {
    const persist = this.onPersistPermissionRuleCallback;
    return persist
      ? (scope, ruleType, rule) =>
          persist(scope, ruleType, rule, this.getProjectRoot())
      : undefined;
  }

  // Check permission then register a lazy factory; its import runs on first use.
  private async registerLazyTool(
    registry: ToolRegistry,
    toolName: ToolName,
    factory: ToolFactory,
  ): Promise<void> {
    // PermissionManager handles the coreTools allowlist, deny rules, and
    // the `tools.eager` allowlist in a single check. A tool the active
    // eager allowlist omits comes back `deferred`, not `disabled`: it is
    // still registered — listed in `/tools` and reachable through the
    // `tool_search` + `tool_call` bridge —
    // but its schema stays out of the eager model request (#9827) without
    // the tool silently disappearing (#10075).
    let status: ToolRegistrationStatus = 'registered';
    try {
      // Resolve through the getter, not the `permissionManager` field: on
      // a Config derived via Object.create (e.g. the skill-review and
      // managed-memory agent shims installed with deriveConfig), the field
      // resolves through the prototype chain to the base manager and
      // would silently bypass the scoped override — demoting the shim's
      // promised tools under an active `tools.eager` allowlist and letting
      // prepareTools strip them from the forked agent's explicit tool list
      // (#10075).
      const permissionManager = this.getPermissionManager();
      status = permissionManager
        ? await permissionManager.getToolRegistrationStatus(toolName)
        : 'registered'; // Should never reach here after initialize(), but safe default.
    } catch (error) {
      this.debugLogger.warn(
        `Failed to check permissions for tool "${toolName}", skipping registration:`,
        error,
      );
      return;
    }
    if (status === 'deferred') {
      registry.registerPermissionDeferredFactory(toolName, factory);
    } else if (status === 'registered') {
      registry.registerFactory(toolName, factory);
    }
  }

  /**
   * Registers a Managed session's tools: the first-phase tools, prepared and
   * permission-checked here and executed in the session's Runtime worker. The
   * permission manager decides their registration as it does for Legacy.
   */
  private async registerManagedRuntimeTools(
    registry: ToolRegistry,
  ): Promise<void> {
    const environment = this.getManagedRuntimeEnvironment();
    if (!environment) return;
    const [{ createExecutionTools }, { wrapExecutionTool }] = await Promise.all(
      [
        import('../services/local-execution-environment.js'),
        import('../tools/execution-tool.js'),
      ],
    );
    const tools = createExecutionTools(this);
    for (const name of MANAGED_RUNTIME_TOOL_NAMES) {
      const tool = tools.get(name);
      if (!tool) continue;
      let status: ToolRegistrationStatus;
      try {
        status =
          (await this.getPermissionManager()?.getToolRegistrationStatus(
            name as ToolName,
          )) ?? 'registered';
      } catch (error) {
        this.debugLogger.warn(
          `Failed to check permissions for tool "${name}", skipping registration:`,
          error,
        );
        continue;
      }
      if (status === 'disabled') continue;
      registry.registerRuntimeBackedFactory(
        name,
        async () => wrapExecutionTool(tool, environment, this),
        environment,
        status === 'deferred',
      );
    }
  }

  private async registerWorkflowTool(registry: ToolRegistry): Promise<boolean> {
    if (registry.getAllToolNames().includes(ToolNames.WORKFLOW)) return true;
    await this.registerLazyTool(registry, ToolNames.WORKFLOW, async () => {
      const { WorkflowTool } = await import('../tools/workflow/workflow.js');
      return new WorkflowTool(this);
    });
    return registry.getAllToolNames().includes(ToolNames.WORKFLOW);
  }

  private async registerAutofixPrTool(
    registry: ToolRegistry,
  ): Promise<boolean> {
    if (registry.getAllToolNames().includes(ToolNames.AUTOFIX_PR)) return true;
    await this.registerLazyTool(registry, ToolNames.AUTOFIX_PR, async () => {
      const { AutofixPrTool } = await import('../tools/autofix-pr.js');
      return new AutofixPrTool(this);
    });
    return registry.getAllToolNames().includes(ToolNames.AUTOFIX_PR);
  }

  private async registerImageGenerationTool(
    registry: ToolRegistry,
  ): Promise<void> {
    if (
      !this.isImageGenerationEnabled() ||
      registry.getAllToolNames().includes(ToolNames.IMAGE_GEN)
    ) {
      return;
    }
    let status: ToolRegistrationStatus = 'registered';
    try {
      // Resolve through the getter, not the `permissionManager` field: on a
      // Config derived via Object.create (scoped agent shims installed with
      // deriveConfig), the field resolves through the prototype chain to the
      // base manager and would silently bypass the scoped override's
      // registration decisions (#10075).
      const permissionManager = this.getPermissionManager();
      status = permissionManager
        ? await permissionManager.getToolRegistrationStatus(ToolNames.IMAGE_GEN)
        : 'registered';
    } catch (error) {
      this.debugLogger.warn(
        `Failed to check permissions for tool "${ToolNames.IMAGE_GEN}", skipping registration:`,
        error,
      );
      return;
    }
    if (status === 'disabled') return;

    const factory: ToolFactory = async () => {
      const { ImageGenTool } = await import('../tools/image-gen.js');
      return new ImageGenTool(this);
    };
    if (status === 'deferred') {
      registry.registerPermissionDeferredFactory(ToolNames.IMAGE_GEN, factory);
    } else {
      registry.registerFactory(ToolNames.IMAGE_GEN, factory);
    }
  }

  private async syncWebSearchToolRegistration(
    registry: ToolRegistry,
    forSubAgent = false,
  ): Promise<void> {
    registry.unregisterTool(ToolNames.WEB_SEARCH);
    const hasExplicitBackend =
      !!this.webSearchSettings?.model?.trim() ||
      !!this.webSearchSettings?.baseUrl;
    if (
      this.getBareMode() ||
      this.isSafeMode() ||
      this.getDisabledTools().has(ToolNames.WEB_SEARCH) ||
      this.webSearchSettings?.enabled === false ||
      (hasExplicitBackend && this.webSearchSettings?.enabled !== true)
    )
      return;
    const { evaluateWebSearchGate } = await import('../tools/web-search.js');
    const gate = evaluateWebSearchGate(this);
    if (gate.ok) {
      await this.registerLazyTool(registry, ToolNames.WEB_SEARCH, async () => {
        const { WebSearchTool } = await import('../tools/web-search.js');
        return new WebSearchTool(this);
      });
      await registry.ensureTool(ToolNames.WEB_SEARCH);
    } else if (!gate.silent && !this.webSearchNoticeEmitted && !forSubAgent) {
      this.webSearchNoticeEmitted = true;
      this.warnings.push(gate.notice);
    }
  }

  private async syncAdvisorToolRegistration(
    registry: ToolRegistry,
  ): Promise<void> {
    if (!this.getAdvisorModel() || this.getBareMode() || this.isSafeMode()) {
      registry.unregisterTool(ToolNames.ADVISOR);
      return;
    }

    if (this.getDisabledTools().has(ToolNames.ADVISOR)) return;

    registry.unregisterTool(ToolNames.ADVISOR);
    await this.registerLazyTool(registry, ToolNames.ADVISOR, async () => {
      const { AdvisorTool } = await import('../tools/advisor.js');
      return new AdvisorTool(this);
    });
    // Consume the factory so disabling Advisor removes its registration completely.
    await registry.ensureTool(ToolNames.ADVISOR);
  }

  async registerSessionSourceTool(
    registry: ToolRegistry = this.toolRegistry,
  ): Promise<void> {
    if (
      !this.getSessionSourceService() ||
      this.sdkMode ||
      this.getBareMode() ||
      this.isSafeMode() ||
      registry.getAllToolNames().includes(ToolNames.RECORD_SOURCE)
    ) {
      return;
    }
    let status: ToolRegistrationStatus = 'registered';
    try {
      const permissionManager = this.getPermissionManager();
      status = permissionManager
        ? await permissionManager.getToolRegistrationStatus(
            ToolNames.RECORD_SOURCE,
          )
        : 'registered';
    } catch (error) {
      this.debugLogger.warn(
        `Failed to check permissions for tool "${ToolNames.RECORD_SOURCE}", skipping registration:`,
        error,
      );
      return;
    }
    const factory: ToolFactory = async () => {
      const { RecordSourceTool } = await import('../tools/record-source.js');
      return new RecordSourceTool(this);
    };
    if (status === 'deferred') {
      registry.registerPermissionDeferredFactory(
        ToolNames.RECORD_SOURCE,
        factory,
      );
    } else if (status === 'registered') {
      registry.registerFactory(ToolNames.RECORD_SOURCE, factory);
    }
  }

  async createToolRegistry(
    sendSdkMcpMessage?: SendSdkMcpMessage,
    options?: { skipDiscovery?: boolean; forSubAgent?: boolean },
    ripgrepAvailability?: Promise<boolean>,
  ): Promise<ToolRegistry> {
    const registry = new ToolRegistry(
      this,
      this.eventEmitter,
      sendSdkMcpMessage,
    );
    // The registry refuses every other tool of a Managed session, but its
    // manager still connects a runtime-added server.
    if (this.sessionExecutionEngine === 'managed') {
      this.applyPendingMcpBudgetCallback(registry);
      await this.registerManagedRuntimeTools(registry);
      return registry;
    }

    const registerLazy = (
      toolName: ToolName,
      factory: ToolFactory,
    ): Promise<void> => this.registerLazyTool(registry, toolName, factory);

    // The synthetic structured_output tool is the terminal contract for
    // --json-schema runs. It must be registered in BOTH the bare-mode
    // branch and the regular branch — without it the model can't finish
    // a structured run, so omitting either branch causes
    // `qwen [--bare] --json-schema X -p "..."` to loop until
    // maxSessionTurns and exit via the "plain text" failure path. Hoisted
    // out of the two branches so the dynamic-import factory shape stays
    // in sync between them.
    //
    // Skipped when building a subagent-context registry. `this.jsonSchema`
    // propagates through Config derivation, but only `runNonInteractive`'s
    // main and drain loops detect a successful structured_output call as
    // terminal. A subagent that called the tool would receive the
    // "Session will end now" llmContent, then keep running because its
    // own loop has no termination handler — wasted tokens with no
    // structured payload surfacing on stdout. Strip the registration in
    // those contexts.
    const registerStructuredOutputIfRequested = async (): Promise<void> => {
      if (!this.jsonSchema) return;
      if (options?.forSubAgent) return;
      const schema = this.jsonSchema;
      await registerLazy(ToolNames.STRUCTURED_OUTPUT, async () => {
        const { SyntheticOutputTool } = await import(
          '../tools/syntheticOutput.js'
        );
        return new SyntheticOutputTool(schema);
      });
    };

    const registerGoalWorkerTools = async (): Promise<void> => {
      if (options?.forSubAgent) return;
      await registerLazy(ToolNames.GET_GOAL, async () => {
        const { GetGoalTool } = await import('../goals/goal-tools.js');
        return new GetGoalTool(this);
      });
      await registerLazy(ToolNames.UPDATE_GOAL, async () => {
        const { UpdateGoalTool } = await import('../goals/goal-tools.js');
        return new UpdateGoalTool(this);
      });
      // propose_goal only exists where its approval dialog can be shown and
      // the user has not switched model-proposed Goals off. Headless runs
      // keep the text hand-off (`/goal set …`) that /goal-draft prints.
      if (
        this.getModelProposedGoals() !== 'disabled' &&
        (resolveInteractionMode(this) === 'interactive' ||
          this.goalProposalHostSupported)
      ) {
        await registerLazy(ToolNames.PROPOSE_GOAL, async () => {
          const { ProposeGoalTool } = await import('../goals/goal-tools.js');
          return new ProposeGoalTool(this);
        });
      }
    };

    const registerExecIfEnabled = async (): Promise<void> => {
      if (this.getToolMode() !== ToolMode.CodeModeOnly) return;
      await registerLazy(ToolNames.EXEC, async () => {
        const { ExecTool } = await import('../tools/exec.js');
        return new ExecTool(this);
      });
    };

    const registerHostSessionTools = async (): Promise<void> => {
      if (this.isTodoWriteEnabled()) {
        await registerLazy(ToolNames.TODO_WRITE, async () => {
          const { TodoWriteTool } = await import('../tools/todoWrite.js');
          return new TodoWriteTool(this);
        });
      }
      await registerLazy(ToolNames.WEB_FETCH, async () => {
        const { WebFetchTool } = await import('../tools/web-fetch.js');
        return new WebFetchTool(this);
      });
      // WebSearch is opt-out: it registers whenever the gate can resolve a
      // usable backend — either configured explicitly, or derived from the
      // provider the main model runs on. `enabled: false` turns it off without
      // importing anything. A gate failure surfaces a one-time startup notice
      // only when the tool was actually asked for; a provider with no search
      // backend fails silently (`gate.silent`), since warning about a feature
      // the user never configured is noise.
      await this.syncWebSearchToolRegistration(registry, options?.forSubAgent);
    };

    const environment = this.getExecutionEnvironment();
    if (environment) {
      if (this.getCodeModeOnly()) {
        throw new Error(
          'Container execution requires tools.mode to be "direct".',
        );
      }
      const [{ createExecutionTools }, { wrapExecutionTool }] =
        await Promise.all([
          import('../services/local-execution-environment.js'),
          import('../tools/execution-tool.js'),
        ]);
      for (const [name, tool] of createExecutionTools(this)) {
        if (environment.toolNames && !environment.toolNames.has(name)) continue;
        if (name === ToolNames.LS && !this.isLsToolEnabled()) continue;
        await registerLazy(name as ToolName, async () =>
          wrapExecutionTool(tool, environment, this),
        );
      }
      await registerLazy(ToolNames.TOOL_CALL, async () => {
        const { ToolCallTool } = await import('../tools/tool-call.js');
        return new ToolCallTool(registry);
      });
      await registerLazy(ToolNames.TOOL_SEARCH, async () => {
        const { ToolSearchTool } = await import('../tools/tool-search.js');
        return new ToolSearchTool(this);
      });
      if (this.executionEnvironment && !options?.forSubAgent) {
        await registerStructuredOutputIfRequested();
        await registerGoalWorkerTools();
        if (!this.getBareMode()) await registerHostSessionTools();
      }
      return registry;
    }

    if (this.shellExecutionSandbox) {
      await registerLazy(ToolNames.SHELL, async () => {
        const { ShellTool } = await import('../tools/shell.js');
        return new ShellTool(this);
      });
      await registerLazy(ToolNames.TASK_STOP, async () => {
        const { TaskStopTool } = await import('../tools/task-stop.js');
        return new TaskStopTool(this);
      });
      await registerLazy(ToolNames.READ_FILE, async () => {
        const { ReadFileTool } = await import('../tools/read-file.js');
        return new ReadFileTool(this);
      });
      await registerLazy(ToolNames.WRITE_FILE, async () => {
        const { WriteFileTool } = await import('../tools/write-file.js');
        return new WriteFileTool(this);
      });
      await registerLazy(ToolNames.EDIT, async () => {
        const { EditTool } = await import('../tools/edit.js');
        return new EditTool(this);
      });
      await registerLazy(ToolNames.MONITOR, async () => {
        const { MonitorTool } = await import('../tools/monitor.js');
        return new MonitorTool(this);
      });
      await registerLazy(ToolNames.AGENT, async () => {
        const { AgentTool } = await import('../tools/agent/agent.js');
        return new AgentTool(this);
      });
      await registerLazy(ToolNames.GLOB, async () => {
        const { GlobTool } = await import('../tools/glob.js');
        return new GlobTool(this);
      });
      await registerLazy(ToolNames.LS, async () => {
        const { LSTool } = await import('../tools/ls.js');
        return new LSTool(this);
      });
      if (resolveInteractionMode(this) !== 'headless') {
        await registerLazy(ToolNames.ASK_USER_QUESTION, async () => {
          const { AskUserQuestionTool } = await import(
            '../tools/askUserQuestion.js'
          );
          return new AskUserQuestionTool(this);
        });
      }
      await registerExecIfEnabled();
      await registerStructuredOutputIfRequested();
      return registry;
    }

    if (this.getBareMode()) {
      await registerLazy(ToolNames.READ_FILE, async () => {
        const { ReadFileTool } = await import('../tools/read-file.js');
        return new ReadFileTool(this);
      });
      await registerLazy(ToolNames.EDIT, async () => {
        const { EditTool } = await import('../tools/edit.js');
        return new EditTool(this);
      });
      await registerLazy(ToolNames.NOTEBOOK_EDIT, async () => {
        const { NotebookEditTool } = await import('../tools/notebook-edit.js');
        return new NotebookEditTool(this);
      });
      await registerLazy(ToolNames.SHELL, async () => {
        const { ShellTool } = await import('../tools/shell.js');
        return new ShellTool(this);
      });
      await registerGoalWorkerTools();
      await registerStructuredOutputIfRequested();
      await registerExecIfEnabled();
      this.debugLogger.debug(
        `ToolRegistry created: ${JSON.stringify(registry.getAllToolNames())} (${registry.getAllToolNames().length} tools)`,
      );
      return registry;
    }

    // --- Core tools (always registered) ---
    await registerHostSessionTools();
    await registerExecIfEnabled();
    await registerGoalWorkerTools();
    await this.syncAdvisorToolRegistration(registry);
    await registerLazy(ToolNames.TOOL_CALL, async () => {
      const { ToolCallTool } = await import('../tools/tool-call.js');
      return new ToolCallTool(registry);
    });
    if (this.getToolMode() === ToolMode.Direct) {
      await registerLazy(ToolNames.TOOL_SEARCH, async () => {
        const { ToolSearchTool } = await import('../tools/tool-search.js');
        return new ToolSearchTool(this);
      });
    }
    await registerLazy(ToolNames.READ_MCP_RESOURCE, async () => {
      const { ReadMcpResourceTool } = await import(
        '../tools/read-mcp-resource.js'
      );
      return new ReadMcpResourceTool(this);
    });
    await registerLazy(ToolNames.AGENT, async () => {
      const { AgentTool } = await import('../tools/agent/agent.js');
      return new AgentTool(this);
    });
    await registerLazy(ToolNames.LIST_AGENTS, async () => {
      const { ListAgentsTool } = await import('../tools/list-agents.js');
      return new ListAgentsTool(this);
    });
    await registerLazy(ToolNames.TASK_STOP, async () => {
      const { TaskStopTool } = await import('../tools/task-stop.js');
      return new TaskStopTool(this);
    });
    await registerLazy(ToolNames.SEND_MESSAGE, async () => {
      const { SendMessageTool } = await import('../tools/send-message.js');
      return new SendMessageTool(this);
    });
    // A subagent whose tool policy withholds skills gets a Config with no
    // SkillManager (#12424, SubagentManager.buildSubagentContextOverride).
    // SkillTool cannot be constructed without one, and a factory that throws
    // stays pending, so every warmAll() of that agent's registry would retry
    // and log it. The agent cannot declare the tool anyway.
    if (!options?.forSubAgent || this.getSkillManager()) {
      await registerLazy(ToolNames.SKILL, async () => {
        const { SkillTool } = await import('../tools/skill.js');
        return new SkillTool(this);
      });
    }
    // list_directory is opt-in (disabled by default): glob covers directory
    // listing in most cases, so the tool only registers when explicitly
    // enabled via `tools.listDirectory.enabled` or the coreTools allowlist.
    if (this.isLsToolEnabled()) {
      await registerLazy(ToolNames.LS, async () => {
        const { LSTool } = await import('../tools/ls.js');
        return new LSTool(this);
      });
    }
    await registerLazy(ToolNames.READ_FILE, async () => {
      const { ReadFileTool } = await import('../tools/read-file.js');
      return new ReadFileTool(this);
    });
    await registerLazy(ToolNames.MANAGE_MEMORY, async () => {
      const { ManageMemoryTool } = await import('../tools/manage-memory.js');
      return new ManageMemoryTool(this);
    });
    await registerLazy(ToolNames.SEARCH_MEMORY, async () => {
      const { SearchMemoryTool } = await import('../tools/search-memory.js');
      return new SearchMemoryTool(this);
    });
    await registerLazy(ToolNames.ZOOM_IMAGE, async () => {
      const { ZoomImageTool } = await import('../tools/zoom-image.js');
      return new ZoomImageTool(this);
    });

    // --- Grep / RipGrep (conditional) ---
    if (this.getUseRipgrep()) {
      let useRipgrep = false;
      let errorString: undefined | string = undefined;
      recordStartupEvent('config_initialize_ripgrep_probe_start');
      try {
        useRipgrep = await (ripgrepAvailability ??
          canUseRipgrep(this.getUseBuiltinRipgrep()));
      } catch (error: unknown) {
        errorString = getErrorMessage(error);
      }
      recordStartupEvent('config_initialize_ripgrep_probe_end');
      if (useRipgrep) {
        await registerLazy(ToolNames.GREP, async () => {
          const { RipGrepTool } = await import('../tools/ripGrep.js');
          return new RipGrepTool(this);
        });
      } else {
        logRipgrepFallback(
          this,
          new RipgrepFallbackEvent(
            this.getUseRipgrep(),
            this.getUseBuiltinRipgrep(),
            errorString || 'ripgrep is not available',
          ),
        );
        await registerLazy(ToolNames.GREP, async () => {
          const { GrepTool } = await import('../tools/grep.js');
          return new GrepTool(this);
        });
      }
    } else {
      recordStartupEvent('config_initialize_ripgrep_probe_start');
      recordStartupEvent('config_initialize_ripgrep_probe_end');
      await registerLazy(ToolNames.GREP, async () => {
        const { GrepTool } = await import('../tools/grep.js');
        return new GrepTool(this);
      });
    }

    await registerLazy(ToolNames.GLOB, async () => {
      const { GlobTool } = await import('../tools/glob.js');
      return new GlobTool(this);
    });
    await registerLazy(ToolNames.EDIT, async () => {
      const { EditTool } = await import('../tools/edit.js');
      return new EditTool(this);
    });
    await registerLazy(ToolNames.NOTEBOOK_EDIT, async () => {
      const { NotebookEditTool } = await import('../tools/notebook-edit.js');
      return new NotebookEditTool(this);
    });
    await registerLazy(ToolNames.WRITE_FILE, async () => {
      const { WriteFileTool } = await import('../tools/write-file.js');
      return new WriteFileTool(this);
    });
    await registerLazy(ToolNames.SHELL, async () => {
      const { ShellTool } = await import('../tools/shell.js');
      return new ShellTool(this);
    });
    await registerLazy(ToolNames.REPORT_FINDINGS, async () => {
      const { ReportFindingsTool } = await import(
        '../tools/report-findings.js'
      );
      return new ReportFindingsTool();
    });
    const supportsUserInteraction = resolveInteractionMode(this) !== 'headless';
    if (supportsUserInteraction) {
      await registerLazy(ToolNames.ASK_USER_QUESTION, async () => {
        const { AskUserQuestionTool } = await import(
          '../tools/askUserQuestion.js'
        );
        return new AskUserQuestionTool(this);
      });
    }
    if (!this.sdkMode && (supportsUserInteraction || options?.forSubAgent)) {
      await registerLazy(ToolNames.EXIT_PLAN_MODE, async () => {
        const { ExitPlanModeTool } = await import('../tools/exitPlanMode.js');
        return new ExitPlanModeTool(this);
      });
    }
    if (!this.sdkMode && supportsUserInteraction) {
      await registerLazy(ToolNames.ENTER_PLAN_MODE, async () => {
        const { EnterPlanModeTool } = await import('../tools/enterPlanMode.js');
        return new EnterPlanModeTool(this);
      });
    }
    await registerLazy(ToolNames.ENTER_WORKTREE, async () => {
      const { EnterWorktreeTool } = await import('../tools/enter-worktree.js');
      return new EnterWorktreeTool(this);
    });
    await registerLazy(ToolNames.EXIT_WORKTREE, async () => {
      const { ExitWorktreeTool } = await import('../tools/exit-worktree.js');
      return new ExitWorktreeTool(this);
    });
    if (
      resolveInteractionMode(this) === 'interactive' &&
      !this.sdkMode &&
      !this.getScreenReader() &&
      !options?.forSubAgent
    ) {
      await registerLazy(ToolNames.DISPLAY_IMAGE, async () => {
        const { DisplayImageTool } = await import('../tools/display-image.js');
        return new DisplayImageTool(this);
      });
    }
    await this.registerImageGenerationTool(registry);
    if (this.isArtifactEnabled()) {
      await registerLazy(ToolNames.ARTIFACT, async () => {
        const { ArtifactTool } = await import(
          '../tools/artifact/artifact-tool.js'
        );
        return new ArtifactTool(this);
      });
    }
    if (!options?.forSubAgent) {
      await this.registerSessionSourceTool(registry);
    }
    if (this.isRecordArtifactEnabled()) {
      await registerLazy(ToolNames.RECORD_ARTIFACT, async () => {
        const { RecordArtifactTool } = await import(
          '../tools/record-artifact.js'
        );
        return new RecordArtifactTool(this);
      });
    }
    if (this.isLspEnabled() && this.getLspClient()) {
      await registerLazy(ToolNames.LSP, async () => {
        const { LspTool } = await import('../tools/lsp.js');
        return new LspTool(this);
      });
    }

    // Register synthetic structured-output tool when --json-schema is set.
    // The tool's parameter schema IS the user-supplied JSON Schema, so the
    // model's arguments must match it (Ajv-validated in BaseDeclarativeTool).
    // Same helper as the bare-mode branch above to keep the registration
    // shape and permission gating in sync between the two paths.
    await registerStructuredOutputIfRequested();

    // Register cron tools unless disabled
    if (this.isCronEnabled()) {
      await registerLazy(ToolNames.CRON_CREATE, async () => {
        const { CronCreateTool } = await import('../tools/cron-create.js');
        return new CronCreateTool(this);
      });
      await registerLazy(ToolNames.CRON_LIST, async () => {
        const { CronListTool } = await import('../tools/cron-list.js');
        return new CronListTool(this);
      });
      await registerLazy(ToolNames.CRON_DELETE, async () => {
        const { CronDeleteTool } = await import('../tools/cron-delete.js');
        return new CronDeleteTool(this);
      });
      // Reuses the cron scheduler's session-only one-shot path, so it is
      // gated on the same flag as the cron tools.
      await registerLazy(ToolNames.LOOP_WAKEUP, async () => {
        const { LoopWakeupTool } = await import('../tools/loop-wakeup.js');
        return new LoopWakeupTool(this);
      });
    }

    // create_sub_session is daemon-only: it needs the bridge, wired onto the
    // Config as a sub-session spawner by the ACP session. Registering it
    // unconditionally advertised a tool that can never work in interactive TUI
    // / headless runs, so gate on the spawner actually being present.
    //
    // The ACP session's own registry is built before its constructor wires the
    // spawner, so that one is registered by the Session itself. Every registry
    // built afterwards reaches the spawner from here: sub-agent and override
    // configs derive from the base Config, and `copyDiscoveredToolsFrom`
    // carries discovered tools only, so without this a daemon sub-agent would
    // silently lose the tool.
    if (this.getSubSessionSpawner()) {
      await registerLazy(ToolNames.CREATE_SUB_SESSION, async () => {
        const { CreateSubSessionTool } = await import(
          '../tools/create-sub-session.js'
        );
        return new CreateSubSessionTool(this);
      });
    }

    // Register team collaboration tools (experimental). The team-specific
    // tools (team_create/team_delete/task_create/task_update/task_list)
    // are gated on this flag.
    if (this.isAgentTeamEnabled()) {
      await registerLazy(ToolNames.TEAM_CREATE, async () => {
        const { TeamCreateTool } = await import('../tools/team-create.js');
        return new TeamCreateTool(this);
      });
      await registerLazy(ToolNames.TEAM_DELETE, async () => {
        const { TeamDeleteTool } = await import('../tools/team-delete.js');
        return new TeamDeleteTool(this);
      });
      await registerLazy(ToolNames.TEAM_PLAN_APPROVAL, async () => {
        const { TeamPlanApprovalTool } = await import(
          '../tools/team-plan-approval.js'
        );
        return new TeamPlanApprovalTool(this);
      });
      // Leader-only, enforced by absence. `requestShutdown` writes the target's
      // mailbox entry as `from: LEADER_NAME`, so a teammate calling it would be
      // impersonating the leader. Skipping registration in subagent-context
      // registries means a teammate has no declaration for it and cannot emit
      // the call — rather than emitting one and being rejected, which is how
      // #9276 lost teammate reports when this was a `send_message` field.
      if (!options?.forSubAgent) {
        await registerLazy(ToolNames.REQUEST_SHUTDOWN, async () => {
          const { RequestShutdownTool } = await import(
            '../tools/request-shutdown.js'
          );
          return new RequestShutdownTool(this);
        });
      }
      await registerLazy(ToolNames.TASK_CREATE, async () => {
        const { TaskCreateTool } = await import('../tools/task-create.js');
        return new TaskCreateTool(this);
      });
      await registerLazy(ToolNames.TASK_UPDATE, async () => {
        const { TaskUpdateTool } = await import('../tools/task-update.js');
        return new TaskUpdateTool(this);
      });
      await registerLazy(ToolNames.TASK_LIST, async () => {
        const { TaskListTool } = await import('../tools/task-list.js');
        return new TaskListTool(this);
      });
    }

    // Register workflow tool when enabled
    if (this.isWorkflowsEnabled()) {
      await this.registerWorkflowTool(registry);
    }

    // Omni media-policy tools: always registered when omni is enabled (the
    // fixed-policy orchestrator must be able to find them), but hidden from
    // every model-facing surface unless
    // `omni.processing.policyTools.<name>.modelAccess.enabled` opens them up
    // (see omni/policy/model-access.ts).
    if (this.isOmniEnabled()) {
      // Table-driven: each entry pairs the registered name with a lazy
      // import-and-construct factory (the module loads on first use).
      const omniPolicyToolFactories: Array<[ToolName, ToolFactory]> = [
        [
          ToolNames.OMNI_DOWNSAMPLE_IMAGE,
          async () =>
            new (
              await import('../omni/policy/tools/downsample-image.js')
            ).OmniDownsampleImageTool(this),
        ],
        [
          ToolNames.OMNI_DOWNSCALE_VIDEO,
          async () =>
            new (
              await import('../omni/policy/tools/downscale-video.js')
            ).OmniDownscaleVideoTool(this),
        ],
        [
          ToolNames.OMNI_DOWNSAMPLE_AUDIO,
          async () =>
            new (
              await import('../omni/policy/tools/downsample-audio.js')
            ).OmniDownsampleAudioTool(this),
        ],
        [
          ToolNames.OMNI_EXTRACT_KEYFRAMES,
          async () =>
            new (
              await import('../omni/policy/tools/extract-keyframes.js')
            ).OmniExtractKeyframesTool(this),
        ],
        [
          ToolNames.OMNI_EXTRACT_AUDIO,
          async () =>
            new (
              await import('../omni/policy/tools/extract-audio.js')
            ).OmniExtractAudioTool(this),
        ],
        [
          ToolNames.OMNI_CLIP_VIDEO,
          async () =>
            new (
              await import('../omni/policy/tools/clip-video.js')
            ).OmniClipVideoTool(this),
        ],
        [
          ToolNames.OMNI_CONVERT_IMAGE,
          async () =>
            new (
              await import('../omni/policy/tools/convert-image.js')
            ).OmniConvertImageTool(this),
        ],
        [
          ToolNames.OMNI_TRANSCRIBE_AUDIO,
          async () =>
            new (
              await import('../omni/policy/tools/transcribe-audio.js')
            ).OmniTranscribeAudioTool(this),
        ],
        [
          ToolNames.OMNI_CLIP_IMAGE,
          async () =>
            new (
              await import('../omni/policy/tools/clip-image.js')
            ).OmniClipImageTool(this),
        ],
        [
          ToolNames.OMNI_CLIP_AUDIO,
          async () =>
            new (
              await import('../omni/policy/tools/clip-audio.js')
            ).OmniClipAudioTool(this),
        ],
        [
          ToolNames.OMNI_CAPTION_IMAGE,
          async () =>
            new (
              await import('../omni/policy/tools/caption-image.js')
            ).OmniCaptionImageTool(this),
        ],
        [
          ToolNames.OMNI_CAPTION_AUDIO,
          async () =>
            new (
              await import('../omni/policy/tools/caption-audio.js')
            ).OmniCaptionAudioTool(this),
        ],
        [
          ToolNames.OMNI_OCR_IMAGE,
          async () =>
            new (
              await import('../omni/policy/tools/ocr-image.js')
            ).OmniOcrImageTool(this),
        ],
        [
          ToolNames.OMNI_UNDERSTAND_VIDEO_SEGMENTS,
          async () =>
            new (
              await import('../omni/policy/tools/understand-video-segments.js')
            ).OmniUnderstandVideoSegmentsTool(this),
        ],
      ];
      for (const [name, factory] of omniPolicyToolFactories) {
        await registerLazy(name, factory);
      }

      // Active-mode memory recall (M §9, D10 mutual exclusion): the
      // normalized `omni.memory` config decides at REGISTRATION time
      // whether the tool exists at all — in sideQuery mode the passive
      // selector runs instead and this tool must never be exposed.
      // Normalized on demand because createToolRegistry runs before
      // initialize()'s omni normalization block; invalid settings are
      // startup-fatal on this path too.
      const memoryConfig = await this.ensureOmniMemoryConfig();
      if (memoryConfig.recall.mode === 'active') {
        await registerLazy(ToolNames.OMNI_RECALL_MEDIA_MEMORY, async () => {
          const { OmniRecallMediaMemoryTool } = await import(
            '../omni/recall-media-memory-tool.js'
          );
          return new OmniRecallMediaMemoryTool(this);
        });
      }
    }

    // Register monitor tool
    await registerLazy(ToolNames.MONITOR, async () => {
      const { MonitorTool } = await import('../tools/monitor.js');
      return new MonitorTool(this);
    });

    // apply any pending MCP
    // budget-event callback BEFORE `discoverAllTools` (legacy blocking
    // mode runs MCP discovery synchronously in there) and BEFORE the
    // post-`createToolRegistry` `startMcpDiscoveryInBackground` (default
    // mode). Either way the manager has its callback wired at the
    // moment the first discovery pass fires, so end-of-pass events
    // for that pass are routed through the SDK push channel.
    this.applyPendingMcpBudgetCallback(registry);

    if (!options?.skipDiscovery) {
      await registry.discoverAllTools();
    }
    this.debugLogger.debug(
      `ToolRegistry created: ${JSON.stringify(registry.getAllToolNames())} (${registry.getAllToolNames().length} tools)`,
    );
    return registry;
  }

  private applyPendingMcpBudgetCallback(registry: ToolRegistry): void {
    if (!this.pendingMcpBudgetCallback) return;
    const mgr = registry.getMcpClientManager();
    if (mgr && typeof mgr.setOnBudgetEvent === 'function') {
      mgr.setOnBudgetEvent(this.pendingMcpBudgetCallback);
    }
    // clear after consumption so a
    // subsequent `createToolRegistry` call (e.g. subagent override
    // via `createApprovalModeOverride` /
    // `buildSubagentContextOverride`) doesn't re-apply the parent
    // session's callback to a fresh manager. Subagent contexts run
    // their own MCP clients but should NOT push budget events
    // through the parent's ACP session — that would route subagent
    // telemetry to the wrong subscriber.
    //
    // Late-call setter (`setMcpBudgetEventCallback` after
    // `initialize()`) is unaffected: it dispatches directly to the
    // existing manager via the `if (this.toolRegistry)` branch,
    // not through `pendingMcpBudgetCallback`.
    this.pendingMcpBudgetCallback = undefined;
  }

  /**
   * register the MCP guardrail
   * push-event callback. Acceptable to call at any point in the
   * Config lifecycle — before, during, or after `initialize()`.
   *
   * Two paths:
   * - **Pre-init** (no `toolRegistry` yet): stash on
   *   `pendingMcpBudgetCallback`. `createToolRegistry` will apply it
   *   to the freshly-constructed manager and clear the stash (round
   *   6 fix). The stash is the ONLY way to reach a manager that
   *   doesn't exist yet.
   * - **Late** (`toolRegistry` already exists): dispatch directly to
   *   the existing manager. **DO NOT** also stash — that's the
   *   round-7 fix. Pre-fix, both paths assigned to
   *   `pendingMcpBudgetCallback` regardless, so a subsequent
   *   `createToolRegistry` (subagent override via
   *   `createApprovalModeOverride` /
   *   `buildSubagentContextOverride`) would re-apply the parent
   *   session's callback to the subagent's fresh manager — routing
   *   subagent telemetry through the wrong ACP session.
   *
   * `cb: undefined` clears the registration. `off`-mode managers
   * silently drop the callback (their state machine never runs).
   */
  setMcpBudgetEventCallback(
    cb: ((event: McpBudgetEvent) => void) | undefined,
  ): void {
    if (this.toolRegistry) {
      // Late-call path: apply directly. Do NOT stash — see comment
      // above for the subagent isolation rationale.
      const mgr = this.toolRegistry.getMcpClientManager?.();
      if (mgr && typeof mgr.setOnBudgetEvent === 'function') {
        mgr.setOnBudgetEvent(cb);
      }
      this.pendingMcpBudgetCallback = undefined;
      return;
    }
    // Pre-init path: stash for `createToolRegistry` to consume.
    this.pendingMcpBudgetCallback = cb;
  }

  private subSessionSpawner?: SubSessionSpawner;
  private subSessionWorkspaceResolver?: SubSessionWorkspaceResolver;

  private currentSessionScheduledTaskCreator?: CurrentSessionScheduledTaskCreator;

  /**
   * Wire the sub-session spawner used by the `create_sub_session` tool. Set by
   * the daemon/ACP session layer (which routes it to the bridge over
   * `extMethod`); left unset in interactive TUI / headless, where the tool is
   * therefore never registered. `undefined` clears it on session teardown.
   */
  setSubSessionSpawner(
    spawner: SubSessionSpawner | undefined,
    resolveWorkspace?: SubSessionWorkspaceResolver,
  ): void {
    this.subSessionSpawner = spawner;
    this.subSessionWorkspaceResolver = resolveWorkspace;
  }

  getSubSessionWorkspaceResolver(): SubSessionWorkspaceResolver | undefined {
    return this.subSessionWorkspaceResolver;
  }

  /** The injected sub-session spawner, or undefined outside daemon mode. */
  getSubSessionSpawner(): SubSessionSpawner | undefined {
    return this.subSessionSpawner;
  }

  setCurrentSessionScheduledTaskCreator(
    creator: CurrentSessionScheduledTaskCreator | undefined,
  ): void {
    this.currentSessionScheduledTaskCreator = creator;
  }

  getCurrentSessionScheduledTaskCreator():
    | CurrentSessionScheduledTaskCreator
    | undefined {
    return this.currentSessionScheduledTaskCreator;
  }
}

/**
 * Install the Session Workflow plan-revision write-through shims on a
 * prototype-wrapper Config (`Object.create(base)`).
 *
 * Plan-revision state is session-global and lives on the root Config. The
 * Config prototype methods assign `this.sessionWorkflowPlanRevision`, which
 * on a wrapper lands as an OWN property and shadows the base value — e.g. a
 * subagent's divergent todo_write clearing the approved revision only for
 * itself while the parent keeps rejecting Agent launches against a plan that
 * no longer exists. The shims forward set/clear to the wrapped Config (which
 * may itself be a write-through wrapper — the chain bottoms out at the root
 * Config); reads keep walking the prototype.
 *
 * Apply at EVERY wrapper builder — `createApprovalModeOverride` and the
 * AgentTool isolation-worktree wrapper (tools/agent/agent.ts),
 * `buildSubagentContextOverride` (subagents/subagent-manager.ts),
 * `InProcessBackend.createPerAgentConfig`, and the dir-scoped dispatch
 * wrappers + `createSchemaConfigOverride`
 * (agents/runtime/workflow-orchestrator.ts) — otherwise the un-shimmed
 * family silently diverges the session-global revision. A wrapper ABOVE a
 * shimmed one needs no shim of its own: the inner shim stays reachable
 * through the prototype chain.
 */
export function installSessionWorkflowRevisionWriteThrough(
  wrapper: Config,
  base: Config,
): void {
  // The shims intentionally mirror Config's TS-private field name through
  // the prototype method signatures; keep the any-cast local.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ov = wrapper as any;
  ov.setSessionWorkflowPlanRevision = (
    revision: Parameters<Config['setSessionWorkflowPlanRevision']>[0],
  ): void => {
    base.setSessionWorkflowPlanRevision(revision);
  };
  ov.clearSessionWorkflowPlanRevision = (): void => {
    base.clearSessionWorkflowPlanRevision();
  };
}
