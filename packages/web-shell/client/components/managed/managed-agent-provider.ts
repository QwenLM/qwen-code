import type {
  ManagedExtensionManifest,
  ManagedExtensionPin,
  ManagedExtensionCatalog,
  ManagedExtensionPackageOperation,
  ManagedExtensionSettings,
  ManagedExtensionSnapshot,
  ManagedExtensionSelection,
  ManagedExtensionImportMetadata,
  ManagedExtensionInspection,
  ManagedRuntimeSkillCandidates,
  ManagedRuntimeSkillSnapshot,
  ManagedRuntimeSkillImport,
  ManagedRuntimeSkillOwner,
} from './managed-extension-types';
import type {
  DaemonGitHubPullRequestFiles,
  DaemonGitHubPullRequestList,
  DaemonGitHubPullRequestsQuery,
  DaemonSessionPrInfo,
  DaemonSessionRetryStatus,
} from '@qwen-code/sdk/daemon';
import type { components } from './generated/managed-agent-api';
import type { GitScope, WorkspaceGitReadClient } from './managed-workspace-git';
import type {
  DirectoryListResult,
  PersonalWorkspaceRecord,
  WorkerGatewayNode,
} from './compute-nodes/worker-gateway-client';
import type {
  ManagedMcpManagementCommand,
  ManagedMcpManagementSnapshot,
} from './managed-mcp-management-types';
import type {
  ManagedToolResultReader,
  ManagedWorkspaceArtifactReader,
} from './managed-tool-result-types';
import type { ManagedComponentTimingsReader } from './managed-component-timings-types';
import type { ManagedTurnTimelineSnapshot } from './managed-usage-timeline-types';
import type { ManagedDeliverablesProvider } from './managed-deliverables-types';
import type { ManagedSessionImportsProvider } from './managed-session-import-types';
import { isInternalPromptId } from '@qwen-code/qwen-code-core/utils/internalPromptIds.js';
import type { ManagedStatusProvider } from './status/managed-status-types';
export type { ManagedStatusProvider } from './status/managed-status-types';
export type ManagedAgentSessionPhase =
  | 'created'
  | 'admitted'
  | 'runtime_starting'
  | 'agent_running'
  | 'waiting_runtime'
  | 'tool_running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled';

export function isManagedSessionRunning(
  phase: ManagedAgentSessionPhase,
): boolean {
  return !['created', 'completed', 'failed', 'cancelled'].includes(phase);
}

export type ManagedAgentRuntimeState =
  | 'unknown'
  | 'starting'
  | 'ready'
  | 'failed';

export interface ManagedPermissionRules {
  readonly allow: readonly string[];
  readonly ask: readonly string[];
  readonly deny: readonly string[];
}

export type ManagedApprovalMode = 'default' | 'auto-edit' | 'auto' | 'yolo';
export type ManagedInputBlock = components['schemas']['InputBlock'];
export type ManagedSessionSkills =
  components['schemas']['WebShellSessionSkills'];
export type ManagedSessionMcp = components['schemas']['PublicMcpCatalog'];
export type ManagedSessionHooks = components['schemas']['PublicHookCatalog'];
export type ManagedWorkspaceFileLocator =
  | { sessionId: string; workspaceId?: never; cwdRelative?: never }
  | { sessionId?: never; workspaceId: string; cwdRelative: string };

export type ManagedWorkspaceFileQueryRequest = ManagedWorkspaceFileLocator &
  Omit<
    components['schemas']['WebShellWorkspaceFileQueryRequest'],
    'sessionId' | 'workspaceId' | 'cwdRelative'
  >;

export type ManagedWorkspaceFileReadRequest = ManagedWorkspaceFileLocator &
  Omit<
    components['schemas']['WebShellWorkspaceFileReadRequest'],
    'sessionId' | 'workspaceId' | 'cwdRelative'
  >;

export type ManagedWorkspaceFileSaveRequest = ManagedWorkspaceFileLocator &
  Omit<
    components['schemas']['WebShellWorkspaceFileSaveRequest'],
    'sessionId' | 'workspaceId' | 'cwdRelative'
  >;

export type ManagedWorkspaceFileUploadRequest = ManagedWorkspaceFileLocator & {
  path: string;
  expectedScopeRevision: string;
  uploadId: string;
};

export interface ManagedAgentTerminalTicket {
  ticket: string;
  expiresInSeconds: number;
}

export interface ManagedAgentTerminalProvider {
  ticket(
    sessionId: string,
    terminalId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedAgentTerminalTicket>;
  webSocketUrl(sessionId: string, terminalId: string): string;
}

export function isManagedApprovalMode(
  value: unknown,
): value is ManagedApprovalMode {
  return (
    value === 'default' ||
    value === 'auto-edit' ||
    value === 'auto' ||
    value === 'yolo'
  );
}

export function isManagedInitialApprovalMode(
  value: unknown,
): value is Exclude<ManagedApprovalMode, 'auto'> {
  return isManagedApprovalMode(value) && value !== 'auto';
}

export function managedPermissionRulesEqual(
  left: ManagedPermissionRules | undefined,
  right: ManagedPermissionRules | undefined,
): boolean {
  return (['allow', 'ask', 'deny'] as const).every((kind) => {
    const a = left?.[kind] ?? [];
    const b = right?.[kind] ?? [];
    return a.length === b.length && a.every((rule, index) => rule === b[index]);
  });
}

export type ManagedSessionSkill = components['schemas']['SessionCreationSkill'];
export type ManagedDiagnosticContextUsage =
  components['schemas']['ManagedDiagnosticContextUsage'];
export type ManagedDiagnosticActivityStats =
  components['schemas']['ManagedDiagnosticActivityStats'];
export type ManagedDiagnosticStats =
  components['schemas']['ManagedDiagnosticStats'];
export type ManagedDiagnosticResources =
  components['schemas']['ManagedDiagnosticResources'];
export type ManagedDiagnosticAgentTrace =
  components['schemas']['ManagedDiagnosticAgentTrace'];
export type ManagedTurnPhaseTimings =
  components['schemas']['ManagedTurnPhaseTimings'];
export type ManagedToolPhaseTimings =
  components['schemas']['ManagedToolPhaseTimings'];
export type ManagedDiagnosticTurnTimingItem =
  components['schemas']['ManagedDiagnosticTurnTimingItem'];
export type ManagedDiagnosticTurnTimingsPage =
  components['schemas']['ManagedDiagnosticTurnTimingsPage'];
export type ManagedDiagnosticToolActivity =
  components['schemas']['ManagedActivityInvocation'];
export type ManagedDiagnosticTurnTimingsQuery = ManagedAgentRequestOptions & {
  turnIds?: readonly string[];
  cursor?: string;
  limit?: number;
};

/**
 * Thrown by a {@link ManagedDiagnosticsProvider} when a diagnostic envelope's
 * schema version or sessionId does not match the requested session.
 */
export const MANAGED_DIAGNOSTICS_IDENTITY_MISMATCH =
  'Managed diagnostics identity mismatch';

export interface ManagedModelTelemetryAttempt {
  readonly v: 1;
  readonly executionId: string;
  readonly sessionId: string;
  readonly promptId?: string;
  readonly source: 'main' | 'compression' | 'hook' | 'subagent' | 'other';
  readonly subagentName?: string;
  readonly model: string;
  readonly modelKey?: string;
  readonly startedAt: number;
  readonly at: number;
  readonly durationMs: number;
  readonly ttftMs?: number;
  readonly generationMs?: number;
  readonly firstVisibleOffsetMs?: number;
  readonly timingExcluded?: boolean;
  readonly outcome: 'success' | 'error' | 'cancelled' | 'interrupted';
  readonly attempt?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly candidatesTokens?: number;
  readonly cachedTokens?: number;
  readonly thoughtsTokens?: number;
  readonly errorStatusCode?: number;
  readonly errorType?: string;
  readonly failureReason?: string;
}

export function isInternalTelemetryPromptId(promptId: unknown): boolean {
  return typeof promptId === 'string' && isInternalPromptId(promptId);
}

export interface ManagedSessionModelTelemetry {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly recordCount: number;
  readonly truncated: boolean;
  readonly attempts: readonly ManagedModelTelemetryAttempt[];
  readonly timingSamplesByModel: Readonly<
    Record<
      string,
      ReadonlyArray<{
        readonly at: number;
        readonly ttftMs: number;
        readonly generationMs: number;
        readonly outputTokens: number;
        readonly source?: string;
      }>
    >
  >;
  readonly timingSamplesTruncated: boolean;
  readonly failuresByModel: Readonly<
    Record<
      string,
      {
        readonly byKind: Readonly<Record<string, number>>;
        readonly recent: ReadonlyArray<{
          readonly executionId?: string;
          readonly at: number;
          readonly kind: string;
          readonly source?: string;
        }>;
      }
    >
  >;
  readonly usageHistory: import('../artifacts/tokenUsageTotals').SessionUsageHistory;
}

export interface ManagedDiagnosticsProvider {
  getActivityStatistics?(
    sessionId: string,
    options: ManagedAgentRequestOptions & { includeChildren?: boolean },
  ): Promise<ManagedDiagnosticActivityStats>;
  listActivity?(
    sessionId: string,
    options: ManagedAgentRequestOptions & {
      kind: 'tools' | 'files' | 'skills';
      cursor?: string;
      limit?: number;
    },
  ): Promise<components['schemas']['ManagedDiagnosticActivityPage']>;
  listTurnTimings?(
    sessionId: string,
    options?: ManagedDiagnosticTurnTimingsQuery,
  ): Promise<ManagedDiagnosticTurnTimingsPage>;
  getContextUsage(
    sessionId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedDiagnosticContextUsage>;
  getStatistics(
    sessionId: string,
    options: ManagedAgentRequestOptions & { includeChildren?: boolean },
  ): Promise<ManagedDiagnosticStats>;
  getResources(
    sessionId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedDiagnosticResources>;
  listAgentTrace(
    sessionId: string,
    options: ManagedAgentRequestOptions & { cursor?: string; limit?: number },
  ): Promise<ManagedDiagnosticAgentTrace>;
  getComponentTimings?: ManagedComponentTimingsReader;
  getTurnTimeline?(
    sessionId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedTurnTimelineSnapshot>;
  getModelTelemetry?(
    sessionId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedSessionModelTelemetry | undefined>;
}
export type ManagedSessionRecovery = components['schemas']['SessionRecovery'];
export type ManagedExternalReattachResult =
  components['schemas']['ExternalReattachResult'];
export type ManagedTurnCancelOperation =
  components['schemas']['WebShellCommandOperation'];

export interface ManagedModelPreset {
  agentId: string;
  label: string;
  modelId?: string;
}

export type ManagedReasoningEffort =
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

const MANAGED_REASONING_EFFORTS = new Set<string>([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

export function isManagedReasoningEffort(
  value: unknown,
): value is ManagedReasoningEffort {
  return typeof value === 'string' && MANAGED_REASONING_EFFORTS.has(value);
}

/** What can be selected for a model: a tier, or `none` to turn thinking off. */
export type ManagedReasoningSelection = ManagedReasoningEffort | 'none';

export interface ManagedModelOption {
  modelId: string;
  label: string;
  contextWindowSize?: number;
  reasoningEfforts?: ManagedReasoningEffort[];
  /** Present when the host declared how thinking is controlled. */
  reasoning?: {
    canDisable: boolean;
    toggleOnly: boolean;
    defaultEffort?: ManagedReasoningEffort;
  };
}

export interface ManagedSessionOptions {
  approvalMode: ManagedApprovalMode;
  availableApprovalModes: ManagedApprovalMode[];
  planModeSupported?: boolean;
  inputAttachments?: boolean;
  skillsSupported?: boolean;
  modelSelectionSupported?: boolean;
  reasoningEffortSupported?: boolean;
  models?: ManagedModelOption[];
  sessionImportSupported?: boolean;
}

export interface ManagedSessionApproval extends ManagedSessionOptions {
  approvalRevision: number;
  supported: boolean;
  planMode?: boolean;
  liveSupported?: boolean;
  permissionRulesSupported?: boolean;
  permissionRules?: ManagedPermissionRules;
}

export interface ManagedApprovalChangeResult {
  sessionId: string;
  approvalMode: ManagedApprovalMode;
  approvalRevision: number;
  replayed: boolean;
  planMode?: boolean;
  permissionRules?: ManagedPermissionRules;
}

export interface ManagedModelContext {
  modelId: string;
  inputTokens?: number;
  contextWindowSize?: number;
  observedAt: number;
}

export interface ManagedModelSelection {
  modelId?: string;
  revision: number;
  reasoningEffort?: ManagedReasoningSelection;
}

export type ManagedModelDefault =
  components['schemas']['WebShellModelPreference'];
export type ManagedModelPreferencesSnapshot =
  components['schemas']['WebShellModelPreferences'];
export type ManagedModelPreferencesListener = (
  snapshot?: ManagedModelPreferencesSnapshot,
  workspaceId?: string,
) => void;

export function isUnsupportedModelPreferencesError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('status' in error)) {
    return false;
  }
  const { status, code } = error as { status?: unknown; code?: unknown };
  if (status === 405 || status === 501) return true;
  if (status !== 404) return false;
  return code === undefined || code === 'not_found' || code === 'http_404';
}

export interface ManagedSessionModels {
  models: ManagedModelOption[];
  modelSelection: ManagedModelSelection;
  supported: boolean;
  reasoningEffortSupported?: boolean;
}

export interface ManagedModelChangeResult {
  sessionId: string;
  modelSelection: ManagedModelSelection;
  replayed: boolean;
}

export type ManagedLifecycleKind = 'close' | 'archive' | 'delete';
export type ManagedLifecycleAction =
  | ManagedLifecycleKind
  | 'unarchive'
  | 'close_archive';
export type ManagedLifecycleOperation =
  components['schemas']['WebShellCommandOperation'];

export interface ManagedLifecycleDisplayInput {
  readonly action?: ManagedLifecycleAction;
  readonly status: string;
  readonly kind?: ManagedLifecycleKind | 'unarchive';
  readonly canConfirm?: boolean;
}

const TRANSITION_LIFECYCLE_OPERATION_STATUSES = new Set([
  'submitting',
  'pending',
  'running',
  'recovery_blocked',
  'unconfirmed',
]);

export function canRetryManagedLifecycleOperation(
  session: Pick<ManagedAgentSessionSummary, 'capabilities'> | undefined,
  state: Pick<ManagedLifecycleDisplayInput, 'kind'>,
): boolean {
  if (!session) return false;
  switch (state.kind) {
    case 'close':
      return Boolean(session.capabilities.sessionClose);
    case 'delete':
      return Boolean(session.capabilities.sessionDelete);
    case 'archive':
      return Boolean(session.capabilities.sessionArchive);
    case 'unarchive':
      return Boolean(session.capabilities.sessionUnarchive);
    default:
      return Boolean(
        session.capabilities.sessionClose ||
          session.capabilities.sessionDelete ||
          session.capabilities.sessionArchive ||
          session.capabilities.sessionUnarchive,
      );
  }
}

export function isManagedLifecycleRegression(
  previousStatus?: string,
  incomingStatus?: string,
): boolean {
  if (!previousStatus || !incomingStatus || previousStatus === incomingStatus) {
    return false;
  }
  switch (previousStatus) {
    case 'deleted':
      return true;
    case 'deleting':
      return ['active', 'closing', 'closed', 'archived'].includes(
        incomingStatus,
      );
    case 'closed':
    case 'archived':
      return incomingStatus === 'active' || incomingStatus === 'closing';
    case 'closing':
      return incomingStatus === 'active';
    default:
      return false;
  }
}

export function isManagedSessionTransitioningLifecycle(
  summary?: Pick<
    ManagedAgentSessionSummary,
    'lifecycleStatus' | 'lifecycleOperation'
  >,
  lifecycleState?: ManagedLifecycleDisplayInput,
): boolean {
  const status = summary?.lifecycleStatus;
  if (status === 'deleted') {
    return false;
  }
  if (status === 'closing' || status === 'deleting') {
    return true;
  }
  const activeKind =
    lifecycleState?.kind ??
    (lifecycleState?.action === 'close_archive'
      ? 'close'
      : lifecycleState?.action);
  const unsettled =
    TRANSITION_LIFECYCLE_OPERATION_STATUSES.has(lifecycleState?.status ?? '') ||
    (lifecycleState?.status === 'failed' && Boolean(lifecycleState.canConfirm));
  if (activeKind === 'delete') {
    return unsettled;
  }
  if (status === 'closed' || status === 'archived') {
    return false;
  }
  return activeKind === 'close' && unsettled;
}

export function managedSessionDisplayLifecycleState(
  summary: Pick<
    ManagedAgentSessionSummary,
    'lifecycleStatus' | 'lifecycleOperation'
  >,
  lifecycleState?: ManagedLifecycleDisplayInput,
): string | undefined {
  const status = summary.lifecycleStatus;
  if (status === 'deleted') {
    return status;
  }
  const activeKind =
    lifecycleState?.kind ??
    (lifecycleState?.action === 'close_archive'
      ? 'close'
      : lifecycleState?.action);
  if (
    (activeKind === 'delete' &&
      lifecycleState?.status === 'failed' &&
      (status === 'deleting' || Boolean(lifecycleState.canConfirm))) ||
    (status === 'deleting' &&
      summary.lifecycleOperation?.type === 'delete' &&
      summary.lifecycleOperation.status === 'failed')
  ) {
    return 'delete_failed';
  }
  if (
    activeKind === 'delete' &&
    TRANSITION_LIFECYCLE_OPERATION_STATUSES.has(lifecycleState?.status ?? '')
  ) {
    return 'deleting';
  }
  if (status === 'closed' || status === 'archived') {
    return status;
  }
  if (
    (activeKind === 'close' &&
      lifecycleState?.status === 'failed' &&
      (status === 'closing' || Boolean(lifecycleState.canConfirm))) ||
    (status === 'closing' &&
      summary.lifecycleOperation?.type === 'close' &&
      summary.lifecycleOperation.status === 'failed')
  ) {
    return 'close_failed';
  }
  if (status && status !== 'active') {
    return status;
  }
  if (
    activeKind === 'close' &&
    TRANSITION_LIFECYCLE_OPERATION_STATUSES.has(lifecycleState?.status ?? '')
  ) {
    return 'closing';
  }
  return undefined;
}
export type ManagedExportPage = components['schemas']['WebShellExportPage'];
export type ManagedExportItem = components['schemas']['WebShellItem'];

export type ManagedSessionWorktree =
  components['schemas']['WebShellSessionWorktree'] & {
    gitInspect?: boolean;
    gitOperations?: readonly string[];
  };
export type ManagedSessionWorktreeOptions =
  components['schemas']['WebShellSessionWorktreeOptions'];

export interface ManagedAgentSessionSummary {
  sessionId: string;
  workerEnvironment?: {
    platform: string;
    arch: string;
    osVersion?: string;
    shell?: string;
    executionEnvironment?: string;
    capabilities?: {
      shell?: 'enabled' | 'approval_required' | 'disabled';
      files?: boolean;
      git?: boolean;
    };
  };
  agentId?: string;
  worktree?: ManagedSessionWorktree | null;
  prs?: DaemonSessionPrInfo[];
  lastTurnStartedAt?: number;
  retryStatus?: DaemonSessionRetryStatus;
  queuedMessageCount?: number;
  hasRunningBackgroundTasks?: boolean;
  childSessionCount?: number;
  pendingApproval?: boolean;
  pendingQuestion?: boolean;
  approvalMode?: ManagedApprovalMode;
  initialApprovalMode?: ManagedApprovalMode;
  approvalRevision?: number;
  planMode?: boolean;
  planModeSupported?: boolean;
  modelContext?: ManagedModelContext;
  modelSelection?: ManagedModelSelection;
  compactionRevision?: number;
  contextCompressionOperationId?: string;
  lifecycleStatus?: string;
  lastSequence?: number;
  lifecycleOperation?: components['schemas']['WebShellLifecycleOperation'];
  activeTurnId?: string;
  title: string;
  workspace?: {
    workspaceId: string;
    cwdRelative: string;
    contextRevision?: number;
    state?: 'ready' | 'changing' | 'recovery_blocked';
    filesSupported?: boolean;
    filePreviewSupported?: boolean;
  };
  createdAt: number;
  admittedAt: number;
  updatedAt: number;
  phase: ManagedAgentSessionPhase;
  runtimeReady: boolean;
  runtimeState: ManagedAgentRuntimeState;
  capabilities: {
    canSend: boolean;
    canCancel: boolean;
    canRename?: boolean;
    sessionClose?: boolean;
    sessionArchive?: boolean;
    sessionUnarchive?: boolean;
    sessionDelete?: boolean;
    actions?: boolean;
    actionQueryBatch?: boolean;
    childAgents?: boolean;
    tasks?: boolean;
    diagnostics?: boolean;
    componentTimings?: boolean;
    artifacts?: boolean;
    /** The caller may submit later Turns to this Workspace-bound Session. */
    workspaceTurns?: boolean;
    /** Foreground Shell admission for a Workspace-bound Session; omitted for files-only or unbound Sessions. */
    foregroundShell?: boolean;
    modelChange?: boolean;
    contextCompression?: boolean;
    approvalModeChange?: boolean;
    inputAttachments?: boolean;
    btw?: boolean;
    recap?: boolean;
    terminal?: boolean | null;
    userShell?: boolean | null;
    clientFiles?: boolean;
  };
  failure?: { code: string; message: string };
  recovery?: ManagedSessionRecovery;
}

export type ManagedAgentSessionEventType =
  | 'accepted'
  | 'user_shell'
  | 'context_compacted'
  | 'runtime_starting'
  | 'runtime_ready'
  | 'runtime_failed'
  | 'runtime_released'
  | 'agent_started'
  | 'assistant_thought'
  | 'assistant_delta'
  | 'workspace_wait'
  | 'workspace_wait_ended'
  | 'tool_requested'
  | 'tool_started'
  | 'tool_completed'
  | 'tool_result_updated'
  | 'completed'
  | 'failed'
  | 'cancelling'
  | 'cancelled'
  | 'action_updated'
  | 'artifact_changed'
  | 'context_changed'
  | 'stream_gap';

export interface ManagedAgentSessionEvent {
  id: number;
  at: number;
  type: ManagedAgentSessionEventType;
  sessionId: string;
  turnId: string;
  data?: unknown;
  /**
   * Projected from a materialized Item rather than a raw event. The
   * server can retract its items (reconciliation), after which these
   * projections must not survive a resync.
   */
  assembledFromItem?: boolean;
}

export interface ManagedAgentSessionTranscript {
  events: ManagedAgentSessionEvent[];
  olderCursor?: string;
  lastEventId: number;
  history?: 'items';
}

export interface ManagedAgentTurnAdmission {
  sessionId: string;
  turnId: string;
}

export interface ManagedAgentRequestOptions {
  clientId: string;
  signal?: AbortSignal;
}

export interface ManagedAgentCommandOptions extends ManagedAgentRequestOptions {
  idempotencyKey: string;
}

export interface ManagedAgentOperationAdmission {
  readonly sessionId: string;
  readonly operationId: string;
  readonly turnId?: string;
}

export interface ManagedAgentOperationSettlement
  extends ManagedAgentOperationAdmission {
  readonly status: components['schemas']['WebShellOperation']['status'];
  readonly failureCode?: string | null;
}

export interface ManagedAgentOperationObserver {
  readonly onAccepted?: (admission: ManagedAgentOperationAdmission) => void;
  readonly onSettlement?: (settlement: ManagedAgentOperationSettlement) => void;
}

export type ManagedContextCompressionOperation =
  components['schemas']['WebShellContextCompressionOperation'];
export type ManagedTask = components['schemas']['WebShellTask'];
export type ManagedTaskPage = components['schemas']['WebShellTaskPage'];
export type ManagedTaskEvent = components['schemas']['WebShellTaskEvent'];
export type ManagedTaskEventPage =
  components['schemas']['WebShellTaskEventPage'];
export type ManagedTaskCancelOperation =
  components['schemas']['WebShellCommandOperation'] & { type: 'task_cancel' };

export type ManagedRuntimeNode = components['schemas']['WebShellRuntimeNode'];

export type ManagedWorkspaceDirectory =
  components['schemas']['WebShellWorkspaceDirectory'];

export type ManagedWorkspaceCreateOperation =
  components['schemas']['WebShellWorkspaceCreateOperation'];

export interface ManagedWorkspaceRegistration {
  listNodes(
    options: ManagedAgentRequestOptions,
  ): Promise<components['schemas']['WebShellRuntimeNodePage']>;
  checkDirectory(
    request: components['schemas']['WebShellWorkspaceDirectoryRequest'],
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedWorkspaceDirectory>;
  create(
    request: Omit<
      components['schemas']['WebShellWorkspaceRegisterRequest'],
      'idempotencyKey' | 'requestId'
    >,
    options: ManagedAgentCommandOptions,
  ): Promise<ManagedWorkspaceCreateOperation>;
  query(
    operationId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedWorkspaceCreateOperation>;
}

interface ManagedAgentActionIdentity {
  actionId: string;
  sessionId: string;
  /** Public Turn ID; absent when the Turn could not be resolved. */
  turnId?: string;
  functionCallId: string;
  toolName: string;
  inputRevision: number;
  policyRevision: string;
  createdAt?: number;
  expiresAt: number;
  /** Terminal failure code of the latest response operation while still requested. */
  responseFailureCode?: string;
}

export interface ManagedAgentPendingPermissionAction
  extends ManagedAgentActionIdentity {
  kind?: 'permission';
  options: Array<{ id: string; label: string }>;
  inputPreview?: components['schemas']['WebShellActionInputPreview'];
}

export interface ManagedAgentPendingQuestionAction
  extends ManagedAgentActionIdentity {
  kind: 'question';
  questions: components['schemas']['WebShellActionQuestion'][];
}

export type ManagedAgentPendingAction =
  | ManagedAgentPendingPermissionAction
  | ManagedAgentPendingQuestionAction;

export type ManagedAgentQuestionAnswer =
  components['schemas']['WebShellQuestionAnswer'];

export interface ManagedAgentQuestionResponse {
  kind: 'question';
  answers: ManagedAgentQuestionAnswer[];
}

export type ManagedAgentActionResponse = string | ManagedAgentQuestionResponse;

export type ManagedModelHealthStatus =
  components['schemas']['ManagedModelHealthStatus'];
export type ManagedModelHealthLastError =
  components['schemas']['ManagedModelHealthLastError'];
export type ManagedModelRouteHealthBaseline =
  components['schemas']['ManagedModelRouteHealthBaseline'];
export type ManagedModelRouteHealth =
  components['schemas']['ManagedModelRouteHealth'];
export type ManagedModelHealthSnapshot =
  components['schemas']['ManagedModelHealthSnapshot'];

export interface ManagedAgentProvider {
  readonly status?: ManagedStatusProvider;
  readonly sideQueries?: import('./managed-side-query-types').ManagedSideQueriesProvider;
  readonly diagnostics?: ManagedDiagnosticsProvider;
  readonly userMessages?: {
    query(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<
      import('./use-managed-user-messages').ManagedUserMessageSnapshot
    >;
    command(
      sessionId: string,
      command: import('./use-managed-user-messages').ManagedUserMessageCommand,
      options: { idempotencyKey: string; signal?: AbortSignal },
    ): Promise<
      import('./use-managed-user-messages').ManagedUserMessageSnapshot
    >;
  };

  readonly lifecycle?: {
    submit(
      kind: ManagedLifecycleKind,
      sessionId: string,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedLifecycleOperation>;
    unarchive(
      sessionId: string,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedAgentSessionSummary>;
    query(
      sessionId: string,
      operationId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedLifecycleOperation>;
  };
  exportSnapshot?(
    sessionId: string,
    options: ManagedAgentRequestOptions & { cursor?: string },
  ): Promise<ManagedExportPage>;
  readonly exportConsistency?: 'live';
  readonly storageKey: string;
  readonly canCancel: boolean;
  /** Present when the provider can filter the complete Session history by title. */
  readonly titleSearch?: boolean;
  /** Present when the provider supports full-text Session title + message content search. */
  readonly contentSearch?: boolean;
  readonly recovery?: {
    query(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionRecovery>;
    recheck(
      sessionId: string,
      turnId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionRecovery>;
    confirmReattach?(
      sessionId: string,
      options: ManagedAgentCommandOptions & {
        reason?: string;
        requestId?: string;
      },
    ): Promise<ManagedExternalReattachResult>;
  };
  queryCancelOperation(
    sessionId: string,
    operationId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedTurnCancelOperation>;
  readonly skills?: {
    list(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionSkills>;
  };
  readonly mcp?: {
    list(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionMcp>;
  };
  readonly hooks?: {
    list(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionHooks>;
  };
  /**
   * The authenticated transport for the client filesystem bridge. The browser
   * entry is gated on the deployment's client-files capability; this transport
   * is the pipe the bridge drives once the entry is shown.
   */
  readonly clientFiles?: {
    transport(): {
      baseUrl: string;
      fetch: import('../../local-files/managed-client-files-bridge.js').ManagedFetch;
    };
  };
  readonly extensions?: {
    readonly storageScope?: string;
    list(
      workspaceId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionCatalog>;
    publish(
      workspaceId: string,
      extensionId: string | undefined,
      packageDigest: string,
      manifest: ManagedExtensionManifest,
      archive: Blob,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedExtensionPackageOperation>;
    importPackage?(
      workspaceId: string,
      extensionId: string | undefined,
      metadata: ManagedExtensionImportMetadata,
      source: Blob,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedExtensionPackageOperation>;
    previewPackage?(
      workspaceId: string,
      metadata: ManagedExtensionImportMetadata,
      source: Blob,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionInspection>;
    runtimeSkillCandidates?(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedRuntimeSkillCandidates>;
    runtimeSkillSnapshot?(
      sessionId: string,
      input: {
        owner: ManagedRuntimeSkillOwner;
        path: string;
        digest: string;
        target: ManagedExtensionImportMetadata['target'];
      },
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedRuntimeSkillSnapshot>;
    importRuntimeSkill?(
      sessionId: string,
      input: ManagedRuntimeSkillImport & { extensionId?: string },
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedExtensionPackageOperation>;
    inspect?(
      workspaceId: string,
      pin: ManagedExtensionPin,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionInspection>;
    lookupPackageOperation?(
      workspaceId: string,
      kind: 'publish' | 'settings',
      idempotencyKey: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionPackageOperation>;
    lookupApplyOperation?(
      sessionId: string,
      idempotencyKey: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionSnapshot>;
    settings(
      workspaceId: string,
      extensionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionSettings>;
    saveSettings(
      workspaceId: string,
      extensionId: string,
      expectedRevision: number,
      values: Record<string, string>,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedExtensionPackageOperation>;
    query(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionSnapshot>;
    apply(
      sessionId: string,
      selection: ManagedExtensionSelection,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedExtensionSnapshot>;
    operation(
      sessionId: string,
      operationId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionSnapshot>;
    resume(
      sessionId: string,
      operationId: string,
      recoverPrevious: boolean,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionSnapshot>;
    package(
      workspaceId: string,
      pin: ManagedExtensionPin,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionCatalog['extensions'][number]>;
  };
  readonly mcpManagement?: {
    /** Explicit tenant/actor namespace for pending commands saved in this tab. */
    readonly storageScope?: string;
    query(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedMcpManagementSnapshot>;
    submit(
      sessionId: string,
      command: ManagedMcpManagementCommand,
      options: ManagedAgentCommandOptions & { requestId: string },
    ): Promise<ManagedMcpManagementSnapshot>;
    operation(
      sessionId: string,
      operationId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedMcpManagementSnapshot>;
  };
  /** Present when the provider can serve Hosted Actions. */
  readonly actions?: {
    listPending(
      sessionId: string,
      options: ManagedAgentRequestOptions & { includeChildren?: boolean },
    ): Promise<ManagedAgentPendingAction[]>;
    /** Only complete targets are returned. Missing entries indicate failure. */
    listPendingBatch?(
      targets: Array<{ sessionId: string; includeChildren?: boolean }>,
      options: ManagedAgentRequestOptions,
    ): Promise<ReadonlyMap<string, ManagedAgentPendingAction[]>>;
    respond(
      action: ManagedAgentPendingAction,
      response: ManagedAgentActionResponse,
      options: ManagedAgentCommandOptions & ManagedAgentOperationObserver,
    ): Promise<void>;
    /** Stable reservation namespace; without an actor scope only the original instance can retry. */
    readonly responseScope?: {
      readonly key: string;
      readonly identity: string | symbol;
    };
    confirmResponse?(
      sessionId: string,
      operationId: string,
      options: ManagedAgentRequestOptions & ManagedAgentOperationObserver,
    ): Promise<void>;
  };
  readonly toolResults?: ManagedToolResultReader;
  /** Session-scoped deliverable artifacts (distinct from raw stdout/stderr toolResults). */
  readonly deliverables?: ManagedDeliverablesProvider;
  /** Present when the provider can list a Workspace's artifacts across Sessions. */
  readonly workspaceArtifacts?: ManagedWorkspaceArtifactReader;
  readonly terminal?: ManagedAgentTerminalProvider;
  runUserShell?(
    sessionId: string,
    command: string,
    request: ManagedAgentRequestOptions,
  ): Promise<void>;
  readonly toolDetails?: {
    get(
      sessionId: string,
      itemId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellToolDetails']>;
    getBatch?(
      sessionId: string,
      itemIds: readonly string[],
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellToolDetailsBatchResponse']>;
    readonly maxBatchItems?: number;
  };
  readonly tasks?: {
    list(
      sessionId: string,
      options: ManagedAgentRequestOptions & { cursor?: string; limit?: number },
    ): Promise<ManagedTaskPage>;
    get(
      sessionId: string,
      taskId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedTask>;
    listEvents(
      sessionId: string,
      taskId: string,
      options: ManagedAgentRequestOptions & { after?: string; limit?: number },
    ): Promise<ManagedTaskEventPage>;
    readonly cancel?: {
      submit(
        sessionId: string,
        taskId: string,
        options: ManagedAgentCommandOptions,
      ): Promise<ManagedTaskCancelOperation>;
      query(
        sessionId: string,
        taskId: string,
        operationId: string,
        options: ManagedAgentRequestOptions,
      ): Promise<ManagedTaskCancelOperation>;
    };
  };
  readonly contextCompression?: {
    submit(
      sessionId: string,
      request: { expectedCompactionRevision: number },
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedContextCompressionOperation>;
    query(
      sessionId: string,
      operationId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedContextCompressionOperation>;
  };
  readonly approvalChange?: {
    queryOptions(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionApproval>;
    submit(
      sessionId: string,
      request: {
        approvalMode: ManagedApprovalMode;
        expectedRevision: number;
        planMode?: boolean;
        permissionRules?: ManagedPermissionRules;
      },
      options: ManagedAgentCommandOptions & { requestId: string },
    ): Promise<ManagedApprovalChangeResult>;
  };
  readonly modelPreferences?: {
    subscribe?(listener: ManagedModelPreferencesListener): () => void;
    query(
      request: { workspaceId?: string },
      options: { signal?: AbortSignal },
    ): Promise<ManagedModelPreferencesSnapshot>;
    update(
      request: { workspaceId?: string; selection?: ManagedModelDefault },
      options: { signal?: AbortSignal },
    ): Promise<ManagedModelPreferencesSnapshot>;
  };
  readonly modelChange?: {
    queryOptions(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionModels>;
    submit(
      sessionId: string,
      request: {
        modelId: string;
        expectedRevision: number;
        reasoningEffort?: ManagedReasoningSelection;
      },
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedModelChangeResult>;
  };
  readonly workspaceFiles?: {
    query(
      request: ManagedWorkspaceFileQueryRequest,
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellWorkspaceFilePage']>;
    read(
      request: ManagedWorkspaceFileReadRequest,
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellWorkspaceFileSnapshot']>;
    save?(
      request: ManagedWorkspaceFileSaveRequest,
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellWorkspaceFileUploadResult']>;
    upload?(
      request: ManagedWorkspaceFileUploadRequest,
      data: Blob,
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellWorkspaceFileUploadResult']>;
    queryUpload?(
      uploadId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellWorkspaceFileUploadStatus']>;
  };
  readonly workspaceBinding?: {
    readonly agentId: string;
    readonly registration?: ManagedWorkspaceRegistration;
    readonly personalWorker?: {
      listNodes(
        options?: ManagedAgentRequestOptions,
      ): Promise<{ supported: boolean; nodes: readonly WorkerGatewayNode[] }>;
      listDirectory(
        nodeId: string,
        path: string,
        options?: ManagedAgentRequestOptions,
      ): Promise<DirectoryListResult>;
      probeDirectory(
        nodeId: string,
        path: string,
        options?: ManagedAgentRequestOptions,
      ): Promise<{
        exists: boolean;
        isDirectory: boolean;
        allowed: boolean;
        canonicalPath?: string;
        diskFreeBytes?: number;
        reason?: string;
      }>;
      createWorkspace(
        request: {
          nodeId: string;
          path: string;
          displayName?: string;
          isolationClass?: 'session' | 'workspace';
        },
        options: ManagedAgentCommandOptions,
      ): Promise<PersonalWorkspaceRecord>;
    };
    /** Host-published models and legacy AgentDefinition presets for new Sessions. */
    readonly modelPresets?: readonly ManagedModelPreset[];
    list(
      options: ManagedAgentRequestOptions & { cursor?: string; limit?: number },
    ): Promise<{
      data: ManagedAgentWorkspace[];
      defaultWorkspace?: ManagedAgentWorkspace | null;
      nextCursor?: string;
      supported: boolean;
      canCreateWorkspace?: boolean;
      canSelectDirectory?: boolean;
      canImportLocalDirectory?: boolean;
      canRestoreWorkspace?: boolean;
      supportsApprovalModeSelection?: boolean;
      githubPrCiPreview?: boolean;
      githubPrPreviewCache?: boolean;
      githubPrListCache?: boolean;
      artifactLibrary?: boolean;
      workspaceOrder?: boolean;
    }>;
    get(
      workspaceId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedAgentWorkspace>;
    renameWorkspace?(workspaceId: string, displayName: string): Promise<void>;
    removeWorkspace?(workspaceId: string): Promise<void>;
    listRemovedWorkspaces?(
      request: { localPath?: string },
      options: ManagedAgentRequestOptions,
    ): Promise<{ data: Array<{ workspaceId: string; displayName: string }> }>;
    restoreWorkspace?(
      request: { workspaceId: string; localPath?: string },
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedAgentWorkspace>;
    getOrder?(options: ManagedAgentRequestOptions): Promise<string[]>;
    setOrder?(
      workspaceIds: readonly string[],
      options: ManagedAgentRequestOptions,
    ): Promise<string[]>;
    createWorkspace?(
      request: {
        displayName: string;
        sourceWorkspaceId?: string;
        cwdRelative?: string;
        localPath?: string;
      },
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedAgentWorkspace>;
    directories?(
      request:
        | { workspaceId: string; cwdRelative: string; localPath?: never }
        | { localPath: string; workspaceId?: never; cwdRelative?: never },
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellWorkspaceDirectoryPage']>;
    getSessionOptions?(
      agentId: string,
      options: ManagedAgentRequestOptions & { workspaceId?: string },
    ): Promise<ManagedSessionOptions>;
    createEmpty(
      request: {
        agentId: string;
        modelId?: string;
        reasoningEffort?: ManagedReasoningSelection;
        memoryStoreId?: string;
        workspaceId: string;
        cwdRelative: string;
        approvalMode?: ManagedApprovalMode;
        planMode?: boolean;
        askUserQuestionEnabled?: boolean;
        skills?: ManagedSessionSkill[];
        extensionPins?: ManagedExtensionPin[];
        worktree?: { baseRef?: string };
      },
      options: ManagedAgentCommandOptions,
    ): Promise<{ sessionId: string }>;
    createSession?(
      request: {
        agentId: string;
        modelId?: string;
        reasoningEffort?: ManagedReasoningSelection;
        memoryStoreId?: string;
        workspaceId: string;
        cwdRelative: string;
        text: string;
        input?: ManagedInputBlock[];
        approvalMode?: ManagedApprovalMode;
        planMode?: boolean;
        askUserQuestionEnabled?: boolean;
        skills?: ManagedSessionSkill[];
        extensionPins?: ManagedExtensionPin[];
        worktree?: { baseRef?: string };
      },
      options: ManagedAgentCommandOptions,
    ): Promise<{ sessionId: string }>;
  };
  readonly sessionWorktrees?: {
    options(
      request: { workspaceId: string; cwdRelative: string; baseRef?: string },
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionWorktreeOptions>;
    list(
      workspaceId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<{ data: ManagedSessionWorktree[] }>;
    inspect(
      workspaceId: string,
      worktreeId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellSessionWorktreeInspection']>;
    cleanup(
      workspaceId: string,
      worktreeId: string,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedSessionWorktree>;
  };
  readonly sessionImports?: ManagedSessionImportsProvider;
  readonly workspaceGit?: WorkspaceGitReadClient;
  readonly gitDiscovery?: Pick<
    WorkspaceGitReadClient,
    | 'readWorkspaceGit'
    | 'inspectWorkspaceGit'
    | 'previewWorkspaceGit'
    | 'mutateWorkspaceGit'
  > & {
    capabilities(
      scope: GitScope,
      signal: AbortSignal,
    ): Promise<{ gitInspect: boolean }>;
  };
  readonly githubPrs?: {
    readonly preview?: {
      list(
        request: components['schemas']['WebShellPrPreviewRequest'],
        signal: AbortSignal,
      ): Promise<components['schemas']['WebShellPrPreview']>;
      checks(
        request: components['schemas']['WebShellPrPreviewChecksRequest'],
        signal: AbortSignal,
      ): Promise<components['schemas']['WebShellPrPreviewChecks']>;
    };
    bindSessionPr(
      request: {
        sessionId: string;
        ref?: string;
        number?: number;
        url?: string;
        state?: 'open' | 'merged' | 'closed';
        role?: 'author' | 'review' | 'watch';
      },
      options: ManagedAgentRequestOptions,
    ): Promise<{ sessionId: string; prs: DaemonSessionPrInfo[] }>;
    unbindSessionPr(
      request: { sessionId: string; number: number; url?: string },
      options: ManagedAgentRequestOptions,
    ): Promise<{ sessionId: string; prs: DaemonSessionPrInfo[] }>;
    refreshSessionPrs(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<{ sessionId: string; prs: DaemonSessionPrInfo[] }>;
    listWorkspacePrs(
      workspaceId: string,
      query?: DaemonGitHubPullRequestsQuery & {
        cacheMode?: 'prefer' | 'revalidate';
        ifEntryId?: string;
      },
      cwdRelative?: string,
    ): Promise<
      DaemonGitHubPullRequestList & {
        cacheState?: 'live' | 'fresh' | 'stale';
        entryId?: string;
        remainingMs?: number;
        retryAfterMs?: number;
      }
    >;
    listWorkspacePrFiles(
      workspaceId: string,
      prNumber: number,
      options?: ManagedAgentRequestOptions,
      cwdRelative?: string,
    ): Promise<DaemonGitHubPullRequestFiles>;
    getCredentialStatus(
      workspaceId: string,
      options?: ManagedAgentRequestOptions,
    ): Promise<{
      workspaceId: string;
      configured: boolean;
      source: 'workspace' | 'channel' | 'local_gh' | 'none';
      host?: string | null;
      localGhFallbackEnabled: boolean;
    }>;
    setCredential(
      request: {
        workspaceId: string;
        token?: string;
        host?: string;
        clear?: boolean;
      },
      options?: ManagedAgentRequestOptions,
    ): Promise<{
      workspaceId: string;
      configured: boolean;
      source: 'workspace' | 'channel' | 'local_gh' | 'none';
      host?: string | null;
      localGhFallbackEnabled: boolean;
    }>;
  };
  readonly modelHealth?: {
    query(
      request?: { workspaceId?: string },
      options?: { signal?: AbortSignal },
    ): Promise<ManagedModelHealthSnapshot>;
  };
  listSessions(
    options: ManagedAgentRequestOptions & {
      archiveState?: 'unarchived' | 'archived' | 'all';
      titleQuery?: string;
      limit?: number;
      cursor?: string;
    },
  ): Promise<{
    sessions: ManagedAgentSessionSummary[];
    nextCursor?: string;
  }>;
  searchSessions?(
    options: ManagedAgentRequestOptions & {
      query: string;
      archiveState?: 'unarchived' | 'archived' | 'all';
      workspaceId?: string;
      unassignedOnly?: boolean;
      limit?: number;
    },
  ): Promise<ManagedSessionSearchResult>;
  getSession(
    sessionId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedAgentSessionSummary>;
  renameSession?(
    sessionId: string,
    displayName: string,
    options: ManagedAgentCommandOptions,
  ): Promise<{ displayName: string }>;
  getTranscript(
    sessionId: string,
    options: ManagedAgentRequestOptions & {
      before?: string;
      limit?: number;
    },
  ): Promise<ManagedAgentSessionTranscript>;
  createSession(
    request: {
      text: string;
      input?: ManagedInputBlock[];
      memoryStoreId?: string;
      askUserQuestionEnabled?: boolean;
    },
    options: ManagedAgentCommandOptions,
  ): Promise<ManagedAgentTurnAdmission>;
  submitPrompt(
    sessionId: string,
    request: { text: string; input?: ManagedInputBlock[] },
    options: ManagedAgentCommandOptions,
  ): Promise<ManagedAgentTurnAdmission & { operationId?: string }>;
  cancel(
    sessionId: string,
    turnId: string,
    options: ManagedAgentCommandOptions,
  ): Promise<{
    sessionId: string;
    turnId: string;
    operationId: string;
  }>;
  subscribeEvents(
    sessionId: string,
    options: ManagedAgentRequestOptions & {
      lastEventId?: number;
      /**
       * Called once the stream connection has been (re-)established. An
       * established stream can stay silent indefinitely — heartbeats are
       * not events — so this is the only liveness signal that does not
       * depend on stream activity.
       */
      onEstablished?(): void;
      /**
       * Called for each complete heartbeat or comment frame the stream
       * delivers. Heartbeats never decode into events, so on an idle
       * Session this is the only sign of life an established stream gives.
       */
      onAlive?(): void;
    },
  ): AsyncIterable<ManagedAgentSessionEvent>;
}

export interface ManagedSessionSearchMatch {
  readonly field: 'title' | 'content';
  readonly snippet?: string;
  readonly matchStart?: number;
  readonly matchEnd?: number;
  readonly role?: 'user' | 'assistant';
}

export interface ManagedSessionSearchHit {
  readonly session: ManagedAgentSessionSummary;
  readonly match: ManagedSessionSearchMatch;
}

export interface ManagedSessionSearchResult {
  readonly hits: ManagedSessionSearchHit[];
  readonly truncated: boolean;
}

export interface ManagedAgentWorkspace {
  gitOperations?: readonly string[];
  workspaceId: string;
  displayName: string;
  state: string;
  canCreateSession: boolean;
  capabilities?: {
    rename?: boolean;
    remove?: boolean;
    sharedStorage?: boolean;
    blocked?: boolean;
  };
  defaultCwdRelative?: string;
  canSelectDirectory?: boolean;
}
