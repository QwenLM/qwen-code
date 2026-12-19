/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export {
  TelemetryTarget,
  DEFAULT_TELEMETRY_TARGET,
  DEFAULT_OTLP_ENDPOINT,
  DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH,
  SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT,
  isValidSensitiveSpanAttributeMaxLength,
  MODEL_FAILURE_REASON_ATTRIBUTE,
  MODEL_FAILURE_REASONS,
  isModelFailureReason,
  sanitizeModelFailureReason,
} from './constants.js';
export {
  classifyModelFailureReason,
  type ModelFailureReasonContext,
} from './model-failure-reason.js';
export {
  initializeTelemetry,
  shutdownTelemetry,
  forceFlushMetrics,
  refreshSessionContext,
  isTelemetrySdkInitialized,
} from './sdk.js';
export {
  resolveTelemetrySettings,
  parseBooleanEnvFlag,
  parseTelemetryTargetValue,
  resolveUsageStatisticsEnabled,
  resolveExtensionTelemetryProxy,
} from './config.js';
export {
  logStartSession,
  logSessionEnd,
  logUserPrompt,
  logUserRetry,
  logToolCall,
  logApiRequest,
  logApiError,
  logApiCancel,
  logApiResponse,
  logFlashFallback,
  logGoalState,
  logSlashCommand,
  logConversationFinishedEvent,
  logKittySequenceOverflow,
  logChatCompression,
  logToolOutputTruncated,
  logExtensionEnable,
  logExtensionInstallEvent,
  logExtensionUninstall,
  logExtensionDisable,
  logExtensionUpdateEvent,
  logRipgrepFallback,
  logRipgrepRuntimeRecovery,
  logNextSpeakerCheck,
  logAuth,
  logSkillLaunch,
  recordSkillInvocation,
  logUserFeedback,
  logArenaSessionStarted,
  logArenaAgentCompleted,
  logArenaSessionEnded,
  logMemoryExtract,
  logMemoryDream,
  logMemoryRecall,
  logMemoryRecallDelivery,
  logMemorySearch,
  logMemoryMigration,
  logMemoryRecallModeTransition,
} from './loggers.js';
export type {
  SlashCommandEvent,
  ChatCompressionEvent,
  GoalStateEvent,
  GoalStateEventCause,
} from './types.js';
export {
  SlashCommandStatus,
  EndSessionEvent,
  UserPromptEvent,
  UserRetryEvent,
  ApiRequestEvent,
  ApiErrorEvent,
  ApiResponseEvent,
  ApiCancelEvent,
  FlashFallbackEvent,
  StartSessionEvent,
  ToolCallEvent,
  ConversationFinishedEvent,
  KittySequenceOverflowEvent,
  ToolOutputTruncatedEvent,
  RipgrepFallbackEvent,
  RipgrepRuntimeRecoveryEvent,
  NextSpeakerCheckEvent,
  AuthEvent,
  SkillLaunchEvent,
  UserFeedbackEvent,
  UserFeedbackRating,
  makeArenaSessionStartedEvent,
  makeArenaAgentCompletedEvent,
  makeArenaSessionEndedEvent,
  MemoryExtractEvent,
  MemoryDreamEvent,
  MemoryRecallEvent,
  MemoryRecallDeliveryEvent,
  MemorySearchEvent,
  MemoryMigrationEvent,
  MemoryRecallModeTransitionEvent,
} from './types.js';
export {
  makeSlashCommandEvent,
  makeChatCompressionEvent,
  makeGoalStateEvent,
  GOAL_STATE_EVENT_CAUSES,
} from './types.js';
export {
  goalStateEventFromSnapshot,
  isGoalStateEventCause,
} from './goal-events.js';
export type {
  ArenaSessionStartedEvent,
  ArenaAgentCompletedEvent,
  ArenaSessionEndedEvent,
  ArenaSessionEndedStatus,
  ArenaAgentCompletedStatus,
} from './types.js';
export type { TelemetryEvent } from './types.js';
export { SpanStatusCode, ValueType } from '@opentelemetry/api';
export { SemanticAttributes } from '@opentelemetry/semantic-conventions';
export * from './uiTelemetry.js';
export * from './api-activity-tracker.js';
export {
  // Core metrics functions
  recordToolCallMetrics,
  recordToolExecutionMetrics,
  recordTokenUsageMetrics,
  recordApiResponseMetrics,
  recordApiErrorMetrics,
  recordFileOperationMetric,
  recordInvalidChunk,
  recordContentRetry,
  recordContentRetryFailure,
  recordApiRetry,
  // Performance monitoring functions
  recordStartupPerformance,
  recordMemoryUsage,
  recordCpuUsage,
  recordToolQueueDepth,
  recordToolExecutionBreakdown,
  recordTokenEfficiency,
  recordApiRequestBreakdown,
  recordPerformanceScore,
  recordPerformanceRegression,
  recordBaselineComparison,
  isPerformanceMonitoringActive,
  // Arena metrics functions
  recordArenaSessionStartedMetrics,
  recordArenaAgentCompletedMetrics,
  recordArenaSessionEndedMetrics,
  recordGoalStateMetrics,
  // Auto-Memory metrics functions
  recordMemoryExtractMetrics,
  recordMemoryDreamMetrics,
  recordMemoryRecallMetrics,
  recordChannelMemoryRecallMetrics,
  recordMemoryRecallDeliveryMetrics,
  // Performance monitoring types
  PerformanceMetricType,
  MemoryMetricType,
  ToolExecutionPhase,
  ApiRequestPhase,
  FileOperation,
} from './metrics.js';
export { QwenLogger } from './qwen-logger/qwen-logger.js';
export { sanitizeHookName } from './sanitize.js';
export {
  startInteractionSpan,
  endInteractionSpan,
  withInteractionSpan,
  startLLMRequestSpan,
  endLLMRequestSpan,
  startToolSpan,
  setToolSpanApproval,
  endToolSpan,
  runInToolSpanContext,
  startToolExecutionSpan,
  endToolExecutionSpan,
  startToolBlockedOnUserSpan,
  endToolBlockedOnUserSpan,
  startHookSpan,
  endHookSpan,
  startSubagentSpan,
  endSubagentSpan,
  runInSubagentSpanContext,
  getActiveInteractionSpan,
  recordInteractionActivity,
  truncateSpanError,
} from './session-tracing.js';
export type {
  InteractionSpanConfig,
  StartInteractionOptions,
  StartLLMRequestSpanOptions,
  EndInteractionOptions,
  InteractionSpanResultStatus,
  LLMRequestMetadata,
  ModelFailureReason,
  ToolSpanMetadata,
  ToolFailureKind,
  ToolApprovalOutcome,
  ToolApprovalSource,
  ToolBlockedDecision,
  ToolBlockedSource,
  HookEvent,
  StartHookSpanOptions,
  HookSpanMetadata,
  SubagentInvocationKind,
  SubagentStatus,
  StartSubagentSpanOptions,
  SubagentSpanMetadata,
} from './session-tracing.js';
export type { TelemetryRuntimeConfig } from './runtime-config.js';
export {
  DAEMON_TRACEPARENT_META_KEY,
  DAEMON_TRACESTATE_META_KEY,
  addDaemonRequestAttribute,
  captureDaemonTelemetryContext,
  createDaemonBridgeTelemetry,
  emitDaemonLog,
  extractDaemonHttpTraceContext,
  extractDaemonTraceContext,
  extractInboundTraceId,
  hashDaemonWorkspace,
  injectDaemonTraceContext,
  recordDaemonError,
  recordDaemonHttpResponse,
  runWithDaemonTelemetryContext,
  withDaemonBridgeSpan,
  withDaemonRequestSpan,
  withDaemonSpan,
  type DaemonBridgeTelemetryMetrics,
  type DaemonRequestSpanOptions,
} from './daemon-tracing.js';
export {
  initializeDaemonMetrics,
  registerDaemonGaugeCallbacks,
  recordDaemonHttpRequest,
  recordDaemonSessionLifecycle,
  recordDaemonChannelLifecycle,
  recordDaemonPromptQueueWait,
  recordDaemonPromptDuration,
  recordDaemonBridgeError,
  recordDaemonCancel,
  recordDaemonPipeMessage,
} from './daemon-metrics.js';
export type {
  DaemonGaugeCallbacks,
  DaemonPipeDirection,
} from './daemon-metrics.js';
export {
  subscribeModelRouteHealth,
  hasModelRouteHealthListeners,
  emitModelRouteHealthEvent,
  extractSanitizedEndpointHost,
  resolveModelRouteKey,
  isModelRouteHealthStatus,
  parseProviderModelHealthEntry,
  parseProviderModelHealthPayload,
  type ModelRouteHealthSource,
  type ModelRouteHealthStatus,
  type ModelRouteHealthError,
  type ModelRouteHealthMetrics,
  type ModelRouteHealthEvent,
  type ProviderModelHealthReport,
  type ModelRouteHealthListener,
} from './model-route-health.js';
export {
  startEventLoopLagMonitor,
  type EventLoopLagMonitor,
  type EventLoopLagMonitorOptions,
  type EventLoopLagSnapshot,
} from './event-loop-lag.js';
export {
  registerDaemonEventLoopLagGauge,
  registerAcpEventLoopLagGauge,
} from './event-loop-lag-metrics.js';
export {
  addAgentInputMessageAttributes,
  addAgentOutputMessageAttributes,
  AgentOutputMessageCapture,
  addUserPromptAttributes,
  addSystemPromptAttributes,
  addToolSchemaAttributes,
  addModelOutputAttributes,
  addToolInputAttributes,
  addToolResultAttributes,
  addToolArgumentsAttributes,
  addToolCallResultAttributes,
  areSensitiveSpanAttributesEnabled,
  truncateContent,
} from './detailed-span-attributes.js';
export {
  getTraceContext,
  formatTraceparent,
  getInternalTracePropagationHeaders,
} from './trace-context.js';
export type { TraceContext } from './trace-context.js';
