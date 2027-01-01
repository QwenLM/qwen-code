/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export {
  extractServerTimestamp,
  normalizeDaemonEvent,
  getSessionUpdatePayload,
} from './normalizer.js';
export {
  createDaemonToolPreview,
  createDaemonToolResultPreview,
} from './toolPreview.js';
export {
  appendLocalUserTranscriptMessage,
  createDaemonTranscriptState,
  estimateDaemonTranscriptBlockBytes,
  formatBlockTimestamp,
  findDaemonRewindUserBlock,
  isDaemonRewindUserBlock,
  isSubagentChildBlock,
  isTaskExecutionMode,
  isTrimmedPermissionBlockId,
  isTrimmedToolBlockId,
  rebuildDaemonTranscriptBlockIndex,
  reduceDaemonTranscriptEvents,
  selectApprovalMode,
  selectCurrentTool,
  selectLastFollowupSuggestion,
  selectPendingPermissionBlocks,
  selectSubagentChildBlocks,
  selectToolProgress,
  selectTranscriptBlocks,
  selectTranscriptBlocksOrderedByEventId,
  selectUnrecognizedDiagnostics,
  UNRECOGNIZED_DIAGNOSTICS_LIMIT,
  updateLocalUserTranscriptMessage,
} from './transcript.js';
export { createDaemonTranscriptStore } from './store.js';
export { DAEMON_GOAL_STATUS_SENTINEL_PREFIX } from './sentinels.js';
export {
  daemonUiEventToTerminalText,
  transcriptBlockToTerminalText,
} from './terminal.js';
export {
  daemonBlockToHtml,
  daemonBlockToMarkdown,
  daemonBlockToPlainText,
  daemonToolPreviewToMarkdown,
} from './render.js';
export type { DaemonHtmlRenderOptions, DaemonRenderOptions } from './render.js';
export {
  DAEMON_UI_CONFORMANCE_FIXTURES,
  runAdapterConformanceSuite,
} from './conformance.js';
export type {
  ConformanceFailure,
  ConformanceSuiteResult,
  DaemonUiAdapterUnderTest,
  DaemonUiConformanceFixture,
  RunConformanceOptions,
} from './conformance.js';
export {
  extractContentPart,
  extractToolPhaseBreakdown,
  extractTranscriptTiming,
  getOutputText,
  isSensitiveKey as isDaemonUiSensitiveKey,
  normalizeTranscriptTraceId,
  redactSensitiveFields as redactDaemonUiSensitiveFields,
  sanitizeTerminalText,
  stringifyJson,
  stripOscSequences,
} from './utils.js';
export {
  DAEMON_PLAN_TOOL_CALL_ID,
  DAEMON_UI_DEBUG_REASONS,
  DAEMON_UI_UNRECOGNIZED_DIAGNOSTIC_REASONS,
  isUnrecognizedDiagnosticReason,
} from './types.js';
export type { DaemonUiContentPart } from './utils.js';
export type {
  DaemonLoopStop,
  DaemonShellTranscriptBlock,
  DaemonTranscriptTimingMeta,
  DaemonTranscriptToolPhaseBreakdown,
  DaemonUserShellStatus,
  DaemonUserShellTranscriptBlock,
  DaemonPermissionTranscriptBlock,
  DaemonStatusTranscriptBlock,
  DaemonInputAnnotation,
  DaemonInputReference,
  DaemonInputReferenceAnnotation,
  DaemonInputSourceAnnotation,
  DaemonResourceLink,
  DaemonTextTranscriptBlock,
  DaemonTextDeltaMeta,
  DaemonToolPreview,
  DaemonToolResultPreview,
  DaemonTodoListPreview,
  DaemonTranscriptTodoItem,
  DaemonToolTranscriptBlock,
  DaemonTranscriptBlock,
  DaemonTranscriptBlockChangeSummary,
  DaemonTranscriptBlockKind,
  DaemonTranscriptQuestion,
  DaemonTranscriptQuestionOption,
  DaemonTranscriptReducerOptions,
  DaemonTranscriptSidechannelState,
  DaemonTranscriptState,
  DaemonTranscriptStore,
  DaemonTranscriptTruncationDetail,
  DaemonTurnUsage,
  DaemonUnrecognizedDiagnostic,
  DaemonUnrecognizedDiagnosticReason,
  // Chat-stream events
  DaemonUiAssistantDoneEvent,
  DaemonUiDebugReason,
  DaemonUiErrorEvent,
  DaemonUiEvent,
  DaemonUiEventBase,
  DaemonUiEventType,
  DaemonUiModelChangedEvent,
  DaemonUiPermissionOption,
  DaemonUiPermissionRequestEvent,
  DaemonUiPermissionResolvedEvent,
  DaemonUiSessionActions,
  DaemonUiShellOutputEvent,
  DaemonUiStatusEvent,
  DaemonUiTextEvent,
  DaemonUiUserResourceLinkEvent,
  DaemonUiUserShellResultEvent,
  DaemonUiToolUpdateEvent,
  DaemonUiToolProvenance,
  // Session-meta events
  DaemonUiSessionMetadataChangedEvent,
  DaemonUiSessionSourceChangedEvent,
  DaemonUiSessionSwarmUpdatedEvent,
  DaemonUiSessionSubSessionTaskChangedEvent,
  DaemonUiSessionApprovalModeChangedEvent,
  DaemonUiSessionAvailableCommandsEvent,
  DaemonUiStateResyncRequiredEvent,
  DaemonUiReplayCompleteEvent,
  DaemonUiPromptCancelledEvent,
  // Daemon assist push (server-side ghost-text suggestion)
  DaemonUiFollowupSuggestionEvent,
  // Workspace events
  DaemonUiWorkspaceMemoryChangedEvent,
  DaemonUiWorkspaceAgentChangedEvent,
  DaemonUiWorkspaceToolToggledEvent,
  DaemonUiWorkspaceSettingsChangedEvent,
  DaemonUiTrustChangeRequestedEvent,
  DaemonUiWorkspaceInitializedEvent,
  DaemonUiGithubSetupCompletedEvent,
  DaemonUiMcpBudgetWarningEvent,
  DaemonUiMcpChildRefusedEvent,
  DaemonUiMcpServerRestartedEvent,
  DaemonUiMcpServerRestartRefusedEvent,
  DaemonUiMcpServerChangedEvent,
  // Auth device-flow events
  DaemonUiAuthDeviceFlowEvent,
  DaemonUiAuthDeviceFlowStartedEvent,
  DaemonUiAuthDeviceFlowThrottledEvent,
  DaemonUiAuthDeviceFlowAuthorizedEvent,
  DaemonUiAuthDeviceFlowFailedEvent,
  DaemonUiAuthDeviceFlowCancelledEvent,
  NormalizeDaemonEventOptions,
} from './types.js';

export {
  parseHookLifecycle,
  extractHookLifecycle,
  createHookLifecycleState,
  reduceHookLifecycle,
  summarizeHookExecutions,
} from './hook-lifecycle.js';
export type {
  HookLifecycleOutcome,
  HookLifecycleSource,
  HookLifecycleBase,
  HookLifecycleEvent,
  HookExecutionEntry,
  HookLifecycleState,
  HookLifecycleSummary,
  HookTurnPage,
} from './hook-lifecycle.js';

export {
  createExecutionLifecycleState,
  extractExecutionLifecycle,
  reduceExecutionLifecycle,
} from './execution-lifecycle.js';
export type {
  DaemonExecutionLifecycle,
  ExecutionLifecycleEntry,
  ExecutionLifecycleState,
} from './execution-lifecycle.js';

export {
  createToolLifecycleState,
  extractToolLifecycle,
  reduceToolLifecycle,
} from './tool-lifecycle.js';
export type {
  DaemonToolLifecycle,
  ToolLifecycleEntry,
  ToolLifecycleState,
} from './tool-lifecycle.js';
