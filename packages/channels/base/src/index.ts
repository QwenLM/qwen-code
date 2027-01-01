export {
  getGlobalQwenDir,
  getWorkspaceScopeDirName,
  resolvePath,
} from './paths.js';
export {
  appendChannelEvent,
  channelEventFilePath,
  channelEventScopeDir,
  CHANNEL_EVENT_MAX_READ,
  CHANNEL_EVENT_TYPES,
  readChannelEvents,
} from './channel-events.js';
export type { ChannelEventQuery, ChannelEventType } from './channel-events.js';
export {
  PollingChannelBase,
  MIN_POLL_INTERVAL_MS,
  MAX_POLL_INTERVAL_MS,
} from './PollingChannelBase.js';
export { ACP_EVENT_LOOP_STALL_RESTART_MS, AcpBridge } from './AcpBridge.js';
export {
  ACP_PRIVATE_PARENT_CAPABILITY_ENV,
  ACP_PRIVATE_PARENT_CAPABILITY_META_KEY,
  CHANNEL_ATTENDANCE_META_KEY,
  CHANNEL_BTW_METHOD,
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_PROMPT_DISPLAY_TEXT_META_KEY,
  CHANNEL_TASK_OUTPUT_META_KEY,
  CHANNEL_TASK_RESULT_META_KEY,
  CHANNEL_TASK_RESULT_PARTIAL_META_KEY,
  CHANNEL_TURN_NOTICE_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
  MID_TURN_DRAIN_BATCH,
  MID_TURN_QUEUE_MAX_CHARS,
  MID_TURN_QUEUE_MAX_MESSAGES,
  parseChannelWorkflowOrigin,
} from './ChannelAgentBridge.js';
export type {
  AvailableCommand,
  BackgroundResponseContext,
  BridgeSessionInfo,
  ChannelBtwResult,
  ChannelAgentBridge,
  ChannelAttendance,
  ChannelInputSource,
  ChannelLoopToolCreateInput,
  ChannelLoopToolHandler,
  ChannelLoopToolResult,
  ChannelToolContext,
  ChannelToolDefinition,
  ChannelWorkflowOrigin,
  PermissionRequestEvent,
  PermissionResolvedEvent,
  SessionDiedEvent,
  ToolCallEvent,
} from './ChannelAgentBridge.js';
export {
  CHANNEL_PROMPT_AUTHORIZATION_META_KEY,
  CHANNEL_PROMPT_META_KEY,
} from './ChannelAgentBridge.js';
export type { AcpBridgeOptions } from './AcpBridge.js';
export { DaemonChannelBridge } from './DaemonChannelBridge.js';
export type {
  DaemonChannelBridgeOptions,
  DaemonChannelLoopMcpHost,
  DaemonChannelEvent,
  DaemonChannelSessionClient,
  DaemonChannelSessionFactory,
  DaemonChannelSessionFactoryRequest,
  DaemonPromptCompleteEvent,
  DaemonPermissionRequestEvent,
  DaemonPermissionResolvedEvent,
} from './DaemonChannelBridge.js';
export { ChannelBase, CLEAR_CANCEL_TIMEOUT_MS } from './ChannelBase.js';
export { CHANNEL_TOOL_CALL_CAP_CODE } from './channel-tool-call-cap.js';
export {
  CHANNEL_PROACTIVE_DELIVERY_ERROR_CODE,
  ChannelProactiveDeliveryError,
  ChannelProactiveDeliverySizeError,
  isChannelProactiveDeliveryError,
} from './ChannelProactiveDeliveryError.js';
export type { ChannelProactiveDeliveryDisposition } from './ChannelProactiveDeliveryError.js';
export {
  BoundSessionGoneError,
  BoundSessionQueueFullError,
  BoundSessionUnavailableError,
} from './bound-session-delivery.js';
export {
  BOUND_ACTION_TEMPLATE_MAX_CODE_POINTS,
  BOUND_ACTION_VARIABLE_MAX_CODE_POINTS,
  BOUND_EVENT_PLATFORMS,
  BOUND_PROMPT_BODY_MAX_CODE_POINTS,
  DEFAULT_BOUND_ROLE_GUIDANCE,
  DEFAULT_BOUND_ROLE_GUIDANCE_BY_LANGUAGE,
  boundActionTemplateEntries,
  buildBoundEventPrompt,
  isBoundActionKey,
  renderBoundActionTemplate,
  resolveBoundActionTemplate,
  validateBoundActionEntries,
} from './bound-session-prompt.js';
export type {
  BoundActionKeyVocabulary,
  BoundActionTemplateSource,
  BoundActionValues,
  BoundEventPlatform,
  BoundEventPromptParts,
  BoundPromptLanguage,
} from './bound-session-prompt.js';
export type {
  ChannelBaseOptions,
  ChannelMemoryRecallCacheStatus,
  ChannelMemoryRecallObservation,
  ChannelMemoryRecallResult,
  ChannelLoopController,
} from './ChannelBase.js';
export { ChannelLoopScheduler } from './ChannelLoopScheduler.js';
export {
  CHANNEL_LOOP_MCP_SERVER_NAME,
  CHANNEL_LOOP_UNAVAILABLE_NOTICE_PREFIX,
} from './ChannelLoopTools.js';
export type {
  ChannelLoopSchedulerOptions,
  ChannelLoopRunner,
} from './ChannelLoopScheduler.js';
export {
  buildChannelWebhookPrompt,
  resolveChannelWebhookTarget,
} from './ChannelWebhookTask.js';
export type {
  ChannelWebhookConfig,
  ChannelWebhookRunOptions,
  ChannelWebhookSourceConfig,
  ChannelWebhookTargetConfig,
  ChannelWebhookTask,
} from './ChannelWebhookTask.js';
export { ChannelLoopStore } from './ChannelLoopStore.js';
export type {
  ChannelLoop,
  ChannelLoopInput,
  ChannelLoopPatch,
  ChannelLoopStatus,
  ChannelLoopStoreOptions,
} from './ChannelLoopStore.js';
export {
  formatChannelRecommendedLabel,
  stripTrailingRecommendedMarkers,
} from './recommended-label.js';
export { resolvePrivatePolicy } from './private-policy.js';
export { PairingStore } from './PairingStore.js';
export type {
  CreatePairingRequestResult,
  PairingRequest,
  PairingSubject,
} from './PairingStore.js';
export { GroupGate, lowercaseGroupAllowedUsers } from './GroupGate.js';
export type { GroupCheckResult } from './GroupGate.js';
export { DmGate } from './DmGate.js';
export type { DmCheckResult } from './DmGate.js';
export { SenderGate } from './SenderGate.js';
export type { SenderCheckResult } from './SenderGate.js';
export { SessionRouter } from './SessionRouter.js';
export {
  singleScopeRoutingKey,
  unwrapMessageRoutingKey,
  wrapMessageRoutingKey,
} from './SessionRouter.js';
export {
  sanitizeSenderName,
  sanitizePromptText,
  sanitizeDisplayText,
  sanitizeLogText,
  truncateCodePoints,
  truncateUtf16Units,
} from './sanitize.js';
export { isTerminalTaskLifecycleType, PR_BINDING_ROLES } from './types.js';
export {
  CHANNEL_OUTPUT_MODE_FIELD,
  DEFAULT_CHANNEL_OUTPUT_MODE,
  parseChannelOutputMode,
} from './output-mode.js';
export { ChannelOutputTurn } from './output-turn.js';
export type { ChannelOutputDecision } from './output-turn.js';
export { BackgroundOutputCoordinator } from './background-output-coordinator.js';
export type {
  BackgroundOutputDelivery,
  BackgroundOutputPacket,
  BackgroundOutputTarget,
  BackgroundOutputCoordinatorOptions,
} from './background-output-coordinator.js';
export type {
  Attachment,
  ChannelBoundSessions,
  ChannelConfig,
  ChannelConfigEnumFieldDescriptor,
  ChannelConfigFieldDescriptor,
  ChannelConfigFieldKind,
  ChannelConfigFieldOption,
  ChannelConfigNestedFieldDescriptor,
  ChannelConfigNumberFieldDescriptor,
  ChannelConfigObjectFieldDescriptor,
  ChannelConfigPlainValueFieldDescriptor,
  ChannelConfigValueFieldDescriptor,
  ChannelIdentityConfig,
  ChannelManagementDescriptor,
  ChannelMemoryIntentClassifier,
  ChannelMemoryIntentClassifierResult,
  ChannelMemoryScopeConfig,
  ChannelMemoryScopeMode,
  ChannelOutputMode,
  ChannelOutputSegmentContext,
  ChannelOutputSegmentEndReason,
  ChannelPermissionDecision,
  ChannelPermissionRequestContext,
  ChannelPlugin,
  ChannelPromptOwner,
  ChannelProactiveTarget,
  ChannelQrLoginDescriptor,
  ChannelQrLoginHandlers,
  ChannelResponseOutcome,
  ChannelRuntimeIdentity,
  ChannelRuntimeMemoryScope,
  ChannelTaskCancellationReason,
  ChannelTaskLifecycleBase,
  ChannelTaskLifecycleEvent,
  ChannelType,
  ChannelUserInputRequestContext,
  ChannelUserInputResponse,
  ChannelUserQuestion,
  DispatchMode,
  DmPolicy,
  Envelope,
  GroupConfig,
  GroupPolicy,
  PrBindingEntry,
  PrBindingRole,
  PrBindingsSnapshot,
  PrBindingSummary,
  PrivatePolicy,
  GroupSenderPolicy,
  ObservedChannelIdentity,
  ObservedChannelContactObservation,
  ObservedChannelContact,
  ObservedChannelRelatedContact,
  ObservedChannelTopic,
  ObservedChannelGroup,
  ObservedChannelContactGraph,
  SanitizedToolCallEvent,
  SenderPolicy,
  SessionScope,
  SessionTarget,
  UserInputPresentationResult,
  UserInputSettlementReason,
} from './types.js';
export { matchMessageRoute } from './message-routes.js';
export type { MatchedMessageRoute } from './message-routes.js';
export type {
  ManagedChannelAdapter,
  ManagedChannelCapabilities,
  ManagedChannelPolicy,
  ManagedChannelCredential,
  ManagedInboundEvent,
  ManagedClaimedDelivery,
  ManagedReceipt,
  ManagedChannelControlPlane,
} from './managed-channel.js';
export type {
  ManagedChannelAdapterContext,
  ManagedChannelRuntime,
} from './types.js';
export {
  MANAGED_OUTBOUND_LIMIT,
  validManagedReceipt,
  CHANNEL_INBOUND_TRUNCATION_NOTICE,
  fitInboundText,
} from './managed-channel.js';
// Only the surface the provider packages actually consume is re-exported here; the
// driver's internal classifiers, batch/drop bounds and structural record types stay
// module-local so the barrel does not carry API no caller reads.
export {
  ManagedLedgerStore,
  acquireManagedChannelLock,
  countUnsettledManagedOutbound,
  isManagedLegacyLedgerShape,
  managedChannelEntryDir,
} from './managed-ledger-store.js';
export {
  MANAGED_INSTANCE_REFUSAL_DROP_LIMIT,
  MANAGED_INSTANCE_SCOPED_REFUSALS,
  MANAGED_MAX_POLL_INTERVAL,
  MANAGED_MIN_POLL_INTERVAL,
  MANAGED_PENDING_LIMIT,
  MANAGED_RECENT_LIMIT,
  ManagedChannelDriver,
  isManagedDeterministicInboundRefusal,
  isManagedRegistrationRefusal,
  isManagedSenderAllowed,
  isValidManagedCredential,
  managedPersistErrorText,
  managedSettledDeliveryState,
  resolveManagedPollInterval,
  resolveManagedPrivatePolicy,
} from './managed-channel-driver.js';
