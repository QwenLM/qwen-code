import { requireExtensionSnapshot } from './managed-extension-types';
import type { components } from './generated/managed-agent-api';
import {
  isJavaAgentResyncRequired,
  JavaManagedAgentClient,
  JavaManagedAgentHttpError,
  type JavaAgentAction,
  type JavaAgentActionPage,
  type JavaAgentSession,
  type JavaManagedAgentClientOptions,
  type ManagedWorkspaceGitHubPrListRaw,
} from './java-managed-agent-client';
import { ManagedPrListTimeout } from './managed-pr-list-timeout';
import {
  projectJavaAgentEvent,
  projectJavaAgentItem,
} from './java-managed-agent-event-projector';
import { managedRequestId } from './managed-session-storage';
import { recordExpiredDecisions } from './managed-response-guard';
import {
  isManagedApprovalMode,
  isManagedReasoningEffort,
  MANAGED_DIAGNOSTICS_IDENTITY_MISMATCH,
} from './managed-agent-provider';
import { resolveBrowserArtifactSave } from './managed-artifact-download';
import { validateManagedComponentTimingsSnapshot } from './managed-component-timings-client';
import { MAX_SAFE_TIMESTAMP_MS } from './managed-usage-timeline';
import { MANAGED_TOOL_DETAILS_MAX_BATCH_ITEMS } from './managed-tool-details';
import { validateManagedTurnTimelineSnapshot } from './managed-usage-timeline-client';
import type { ManagedArtifactSave } from './managed-tool-result-types';
import type { ManagedMcpManagementSnapshot } from './managed-mcp-management-types';
import { parseManagedPermissionRules } from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';
import { createPersonalWorkerBinding } from './compute-nodes/personal-worker-binding';
import { createWorkerGatewayClient } from './compute-nodes/worker-gateway-client';
import type {
  ManagedAgentCommandOptions,
  ManagedAgentOperationObserver,
  ManagedAgentPendingAction,
  ManagedAgentProvider,
  ManagedAgentRequestOptions,
  ManagedAgentRuntimeState,
  ManagedAgentSessionPhase,
  ManagedAgentSessionSummary,
  ManagedDiagnosticTurnTimingsQuery,
  ManagedSessionModelTelemetry,
  ManagedTaskCancelOperation,
  ManagedApprovalMode,
  ManagedModelContext,
  ManagedModelPreferencesListener,
  ManagedModelPreferencesSnapshot,
  ManagedModelSelection,
  ManagedModelPreset,
} from './managed-agent-provider';

export interface JavaManagedAgentProviderOptions
  extends JavaManagedAgentClientOptions {
  agentId?: string;
  /** Include tenant and actor identity; replace this scope/provider when either changes. Token refresh alone can use getHeaders. */
  productScope?: string;
  enableWorkspaceBinding?: boolean;
  /** Opt in only when the server and workers support Managed Git reads. */
  enableWorkspaceGit?: boolean;
  /** Standalone read discovery; takes precedence over enableWorkspaceGit without exposing credentials. */
  discoverWorkspaceGit?: boolean;
  /** Set to false when targeting a server that does not mount session-turn-timings/query. Defaults to true. */
  enableTurnTimings?: boolean;
  /**
   * Enable local OTel per-request telemetry reads (`/managed/local/telemetry/sessions/:sessionId`).
   * Advertised via `/managed/boot` (`localTelemetryAvailable: true`) only in local `--managed` mode.
   */
  enableLocalTelemetry?: boolean;
  modelPresets?: readonly ManagedModelPreset[];
  /** Acquire a streaming save target during the user gesture, then call openStream. */
  saveArtifact?: ManagedArtifactSave;
}

function rethrowGitHubPrError(err: unknown): never {
  if (err instanceof JavaManagedAgentHttpError) {
    const message = err.serverMessage || err.message;
    throw Object.assign(new Error(message, { cause: err }), {
      status: err.status,
      code: err.code,
      body: {
        code: err.code,
        ...(err.serverMessage ? { error: err.serverMessage } : {}),
      },
    });
  }
  throw err;
}

function listCacheMetadata(
  raw: ManagedWorkspaceGitHubPrListRaw,
  displayed?: string,
  requestedLimit = 30,
) {
  const {
    cacheState,
    entryId,
    remainingMs,
    retryAfterMs,
    fetchedAt,
    retainEntryId,
  } = raw;
  const reusable =
    typeof remainingMs === 'number' &&
    Number.isInteger(remainingMs) &&
    remainingMs > 0 &&
    remainingMs <= 600_000;
  const retry =
    typeof retryAfterMs === 'number' &&
    Number.isInteger(retryAfterMs) &&
    retryAfterMs >= 0 &&
    retryAfterMs <= 30_000;
  if (
    raw.kind === 'revalidationTimeout' &&
    displayed &&
    retainEntryId === displayed &&
    reusable &&
    retry &&
    raw.pullRequests === undefined &&
    entryId === undefined &&
    cacheState === undefined &&
    fetchedAt === undefined &&
    raw.truncated === undefined &&
    raw.limit === undefined
  ) {
    throw new ManagedPrListTimeout(displayed, remainingMs, retryAfterMs);
  }
  const live =
    cacheState === 'live' &&
    entryId === undefined &&
    remainingMs === undefined &&
    retryAfterMs === undefined;
  const expectedLimit = live ? requestedLimit : 30;
  const validLimit =
    Number.isInteger(expectedLimit) &&
    expectedLimit >= 1 &&
    expectedLimit <= 100;
  if (
    raw.kind !== 'ok' ||
    !Array.isArray(raw.pullRequests) ||
    !validLimit ||
    raw.pullRequests.length > expectedLimit ||
    raw.limit !== expectedLimit ||
    typeof raw.truncated !== 'boolean' ||
    typeof fetchedAt !== 'number' ||
    !Number.isSafeInteger(fetchedAt) ||
    fetchedAt <= 0 ||
    retainEntryId !== undefined ||
    (cacheState !== 'live' && cacheState !== 'fresh' && cacheState !== 'stale')
  )
    throw new Error('Invalid Managed GitHub list response');
  if (live) return { cacheState, fetchedAt };
  if (
    typeof entryId !== 'string' ||
    !entryId.trim() ||
    entryId.length > 128 ||
    !reusable ||
    (retryAfterMs !== undefined && (!retry || cacheState !== 'stale'))
  )
    throw new Error('Invalid Managed GitHub cache metadata');
  const seen = new Set<number>();
  let repository: string | undefined;
  for (const row of raw.pullRequests) {
    const url =
      typeof row.url === 'string' &&
      /^https:\/\/github\.com\/([\w-]+\/(?!\.{1,2}\/)[\w.-]+)\/pull\/([1-9]\d*)$/.exec(
        row.url,
      );
    if (
      !url ||
      (repository && repository !== url[1]) ||
      !Number.isSafeInteger(row.number) ||
      String(row.number) !== url[2] ||
      seen.has(row.number) ||
      typeof row.title !== 'string' ||
      typeof row.author !== 'string' ||
      typeof row.headRefName !== 'string' ||
      typeof row.headSha !== 'string' ||
      !/^[a-f0-9]{40}$/.test(row.headSha) ||
      !Number.isSafeInteger(row.updatedAt) ||
      !['open', 'draft'].includes(row.state) ||
      !['passing', 'failing', 'pending', 'none'].includes(row.checks) ||
      ![null, 'approved', 'changes_requested', 'review_required'].includes(
        row.reviewDecision,
      )
    )
      throw new Error('Invalid cached pull request');
    repository = url[1];
    seen.add(row.number);
  }
  return {
    cacheState,
    fetchedAt,
    entryId,
    remainingMs,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

function requireDiagnosticSnapshot<
  T extends { schemaVersion: 1; sessionId: string },
>(snapshot: T, sessionId: string): T {
  if (snapshot?.schemaVersion !== 1 || snapshot.sessionId !== sessionId) {
    throw new Error(MANAGED_DIAGNOSTICS_IDENTITY_MISMATCH);
  }
  return snapshot;
}

type JavaCommandOperation = Awaited<
  ReturnType<JavaManagedAgentClient['respondAction']>
>;

// Waits between reads of an accepted approval answer's operation. The service
// forwards the answer to the Harness right away and retries a failed delivery
// with its own backoff, so a few reads over half a minute see it settle.
const ACTION_RESPONSE_POLL_DELAYS_MS = [
  250, 500, 1_000, 2_000, 2_000, 4_000, 4_000, 8_000, 8_000,
];

/**
 * Follows an accepted approval answer to the end of its operation. `202` only
 * means the answer was admitted: delivery can still fail, for example when the
 * Workspace stops accepting it, and the operation stays `running` while the
 * Session is blocked. Reading the same operation, rather than answering again,
 * keeps the original attempt and its idempotency key (#12867 D6). An answer
 * still unsettled after the polling budget is reported as unconfirmed; the
 * same key replays this operation when the user answers again.
 */
async function settleActionResponse(
  client: JavaManagedAgentClient,
  sessionId: string,
  operation: JavaCommandOperation,
  signal: AbortSignal | undefined,
): Promise<JavaCommandOperation> {
  let current = operation;
  for (const delay of ACTION_RESPONSE_POLL_DELAYS_MS) {
    if (current.status !== 'pending' && current.status !== 'running') {
      return current;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    signal?.throwIfAborted();
    const read = await client.queryOperation(
      { sessionId, operationId: current.operationId },
      signal,
    );
    if (read.type !== 'action_response') {
      throw new Error(
        `Managed Agent operation ${read.operationId} is not an approval answer`,
      );
    }
    if (
      (read.sessionId !== undefined && read.sessionId !== sessionId) ||
      !read.operationId ||
      read.operationId !== current.operationId
    ) {
      throw new Error('Managed Agent action response identity mismatch');
    }
    current = read;
  }
  if (current.status !== 'pending' && current.status !== 'running') {
    return current;
  }
  throw new Error(
    `Managed Agent approval answer not confirmed yet (operation ${current.operationId} is ${current.status})`,
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

// Reject finite numbers outside ECMAScript TimeClip so date formatters never throw.
function isValidEpochMs(value: unknown): boolean {
  return isFiniteNumber(value) && value >= 0 && value <= MAX_SAFE_TIMESTAMP_MS;
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isValidAttempt(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    value['v'] === 1 &&
    typeof value['executionId'] === 'string' &&
    typeof value['sessionId'] === 'string' &&
    typeof value['model'] === 'string' &&
    isOptionalString(value['promptId']) &&
    isOptionalString(value['subagentName']) &&
    isOptionalString(value['modelKey']) &&
    isOptionalString(value['errorType']) &&
    isOptionalString(value['failureReason']) &&
    (value['timingExcluded'] === undefined ||
      typeof value['timingExcluded'] === 'boolean') &&
    isValidEpochMs(value['startedAt']) &&
    isValidEpochMs(value['at']) &&
    isFiniteNumber(value['durationMs']) &&
    value['durationMs'] >= 0 &&
    (value['source'] === 'main' ||
      value['source'] === 'compression' ||
      value['source'] === 'hook' ||
      value['source'] === 'subagent' ||
      value['source'] === 'other') &&
    (value['outcome'] === 'success' ||
      value['outcome'] === 'error' ||
      value['outcome'] === 'cancelled' ||
      value['outcome'] === 'interrupted') &&
    isOptionalFiniteNumber(value['ttftMs']) &&
    isOptionalFiniteNumber(value['generationMs']) &&
    isOptionalFiniteNumber(value['firstVisibleOffsetMs']) &&
    isOptionalFiniteNumber(value['attempt']) &&
    isOptionalFiniteNumber(value['inputTokens']) &&
    isOptionalFiniteNumber(value['outputTokens']) &&
    isOptionalFiniteNumber(value['candidatesTokens']) &&
    isOptionalFiniteNumber(value['cachedTokens']) &&
    isOptionalFiniteNumber(value['thoughtsTokens']) &&
    isOptionalFiniteNumber(value['errorStatusCode'])
  );
}

function isValidTimingSample(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    isValidEpochMs(value['at']) &&
    isFiniteNumber(value['ttftMs']) &&
    isFiniteNumber(value['generationMs']) &&
    isFiniteNumber(value['outputTokens']) &&
    (value['source'] === undefined || typeof value['source'] === 'string')
  );
}

function isValidTimingSamplesByModel(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.values(value).every(
      (entry) =>
        Array.isArray(entry) &&
        entry.every((sample) => isValidTimingSample(sample)),
    )
  );
}

function isValidFailureRecentItem(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    isValidEpochMs(value['at']) &&
    typeof value['kind'] === 'string' &&
    (value['executionId'] === undefined ||
      typeof value['executionId'] === 'string') &&
    (value['source'] === undefined || typeof value['source'] === 'string')
  );
}

function isValidFailuresByModel(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.values(value).every(
      (entry) =>
        isPlainRecord(entry) &&
        isPlainRecord(entry['byKind']) &&
        Object.values(entry['byKind']).every(
          (count) => isFiniteNumber(count) && count >= 0,
        ) &&
        Array.isArray(entry['recent']) &&
        entry['recent'].every((item) => isValidFailureRecentItem(item)),
    )
  );
}

const USAGE_HISTORY_MINUTE_NUMERIC_FIELDS = [
  'startMs',
  'requests',
  'errors',
  'durationMs',
  'cacheInput',
  'cached',
  'retry',
  'compression',
  'modelChange',
] as const;

function isValidUsageHistoryMinute(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    isValidEpochMs(value['startMs']) &&
    USAGE_HISTORY_MINUTE_NUMERIC_FIELDS.filter(
      (field) => field !== 'startMs',
    ).every((field) => isFiniteNumber(value[field])) &&
    isOptionalFiniteNumber(value['contextTokens'])
  );
}

function isValidUsageHistoryTurn(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    typeof value['turnId'] === 'string' &&
    isValidEpochMs(value['startMs']) &&
    isFiniteNumber(value['requests']) &&
    isFiniteNumber(value['errors']) &&
    isFiniteNumber(value['slowestMs']) &&
    isOptionalFiniteNumber(value['tools']) &&
    (value['daemonPromptId'] === undefined ||
      typeof value['daemonPromptId'] === 'string')
  );
}

function isValidUsageHistory(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    typeof value['truncated'] === 'boolean' &&
    Array.isArray(value['minutes']) &&
    value['minutes'].every((minute) => isValidUsageHistoryMinute(minute)) &&
    Array.isArray(value['turns']) &&
    value['turns'].every((turn) => isValidUsageHistoryTurn(turn))
  );
}

function parseManagedSessionModelTelemetry(
  raw: unknown,
  expectedSessionId: string,
): ManagedSessionModelTelemetry | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const body = raw;
  if (
    body['schemaVersion'] !== 1 ||
    body['sessionId'] !== expectedSessionId ||
    typeof body['recordCount'] !== 'number' ||
    !Number.isFinite(body['recordCount']) ||
    body['recordCount'] < 0 ||
    typeof body['truncated'] !== 'boolean' ||
    typeof body['timingSamplesTruncated'] !== 'boolean' ||
    !Array.isArray(body['attempts']) ||
    !body['attempts'].every((attempt) => isValidAttempt(attempt)) ||
    !isValidTimingSamplesByModel(body['timingSamplesByModel']) ||
    !isValidFailuresByModel(body['failuresByModel']) ||
    !isValidUsageHistory(body['usageHistory'])
  ) {
    return undefined;
  }
  return raw as unknown as ManagedSessionModelTelemetry;
}

export function createJavaManagedAgentProvider(
  options: JavaManagedAgentProviderOptions,
): ManagedAgentProvider {
  const client = new JavaManagedAgentClient(options);
  const preferenceListeners = new Set<ManagedModelPreferencesListener>();
  const workerGateway = createWorkerGatewayClient({
    baseUrl: normalizeProviderBaseUrl(options.baseUrl),
    getHeaders: options.getHeaders,
    credentials: options.credentials ?? 'include',
    fetch: options.fetch,
  });
  const browserSave = options.saveArtifact
    ? undefined
    : resolveBrowserArtifactSave();
  const saveArtifact = options.saveArtifact ?? browserSave?.save;
  const maxDownloadBytes = options.saveArtifact
    ? undefined
    : browserSave?.maxBytes;
  const agentId = options.agentId ?? 'qwen-code';
  if (options.enableWorkspaceBinding && !options.productScope?.trim()) {
    throw new Error('Workspace binding requires an explicit productScope');
  }
  async function followResponse(
    sessionId: string,
    accepted: JavaCommandOperation,
    command: ManagedAgentRequestOptions & ManagedAgentOperationObserver,
  ) {
    command.onAccepted?.({ ...accepted, sessionId });
    const result = await settleActionResponse(
      client,
      sessionId,
      accepted,
      command.signal,
    );
    command.onSettlement?.({ ...result, sessionId });
    // Only completion proves delivery; preserve failure codes for ended Actions.
    if (result.status !== 'completed') {
      throw Object.assign(
        new Error(
          `Managed Agent approval answer ${result.status} (${result.failureCode ?? 'unknown'})`,
        ),
        { code: result.failureCode ?? 'unknown' },
      );
    }
  }
  async function createWorkspaceSession(
    request: {
      agentId: string;
      modelId?: string;
      reasoningEffort?: import('./managed-agent-provider').ManagedReasoningSelection;
      memoryStoreId?: string;
      workspaceId: string;
      cwdRelative: string;
      text?: string;
      input?: import('./managed-agent-provider').ManagedInputBlock[];
      approvalMode?: ManagedApprovalMode;
      planMode?: boolean;
      askUserQuestionEnabled?: boolean;
      skills?: import('./managed-agent-provider').ManagedSessionSkill[];
      extensionPins?: import('./managed-extension-types').ManagedExtensionPin[];
      worktree?: { baseRef?: string };
    },
    command: ManagedAgentCommandOptions,
  ) {
    const approvalMode = request.approvalMode;
    if (approvalMode === 'auto')
      throw new Error('Select Auto after creating the Managed Session.');
    const result = await client.createSession(
      {
        requestId: managedRequestId(),
        idempotencyKey: command.idempotencyKey,
        agentId: request.agentId,
        ...(request.worktree === undefined
          ? {}
          : { worktree: request.worktree }),
        ...(request.modelId === undefined ? {} : { modelId: request.modelId }),
        ...(request.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: request.reasoningEffort }),
        ...(request.memoryStoreId === undefined
          ? {}
          : { memoryStoreId: request.memoryStoreId }),
        ...(request.skills?.length ? { skills: request.skills } : {}),
        ...(request.extensionPins === undefined
          ? {}
          : { extensionPins: request.extensionPins }),
        // Without a title the Session list and header fall back to a UUID
        // prefix, unlike the standard shell's prompt-derived title.
        ...(request.text === undefined
          ? {}
          : { title: titleFor(request.text) }),
        ...(approvalMode === undefined ? {} : { approvalMode }),
        ...(request.planMode === undefined
          ? {}
          : { planMode: request.planMode }),
        ...(request.askUserQuestionEnabled === undefined
          ? {}
          : { askUserQuestionEnabled: request.askUserQuestionEnabled }),
        input:
          request.input ??
          (request.text === undefined
            ? []
            : [{ type: 'input_text', text: request.text }]),
        metadata: { clientId: command.clientId },
        workspace: {
          workspaceId: request.workspaceId,
          cwdRelative: request.cwdRelative,
        },
      },
      command.signal,
    );
    if (!result.sessionId || (request.text !== undefined && !result.turnId))
      throw new Error(
        'Managed Agent create response is missing admission identity',
      );
    return { sessionId: result.sessionId };
  }
  let contentSearchUnsupported = false;
  const provider: ManagedAgentProvider = {
    status: {
      getSummary: (query, request) =>
        client.getStatusSummary(query, request.signal),
      queryUsage: (query, request) =>
        client.queryStatusUsage(query, request.signal),
      queryPerformance: (query, request) =>
        client.queryStatusPerformance(query, request.signal),
      querySessions: (query, request) =>
        client.queryStatusSessions(query, request.signal),
      queryIncidents: (query, request) =>
        client.queryStatusIncidents(query, request.signal),
      retryChannelDeliveries: (request, command) =>
        client.retryStatusChannelDeliveries(
          {
            channelId: request.channelId,
            ...(request.deliveryIds === undefined
              ? {}
              : { deliveryIds: request.deliveryIds }),
            idempotencyKey: command.idempotencyKey,
          },
          command.signal,
        ),
    },
    sideQueries: {
      context: (sessionId, options) =>
        client.sideQueryContext(sessionId, options.signal),
      create: (sessionId, request, options) =>
        client.createSideQuery(
          sessionId,
          request,
          options.idempotencyKey,
          options.signal,
        ),
      list: (sessionId, options) =>
        client.listSideQueries(
          { sessionId, cursor: options.cursor, limit: options.limit },
          options.signal,
        ),
      get: (sessionId, queryId, options) =>
        client.getSideQuery(sessionId, queryId, options.signal),
      stream: (sessionId, queryId, options) =>
        client.streamSideQuery(
          { sessionId, queryId, afterRevision: options.afterRevision },
          options.signal,
        ),
      cancel: (sessionId, queryId, options) =>
        client.cancelSideQuery(sessionId, queryId, options.signal),
    },
    userMessages: {
      query: (sessionId, options) =>
        client.queryUserMessages(sessionId, options.signal),
      command: (sessionId, command, options) =>
        client.commandUserMessages(
          sessionId,
          command,
          options.idempotencyKey,
          options.signal,
        ),
    },
    lifecycle: {
      submit: (kind, sessionId, command) =>
        client.lifecycleCommand(
          kind,
          {
            sessionId,
            idempotencyKey: command.idempotencyKey,
            requestId: managedRequestId(),
          },
          command.signal,
        ),
      async unarchive(sessionId, command) {
        return toSessionSummary(
          await client.unarchiveSession(
            {
              sessionId,
              idempotencyKey: command.idempotencyKey,
              requestId: managedRequestId(),
            },
            command.signal,
          ),
        );
      },
      async query(sessionId, operationId, request) {
        const operation = await client.queryOperation(
          { sessionId, operationId },
          request.signal,
        );
        if (!['close', 'archive', 'delete'].includes(operation.type))
          throw new Error('Unexpected lifecycle operation type');
        return operation as components['schemas']['WebShellCommandOperation'];
      },
    },
    exportSnapshot: (sessionId, request) =>
      client.exportSnapshot(
        { sessionId, cursor: request.cursor, limit: 100 },
        request.signal,
      ),
    exportConsistency: 'live',
    storageKey: storageKey(options),
    workspaceFiles: {
      query: (request, command) =>
        client.queryWorkspaceFiles(request, command.signal),
      read: (request, command) =>
        client.readWorkspaceFile(request, command.signal),
      save: (request, command) =>
        client.saveWorkspaceFile(request, command.signal),
      upload: (request, data, command) =>
        client.uploadWorkspaceFile(request, data, command.signal),
      queryUpload: (uploadId, command) =>
        client.queryWorkspaceFileUpload(uploadId, command.signal),
    },
    canCancel: true,
    titleSearch: true,
    contentSearch: true,
    recovery: {
      query: (sessionId, request) =>
        client.getRecovery(sessionId, request.signal),
      recheck: (sessionId, turnId, request) =>
        client.recheckRecovery(sessionId, turnId, request.signal),
      async confirmReattach(sessionId, request) {
        const result = await client.confirmSessionReattach(
          {
            sessionId,
            idempotencyKey: request.idempotencyKey,
            ...(request.reason !== undefined ? { reason: request.reason } : {}),
            ...(request.requestId !== undefined
              ? { requestId: request.requestId }
              : {}),
          },
          request.signal,
        );
        if (!result.operationId || result.sessionId !== sessionId) {
          throw new Error('External reattach recovery identity mismatch');
        }
        return result;
      },
    },
    async queryCancelOperation(sessionId, operationId, request) {
      const operation = await client.queryOperation(
        { sessionId, operationId },
        request.signal,
      );
      if (
        operation.type !== 'cancel' ||
        operation.sessionId !== sessionId ||
        operation.operationId !== operationId
      ) {
        throw new Error('Managed Turn cancellation identity mismatch');
      }
      return operation;
    },
    async renameSession(sessionId, displayName, command) {
      const result = await client.renameSession(
        {
          sessionId,
          title: displayName,
          idempotencyKey: command.idempotencyKey,
        },
        command.signal,
      );
      if (
        result.sessionId !== sessionId ||
        typeof result.title !== 'string' ||
        !result.title.trim()
      ) {
        throw new Error('Managed Agent rename response is invalid');
      }
      return { displayName: result.title };
    },
    skills: {
      list: (sessionId, request) =>
        client.getSessionSkills(sessionId, request.signal),
    },
    mcp: {
      list: (sessionId, request) =>
        client.getSessionMcp(sessionId, request.signal),
    },
    hooks: {
      list: (sessionId, request) =>
        client.getSessionHooks(sessionId, request.signal),
    },
    clientFiles: {
      transport: () => client.clientFilesTransport(),
    },
    extensions: {
      storageScope: options.productScope?.trim()
        ? storageKey(options)
        : undefined,
      list: (workspaceId, request) =>
        client.listExtensionPackages(workspaceId, request.signal),
      publish: (workspaceId, extensionId, digest, manifest, archive, request) =>
        client.publishExtensionPackage(
          workspaceId,
          extensionId,
          digest,
          manifest,
          archive,
          request.idempotencyKey,
          request.signal,
        ),
      importPackage: (workspaceId, extensionId, metadata, source, request) =>
        client.importExtensionPackage(
          workspaceId,
          extensionId,
          metadata,
          source,
          request.idempotencyKey,
          request.signal,
        ),
      inspect: (workspaceId, pin, request) =>
        client.inspectExtensionPackage(workspaceId, pin, request.signal),
      previewPackage: (workspaceId, metadata, source, request) =>
        client.previewExtensionPackage(
          workspaceId,
          metadata,
          source,
          request.signal,
        ),
      runtimeSkillCandidates: (sessionId, request) =>
        client.getRuntimeSkillCandidates(sessionId, request.signal),
      runtimeSkillSnapshot: (sessionId, input, request) =>
        client.snapshotRuntimeSkill(sessionId, input, request.signal),
      importRuntimeSkill: (sessionId, input, request) =>
        client.importRuntimeSkill(
          sessionId,
          input,
          request.idempotencyKey,
          request.signal,
        ),
      lookupPackageOperation: (workspaceId, kind, key, request) =>
        client.lookupExtensionPackageOperation(
          workspaceId,
          kind,
          key,
          request.signal,
        ),
      lookupApplyOperation: async (sessionId, key, request) =>
        requireExtensionSnapshot(
          await client.lookupExtensionApplyOperation(
            sessionId,
            key,
            request.signal,
          ),
          sessionId,
        ),
      settings: (workspaceId, extensionId, request) =>
        client.getExtensionSettings(workspaceId, extensionId, request.signal),
      saveSettings: (workspaceId, extensionId, revision, values, request) =>
        client.saveExtensionSettings(
          workspaceId,
          extensionId,
          revision,
          values,
          request.idempotencyKey,
          request.signal,
        ),
      query: async (sessionId, request) =>
        requireExtensionSnapshot(
          await client.queryExtensionConfiguration(
            sessionId,
            undefined,
            request.signal,
          ),
          sessionId,
        ),
      apply: async (sessionId, selection, request) =>
        requireExtensionSnapshot(
          await client.applyExtensionConfiguration(
            sessionId,
            selection,
            request.idempotencyKey,
            request.signal,
          ),
          sessionId,
        ),
      operation: async (sessionId, operationId, request) =>
        requireExtensionSnapshot(
          await client.queryExtensionConfiguration(
            sessionId,
            operationId,
            request.signal,
          ),
          sessionId,
        ),
      resume: async (sessionId, operationId, recoverPrevious, request) =>
        requireExtensionSnapshot(
          await client.resumeExtensionConfiguration(
            sessionId,
            operationId,
            recoverPrevious,
            request.signal,
          ),
          sessionId,
        ),
      package: (workspaceId, pin, request) =>
        client.getExtensionPackage(workspaceId, pin, request.signal),
    },
    mcpManagement: {
      storageScope: options.productScope?.trim()
        ? storageKey(options)
        : undefined,
      async query(sessionId, request) {
        return requireMcpManagementSnapshot(
          await client.queryMcpManagement(
            { sessionId, requestId: managedRequestId() },
            request.signal,
          ),
          sessionId,
        );
      },
      async submit(sessionId, command, request) {
        const snapshot = requireMcpManagementSnapshot(
          await client.submitMcpManagement(
            {
              ...command,
              sessionId,
              requestId: request.requestId,
              idempotencyKey: request.idempotencyKey,
            },
            request.signal,
          ),
          sessionId,
        );
        if (
          !snapshot.operation ||
          snapshot.operation.action !== command.action ||
          snapshot.operation.serverId !== command.serverId ||
          snapshot.operation.revision !== command.expectedRevision + 1
        )
          throw new Error('Managed MCP operation identity mismatch');
        return snapshot;
      },
      async operation(sessionId, operationId, request) {
        const snapshot = requireMcpManagementSnapshot(
          await client.getMcpManagementOperation(
            { sessionId, operationId, requestId: managedRequestId() },
            request.signal,
          ),
          sessionId,
        );
        if (snapshot.operation?.operationId !== operationId)
          throw new Error('Managed MCP operation identity mismatch');
        return snapshot;
      },
    },
    diagnostics: {
      async getActivityStatistics(sessionId, request) {
        return requireDiagnosticSnapshot(
          await client.getActivityStatistics(
            sessionId,
            request.signal,
            request.includeChildren ? { includeChildren: true } : undefined,
          ),
          sessionId,
        );
      },
      async listActivity(sessionId, request) {
        return requireDiagnosticSnapshot(
          await client.listActivity(
            {
              sessionId,
              kind: request.kind,
              cursor: request.cursor,
              limit: request.limit,
            },
            request.signal,
          ),
          sessionId,
        );
      },
      async getContextUsage(sessionId, request) {
        return requireDiagnosticSnapshot(
          await client.getDiagnosticContextUsage(sessionId, request.signal),
          sessionId,
        );
      },
      async getStatistics(sessionId, request) {
        return requireDiagnosticSnapshot(
          await client.getDiagnosticStatistics(
            sessionId,
            request.signal,
            request.includeChildren ? { includeChildren: true } : undefined,
          ),
          sessionId,
        );
      },
      async getResources(sessionId, request) {
        return requireDiagnosticSnapshot(
          await client.getDiagnosticResources(sessionId, request.signal),
          sessionId,
        );
      },
      async listAgentTrace(sessionId, request) {
        return requireDiagnosticSnapshot(
          await client.listDiagnosticAgentTrace(
            { sessionId, cursor: request.cursor, limit: request.limit },
            request.signal,
          ),
          sessionId,
        );
      },
      ...(options.enableTurnTimings === false
        ? {}
        : {
            async listTurnTimings(
              sessionId: string,
              request?: ManagedDiagnosticTurnTimingsQuery,
            ) {
              return requireDiagnosticSnapshot(
                await client.listDiagnosticTurnTimings(
                  {
                    sessionId,
                    ...(request?.turnIds !== undefined
                      ? { turnIds: [...request.turnIds] }
                      : {}),
                    ...(request?.cursor !== undefined
                      ? { cursor: request.cursor }
                      : {}),
                    ...(request?.limit !== undefined
                      ? { limit: request.limit }
                      : {}),
                  },
                  request?.signal,
                ),
                sessionId,
              );
            },
          }),
      async getComponentTimings(sessionId, request) {
        return validateManagedComponentTimingsSnapshot(
          await client.getComponentTimings(sessionId, request?.signal),
          sessionId,
        );
      },
      async getTurnTimeline(sessionId, request) {
        return validateManagedTurnTimelineSnapshot(
          await client.getTurnTimeline(sessionId, request.signal),
          sessionId,
        );
      },
      ...(options.enableLocalTelemetry
        ? {
            async getModelTelemetry(
              sessionId: string,
              request: ManagedAgentRequestOptions,
            ): Promise<ManagedSessionModelTelemetry | undefined> {
              const baseUrl = options.baseUrl.replace(/\/+$/, '');
              const url = `${baseUrl}/managed/local/telemetry/sessions/${encodeURIComponent(sessionId)}`;
              const requester =
                options.fetch ?? globalThis.fetch.bind(globalThis);
              const headers = new Headers(
                options.getHeaders ? await options.getHeaders() : undefined,
              );
              headers.set('Accept', 'application/json');
              try {
                const response = await requester(url, {
                  method: 'GET',
                  headers,
                  ...(options.credentials
                    ? { credentials: options.credentials }
                    : {}),
                  signal: request.signal,
                });
                if (!response.ok) return undefined;
                return parseManagedSessionModelTelemetry(
                  await response.json(),
                  sessionId,
                );
              } catch {
                return undefined;
              }
            },
          }
        : {}),
    },
    tasks: {
      list: (sessionId, request) =>
        client.listTasks(
          { sessionId, cursor: request.cursor, limit: request.limit },
          request.signal,
        ),
      async get(sessionId, taskId, request) {
        const task = await client.getTask(
          { sessionId, taskId },
          request.signal,
        );
        if (task.sessionId !== sessionId || task.taskId !== taskId)
          throw new Error('Task identity mismatch');
        return task;
      },
      listEvents: (sessionId, taskId, request) =>
        client.listTaskEvents(
          { sessionId, taskId, after: request.after, limit: request.limit },
          request.signal,
        ),
      cancel: {
        async submit(sessionId, taskId, command) {
          return requireTaskCancelOperation(
            await client.cancelTask(
              {
                sessionId,
                taskId,
                idempotencyKey: command.idempotencyKey,
                requestId: managedRequestId(),
              },
              command.signal,
            ),
            sessionId,
            taskId,
          );
        },
        async query(sessionId, taskId, operationId, request) {
          const operation = requireTaskCancelOperation(
            await client.queryOperation(
              { sessionId, operationId },
              request.signal,
            ),
            sessionId,
            taskId,
          );
          if (operation.operationId !== operationId)
            throw new Error('Task cancel operation identity mismatch');
          return operation;
        },
      },
    },
    approvalChange: {
      async queryOptions(sessionId, request) {
        const result = await client.getSessionApproval(
          sessionId,
          request.signal,
        );
        if (
          !isManagedApprovalMode(result.approvalMode) ||
          !Number.isSafeInteger(result.approvalRevision) ||
          result.approvalRevision < 0 ||
          typeof result.supported !== 'boolean' ||
          !Array.isArray(result.availableApprovalModes) ||
          !result.availableApprovalModes.every(isManagedApprovalMode) ||
          !result.availableApprovalModes.includes(result.approvalMode) ||
          (result.permissionRulesSupported !== undefined &&
            typeof result.permissionRulesSupported !== 'boolean')
        )
          throw new Error('Invalid Session approval options');
        return {
          approvalMode: result.approvalMode,
          approvalRevision: result.approvalRevision,
          availableApprovalModes: result.availableApprovalModes,
          supported: result.supported,
          ...(result.permissionRulesSupported === true
            ? { permissionRulesSupported: true }
            : {}),
          ...(result.permissionRules === undefined
            ? {}
            : {
                permissionRules: parseManagedPermissionRules(
                  result.permissionRules,
                ),
              }),
          ...(result.liveSupported === true ? { liveSupported: true } : {}),
          ...(typeof result.planMode === 'boolean'
            ? { planMode: result.planMode }
            : {}),
          ...(typeof result.planModeSupported === 'boolean'
            ? { planModeSupported: result.planModeSupported }
            : {}),
        };
      },
      async submit(sessionId, request, command) {
        const { permissionRules, ...selection } = request;
        const result = await client.changeApproval(
          {
            ...selection,
            ...(permissionRules === undefined
              ? {}
              : {
                  permissionRules: {
                    allow: [...permissionRules.allow],
                    ask: [...permissionRules.ask],
                    deny: [...permissionRules.deny],
                  },
                }),
            sessionId,
            idempotencyKey: command.idempotencyKey,
            requestId: command.requestId,
          },
          command.signal,
        );
        if (
          result.sessionId !== sessionId ||
          result.approvalMode !== request.approvalMode ||
          !Number.isSafeInteger(result.approvalRevision) ||
          result.approvalRevision <= request.expectedRevision ||
          typeof result.replayed !== 'boolean'
        )
          throw new Error('Approval change identity mismatch');
        return {
          sessionId: result.sessionId,
          approvalMode: result.approvalMode,
          approvalRevision: result.approvalRevision,
          replayed: result.replayed,
          ...(result.permissionRules === undefined
            ? {}
            : {
                permissionRules: parseManagedPermissionRules(
                  result.permissionRules,
                ),
              }),
          ...(typeof result.planMode === 'boolean'
            ? { planMode: result.planMode }
            : {}),
        };
      },
    },
    modelPreferences: {
      subscribe(listener) {
        preferenceListeners.add(listener);
        return () => {
          preferenceListeners.delete(listener);
        };
      },
      async query(request, { signal }) {
        return validatePreferences(
          await client.queryModelPreferences(request, signal),
        );
      },
      async update(request, { signal }) {
        const snapshot = validatePreferences(
          await client.updateModelPreferences(request, signal),
        );
        for (const listener of preferenceListeners) {
          listener(snapshot, request.workspaceId);
        }
        return snapshot;
      },
    },
    modelHealth: {
      async query(request, options) {
        const snapshot = await client.queryModelHealth(
          request,
          options?.signal,
        );
        if (
          snapshot.v !== 1 ||
          typeof snapshot.generatedAt !== 'number' ||
          typeof snapshot.windowMs !== 'number' ||
          typeof snapshot.activeSessionWindowMs !== 'number' ||
          !Array.isArray(snapshot.routes)
        ) {
          throw new Error('Invalid Managed model health snapshot');
        }
        return snapshot;
      },
    },
    modelChange: {
      async queryOptions(sessionId, request) {
        const result = await client.getSessionModels(sessionId, request.signal);
        const selection = modelSelection(result.modelSelection);
        if (
          !selection ||
          typeof result.supported !== 'boolean' ||
          (result.reasoningEffortSupported !== undefined &&
            typeof result.reasoningEffortSupported !== 'boolean') ||
          !Array.isArray(result.models) ||
          result.models.some(
            (item) =>
              !modelId(item.modelId) ||
              typeof item.label !== 'string' ||
              !item.label.trim() ||
              (item.contextWindowSize !== undefined &&
                (typeof item.contextWindowSize !== 'number' ||
                  !Number.isSafeInteger(item.contextWindowSize) ||
                  item.contextWindowSize < 1)) ||
              (item.reasoningEfforts !== undefined &&
                (!Array.isArray(item.reasoningEfforts) ||
                  item.reasoningEfforts.some(
                    (effort) => !reasoningEffort(effort),
                  ) ||
                  new Set(item.reasoningEfforts).size !==
                    item.reasoningEfforts.length)) ||
              (item.reasoning !== undefined &&
                (typeof item.reasoning?.canDisable !== 'boolean' ||
                  typeof item.reasoning.toggleOnly !== 'boolean' ||
                  (item.reasoning.defaultEffort !== undefined &&
                    !reasoningEffort(item.reasoning.defaultEffort)))),
          ) ||
          new Set(result.models.map((item) => item.modelId)).size !==
            result.models.length
        )
          throw new Error('Invalid Session model options');
        return {
          supported: result.supported,
          ...(result.reasoningEffortSupported !== undefined
            ? { reasoningEffortSupported: result.reasoningEffortSupported }
            : {}),
          modelSelection: selection,
          models: result.models.map(
            ({
              modelId,
              label,
              contextWindowSize,
              reasoningEfforts,
              reasoning,
            }) => ({
              modelId,
              label,
              ...(contextWindowSize !== undefined ? { contextWindowSize } : {}),
              ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
              ...(reasoning !== undefined ? { reasoning } : {}),
            }),
          ),
        };
      },
      async submit(sessionId, request, command) {
        const result = await client.changeModel(
          {
            ...request,
            sessionId,
            idempotencyKey: command.idempotencyKey,
            requestId: managedRequestId(),
          },
          command.signal,
        );
        const selection = modelSelection(result.modelSelection);
        if (
          result.sessionId !== sessionId ||
          !selection ||
          selection.modelId !== request.modelId ||
          selection.reasoningEffort !== request.reasoningEffort ||
          selection.revision <= request.expectedRevision ||
          typeof result.replayed !== 'boolean'
        )
          throw new Error('Model change identity mismatch');
        return {
          sessionId,
          modelSelection: selection,
          replayed: result.replayed,
        };
      },
    },
    contextCompression: {
      async submit(sessionId, request, command) {
        return requireContextCompressionOperation(
          await client.compressContext(
            {
              ...request,
              sessionId,
              idempotencyKey: command.idempotencyKey,
              requestId: managedRequestId(),
            },
            command.signal,
          ),
          sessionId,
        );
      },
      async query(sessionId, operationId, request) {
        const operation = requireContextCompressionOperation(
          await client.queryOperation(
            { sessionId, operationId },
            request.signal,
          ),
          sessionId,
        );
        if (operation.operationId !== operationId)
          throw new Error('Context compression operation identity mismatch');
        return operation;
      },
    },
    actions: {
      responseScope: {
        key: JSON.stringify([
          normalizeProviderBaseUrl(options.baseUrl),
          options.productScope?.trim() || null,
        ]),
        identity: options.productScope?.trim()
          ? options.productScope
          : Symbol(),
      },
      async listPending(sessionId, request) {
        request.signal?.throwIfAborted();
        const actions = new Map<string, ManagedAgentPendingAction>();
        const cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await client.queryActions(
            {
              sessionId,
              limit: 20,
              ...(cursor ? { cursor } : {}),
              ...(request.includeChildren ? { includeChildren: true } : {}),
            },
            request.signal,
          );
          request.signal?.throwIfAborted();
          cursor = collectPendingPage(
            page,
            {
              sessionId,
              ...(request.includeChildren ? { includeChildren: true } : {}),
            },
            cursors,
            actions,
          );
        } while (cursor && !request.signal?.aborted);
        request.signal?.throwIfAborted();
        const rows = [...actions.values()];
        recordExpiredDecisions(provider, rows);
        return rows;
      },
      async listPendingBatch(targets, { signal }) {
        signal?.throwIfAborted();
        const complete = new Map<string, ManagedAgentPendingAction[]>();
        let pending = targets.map((target) => ({
          target: { ...target, cursor: undefined as string | undefined },
          cursors: new Set<string>(),
          actions: new Map<string, ManagedAgentPendingAction>(),
        }));
        while (pending.length) {
          signal?.throwIfAborted();
          let results;
          try {
            ({ results } = await client.queryActionsBatch(
              { targets: pending.map(({ target }) => target), limit: 20 },
              signal,
            ));
            signal?.throwIfAborted();
          } catch (error) {
            if (signal?.aborted) throw signal.reason ?? error;
            if (error instanceof Error && error.name === 'AbortError')
              throw error;
            break;
          }
          if (
            !Array.isArray(results) ||
            results.length !== pending.length ||
            results.some(
              (result, i) => result?.sessionId !== pending[i]!.target.sessionId,
            )
          )
            break;
          const next: typeof pending = [];
          // Consume validated batch pages before any single fallback can suspend the loop.
          const ordered = [...results.entries()].sort(
            ([, left], [, right]) =>
              Number('error' in left) - Number('error' in right),
          );
          for (const [i, result] of ordered) {
            const state = pending[i]!;
            const { target, cursors, actions } = state;
            const { sessionId } = target;
            try {
              const single = 'error' in result;
              if (
                single &&
                ('page' in result || result.error !== 'page_too_large')
              )
                continue;
              do {
                signal?.throwIfAborted();
                const page = single
                  ? await client.queryActions({ ...target, limit: 20 }, signal)
                  : result.page;
                signal?.throwIfAborted();
                const nextCursor = collectPendingPage(
                  page,
                  target,
                  cursors,
                  actions,
                );
                if (nextCursor === undefined) {
                  const rows = [...actions.values()];
                  recordExpiredDecisions(provider, rows);
                  complete.set(sessionId, rows);
                  break;
                }
                target.cursor = nextCursor;
                if (!single) next.push(state);
              } while (single);
            } catch (error) {
              if (signal?.aborted) throw signal.reason ?? error;
              if (error instanceof Error && error.name === 'AbortError')
                throw error;
            }
          }
          pending = next;
        }
        signal?.throwIfAborted();
        return complete;
      },
      async respond(action, response, command) {
        if ((action.kind === 'question') !== (typeof response !== 'string')) {
          throw new Error('Action response kind does not match the request');
        }
        const accepted = await client.respondAction(
          {
            requestId: managedRequestId(),
            idempotencyKey: command.idempotencyKey,
            sessionId: action.sessionId,
            actionId: action.actionId,
            response: {
              inputRevision: action.inputRevision,
              policyRevision: action.policyRevision,
              ...(typeof response === 'string'
                ? { kind: 'permission' as const, optionId: response }
                : response),
            },
          },
          command.signal,
        );
        if (
          (accepted.sessionId !== undefined &&
            accepted.sessionId !== action.sessionId) ||
          (accepted.type !== undefined &&
            accepted.type !== 'action_response') ||
          !accepted.operationId
        ) {
          throw new Error('Managed Agent action response identity mismatch');
        }
        await followResponse(action.sessionId, accepted, command);
      },
      async confirmResponse(sessionId, operationId, command) {
        const operation = await client.queryOperation(
          { sessionId, operationId },
          command.signal,
        );
        if (
          operation.operationId !== operationId ||
          operation.type !== 'action_response' ||
          (operation.sessionId !== undefined &&
            operation.sessionId !== sessionId)
        )
          throw new Error('Managed Agent action response identity mismatch');
        await followResponse(sessionId, operation, command);
      },
    },
    toolDetails: {
      get: (sessionId, itemId, request) =>
        client.getToolDetails(sessionId, itemId, request.signal),
      getBatch: (sessionId, itemIds, request) =>
        client.getToolDetailsBatch(sessionId, itemIds, request.signal),
      maxBatchItems: MANAGED_TOOL_DETAILS_MAX_BATCH_ITEMS,
    },
    terminal: {
      ticket: (sessionId, terminalId, request) =>
        client.terminalTicket(sessionId, terminalId, request.signal),
      webSocketUrl: (sessionId, terminalId) =>
        client.terminalWebSocketUrl(sessionId, terminalId),
    },
    runUserShell: (sessionId, command, request) =>
      client.runUserShell(sessionId, command, request.signal),
    deliverables: {
      query: (sessionId, request) =>
        client.queryDeliverables(
          {
            sessionId,
            ...(request.turnId ? { turnId: request.turnId } : {}),
            ...(request.turnIds ? { turnIds: [...request.turnIds] } : {}),
            ...(request.cursor ? { cursor: request.cursor } : {}),
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
          },
          request.signal,
        ),
      downloadContent: (sessionId, deliverableId, options) =>
        client.fetchDeliverableContent(sessionId, deliverableId, options),
    },
    toolResults: {
      canDownload: saveArtifact !== undefined,
      ...(maxDownloadBytes !== undefined ? { maxDownloadBytes } : {}),
      getResult: (sessionId, itemId, request) =>
        client.getToolResult(sessionId, itemId, request.signal),
      listArtifacts: (sessionId, request) =>
        client.listArtifacts(
          { sessionId, cursor: request.cursor, limit: request.limit },
          request.signal,
        ),
      getArtifact: (sessionId, artifactId, request) =>
        client.getArtifact(sessionId, artifactId, request.signal),
      readRange: (artifact, offset, length, request) =>
        client.readArtifactRange(artifact, offset, length, request.signal),
      async downloadArtifact(artifact, request) {
        if (!saveArtifact) {
          throw new Error('This host does not support streaming downloads');
        }
        await saveArtifact(artifact, {
          signal: request.signal,
          openStream: () => client.openArtifactStream(artifact, request.signal),
        });
      },
    },
    workspaceArtifacts: {
      listArtifacts: (workspaceId, request) =>
        client.listWorkspaceArtifacts(
          { workspaceId, cursor: request.cursor, limit: request.limit },
          request.signal,
        ),
    },
    ...(options.enableWorkspaceBinding
      ? {
          workspaceBinding: {
            agentId,
            modelPresets: options.modelPresets,
            personalWorker: createPersonalWorkerBinding(workerGateway),
            registration: {
              listNodes: (request) => client.listRuntimeNodes(request.signal),
              async checkDirectory(request, options) {
                const checked = await client.checkWorkspaceDirectory(
                  request,
                  options.signal,
                );
                if (checked.nodeId !== request.nodeId)
                  throw new Error('Workspace directory identity mismatch');
                return checked;
              },
              async create(request, command) {
                const operation = await client.registerWorkspace(
                  {
                    ...request,
                    idempotencyKey: command.idempotencyKey,
                    requestId: managedRequestId(),
                  },
                  command.signal,
                );
                if (
                  operation.type !== 'workspace_create' ||
                  !operation.operationId
                )
                  throw new Error('Workspace operation identity mismatch');
                return operation;
              },
              async query(operationId, request) {
                const operation = await client.getWorkspaceOperation(
                  operationId,
                  request.signal,
                );
                if (
                  operation.type !== 'workspace_create' ||
                  operation.operationId !== operationId
                )
                  throw new Error('Workspace operation identity mismatch');
                return operation;
              },
            },
            async list(request) {
              const page = await client.listWorkspaces(
                { cursor: request.cursor, limit: request.limit },
                request.signal,
              );
              return {
                data: page.data,
                defaultWorkspace: page.defaultWorkspace,
                nextCursor: page.nextCursor ?? undefined,
                supported: page.capabilities?.workspaceBinding === true,
                canCreateWorkspace:
                  page.capabilities?.workspaceCreation === true,
                canSelectDirectory:
                  page.capabilities?.workspaceDirectorySelection === true,
                canImportLocalDirectory:
                  page.capabilities?.localDirectoryImport === true,
                ...(page.capabilities?.workspaceRestore === true
                  ? { canRestoreWorkspace: true }
                  : {}),
                supportsApprovalModeSelection:
                  page.capabilities?.approvalModeSelection === true,
                ...(page.capabilities?.githubPrListCache === 1
                  ? { githubPrListCache: true }
                  : {}),
                ...(page.capabilities?.githubPrCiPreview === 1
                  ? { githubPrCiPreview: true }
                  : {}),
                ...(page.capabilities?.githubPrCiPreview === 1 &&
                page.capabilities?.githubPrPreviewCache === 1
                  ? { githubPrPreviewCache: true }
                  : {}),
                artifactLibrary:
                  page.capabilities?.workspaceArtifactLibrary === true,
                workspaceOrder: page.capabilities?.workspaceOrder === true,
              };
            },
            async get(workspaceId, request) {
              return client.getWorkspace(workspaceId, request.signal);
            },
            listRemovedWorkspaces: (request, options) =>
              client.listRemovedWorkspaces(request, options.signal),
            restoreWorkspace: (request, options) =>
              client.restoreWorkspace(request, options.signal),
            renameWorkspace: (workspaceId, displayName) =>
              client.renameWorkspace(workspaceId, displayName),
            removeWorkspace: (workspaceId) =>
              client.removeWorkspace(workspaceId),
            async getOrder(request) {
              const result = await client.getWorkspaceOrder(request.signal);
              return result.workspaceIds;
            },
            async setOrder(workspaceIds, request) {
              const result = await client.setWorkspaceOrder(
                workspaceIds,
                request.signal,
              );
              return result.workspaceIds;
            },
            createWorkspace: (request, command) =>
              client.createWorkspace(
                { ...request, idempotencyKey: command.idempotencyKey },
                command.signal,
              ),
            directories: (request, command) =>
              client.workspaceDirectories(request, command.signal),
            getSessionOptions: (agentId, request) =>
              client.getSessionOptions(
                agentId,
                request.signal,
                request.workspaceId,
              ),
            createEmpty: (
              {
                agentId,
                modelId,
                reasoningEffort,
                memoryStoreId,
                workspaceId,
                cwdRelative,
                approvalMode,
                planMode,
                askUserQuestionEnabled,
                skills,
                extensionPins,
                worktree,
              },
              command,
            ) =>
              createWorkspaceSession(
                {
                  agentId,
                  modelId,
                  reasoningEffort,
                  memoryStoreId,
                  workspaceId,
                  cwdRelative,
                  approvalMode,
                  planMode,
                  askUserQuestionEnabled,
                  skills,
                  extensionPins,
                  worktree,
                },
                command,
              ),
            createSession: createWorkspaceSession,
          },
          sessionWorktrees: {
            options: (request, options) =>
              client.worktreeOptions(request, options.signal),
            list: (workspaceId, options) =>
              client.listSessionWorktrees(workspaceId, options.signal),
            inspect: (workspaceId, worktreeId, options) =>
              client.inspectSessionWorktree(
                workspaceId,
                worktreeId,
                options.signal,
              ),
            cleanup: (workspaceId, worktreeId, options) =>
              client.cleanupSessionWorktree(
                {
                  workspaceId,
                  worktreeId,
                  idempotencyKey: options.idempotencyKey,
                },
                options.signal,
              ),
          },
        }
      : {}),
    sessionImports: {
      create: (request, command) =>
        client.createSessionImport(
          {
            ...request,
            idempotencyKey: command.idempotencyKey,
            requestId: managedRequestId(),
          },
          command.signal,
        ),
      refreshUploadUrls: (request, options) =>
        client.refreshSessionImportUploadUrls(
          { ...request, requestId: managedRequestId() },
          options.signal,
        ),
      start: (request, options) =>
        client.startSessionImport(
          { ...request, requestId: managedRequestId() },
          options.signal,
        ),
      get: (importId, options) =>
        client.getSessionImport(
          { importId, requestId: managedRequestId() },
          options.signal,
        ),
      cancel: (importId, options) =>
        client.cancelSessionImport(
          { importId, requestId: managedRequestId() },
          options.signal,
        ),
    },
    ...(options.discoverWorkspaceGit === true
      ? {
          gitDiscovery: {
            capabilities: client.workspaceGitCapabilities.bind(client),
            previewWorkspaceGit: client.previewWorkspaceGit.bind(client),
            mutateWorkspaceGit: client.mutateWorkspaceGit.bind(client),
            inspectWorkspaceGit: client.inspectWorkspaceGit.bind(client),
            readWorkspaceGit: client.readWorkspaceGit.bind(client),
          },
        }
      : options.enableWorkspaceGit === true
        ? {
            workspaceGit: {
              previewWorkspaceGit: client.previewWorkspaceGit.bind(client),
              mutateWorkspaceGit: client.mutateWorkspaceGit.bind(client),
              readWorkspaceGit: client.readWorkspaceGit.bind(client),
              inspectWorkspaceGit: client.inspectWorkspaceGit.bind(client),
              getWorkspaceGitHubCredentialStatus:
                client.getWorkspaceGitHubCredentialStatus.bind(client),
              setWorkspaceGitHubCredential:
                client.setWorkspaceGitHubCredential.bind(client),
            },
          }
        : {}),
    githubPrs: {
      preview: {
        list: (request, signal) => client.previewPrs(request, signal),
        checks: (request, signal) => client.previewChecks(request, signal),
      },
      bindSessionPr: (request, options) =>
        client.bindSessionPr(request, options.signal),
      unbindSessionPr: (request, options) =>
        client.unbindSessionPr(request, options.signal),
      refreshSessionPrs: (sessionId, options) =>
        client.refreshSessionPrs(sessionId, options.signal),
      async listWorkspacePrs(workspaceId, query, cwdRelative) {
        let raw;
        try {
          raw = await client.listWorkspaceGitHubPrs(
            {
              workspaceId,
              ...(cwdRelative ? { cwdRelative } : {}),
              ...(query?.state ? { state: query.state } : {}),
              ...(query?.author ? { author: query.author } : {}),
              ...(query?.search ? { search: query.search } : {}),
              ...(query?.limit ? { limit: query.limit } : {}),
              ...(query?.cacheMode
                ? {
                    cacheMode: query.cacheMode,
                    ...(query.refresh ? { refresh: true } : {}),
                    ...(query.ifEntryId ? { ifEntryId: query.ifEntryId } : {}),
                  }
                : {}),
            },
            query?.signal,
          );
        } catch (err) {
          rethrowGitHubPrError(err);
        }
        if (
          raw.kind === 'ok' ||
          (query?.cacheMode && raw.kind === 'revalidationTimeout')
        ) {
          const metadata = query?.cacheMode
            ? listCacheMetadata(raw, query.ifEntryId, query?.limit ?? 30)
            : { fetchedAt: Date.now() };
          return {
            v: 1,
            workspaceCwd: workspaceId,
            available: true,
            pullRequests: raw.pullRequests ?? [],
            truncated: Boolean(raw.truncated),
            ...metadata,
            limit: raw.limit ?? query?.limit ?? 30,
          };
        }
        if (raw.kind === 'not_a_repo') {
          return {
            v: 1,
            workspaceCwd: workspaceId,
            available: false,
            pullRequests: [],
            truncated: false,
          };
        }
        const error = new Error(
          raw.message || 'Failed to load GitHub pull requests.',
        ) as Error & { body?: { code?: string; error?: string } };
        error.body = {
          code:
            raw.kind === 'cli_unavailable'
              ? 'github_cli_unavailable'
              : 'github_prs_failed',
          error: raw.message,
        };
        throw error;
      },
      async listWorkspacePrFiles(workspaceId, prNumber, options, cwdRelative) {
        let raw;
        try {
          raw = await client.listWorkspaceGitHubPrFiles(
            {
              workspaceId,
              ...(cwdRelative ? { cwdRelative } : {}),
              number: prNumber,
            },
            options?.signal,
          );
        } catch (err) {
          rethrowGitHubPrError(err);
        }
        if (raw.kind === 'ok') {
          return {
            v: 1,
            workspaceCwd: workspaceId,
            available: true,
            files: raw.files ?? [],
            additions: raw.additions ?? 0,
            deletions: raw.deletions ?? 0,
            hiddenCount: raw.hiddenCount ?? 0,
            headSha: raw.headSha ?? '',
          };
        }
        if (raw.kind === 'not_a_repo') {
          return {
            v: 1,
            workspaceCwd: workspaceId,
            available: false,
            files: [],
            additions: 0,
            deletions: 0,
            hiddenCount: 0,
            headSha: '',
          };
        }
        const error = new Error(
          raw.message || 'Failed to load pull request files.',
        ) as Error & { body?: { code?: string; error?: string } };
        error.body = {
          code:
            raw.kind === 'cli_unavailable'
              ? 'github_cli_unavailable'
              : 'github_pr_files_failed',
          error: raw.message,
        };
        throw error;
      },
      getCredentialStatus: (workspaceId, options) =>
        client.getWorkspaceGitHubCredentialStatus(workspaceId, options?.signal),
      setCredential: (request, options) =>
        client.setWorkspaceGitHubCredential(request, options?.signal),
    },
    async listSessions(request) {
      const page = await client.listSessions(
        {
          cursor: request.cursor,
          limit: request.limit,
          archiveState: request.archiveState,
          titleQuery: request.titleQuery,
        },
        request.signal,
      );
      return {
        sessions: page.data.map(toSessionSummary),
        nextCursor: page.nextCursor ?? undefined,
      };
    },
    async searchSessions(request) {
      const fallbackToTitleList = async () => {
        const limit = request.limit ?? 20;
        const scoped = Boolean(request.unassignedOnly || request.workspaceId);
        const maxPages = scoped ? 5 : 1;
        const matchesScope = (row: JavaAgentSession) =>
          request.unassignedOnly
            ? !row.workspace?.workspaceId
            : request.workspaceId
              ? row.workspace?.workspaceId === request.workspaceId
              : true;

        const filtered: JavaAgentSession[] = [];
        const seenIds = new Set<string>();
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        let pagesFetched = 0;
        let hasMoreUnscanned = false;

        while (pagesFetched < maxPages) {
          const page = await client.listSessions(
            {
              cursor,
              limit,
              archiveState: request.archiveState,
              titleQuery: request.query,
            },
            request.signal,
          );
          pagesFetched += 1;
          let overflowedLimit = false;
          for (const row of page.data) {
            if (!matchesScope(row) || seenIds.has(row.sessionId)) continue;
            if (filtered.length >= limit) {
              overflowedLimit = true;
              break;
            }
            seenIds.add(row.sessionId);
            filtered.push(row);
          }
          const nextCursor = page.nextCursor ?? undefined;
          if (overflowedLimit) {
            hasMoreUnscanned = true;
            break;
          }
          if (!nextCursor) {
            hasMoreUnscanned = false;
            break;
          }
          if (seenCursors.has(nextCursor) || filtered.length >= limit) {
            hasMoreUnscanned = true;
            break;
          }
          seenCursors.add(nextCursor);
          cursor = nextCursor;
          hasMoreUnscanned = true;
        }

        return {
          hits: filtered.map((row) => ({
            session: toSessionSummary(row),
            match: { field: 'title' as const },
          })),
          truncated: hasMoreUnscanned,
        };
      };
      if (contentSearchUnsupported) return fallbackToTitleList();
      try {
        const response = await client.searchSessions(
          {
            query: request.query,
            ...(request.archiveState !== undefined
              ? { archiveState: request.archiveState }
              : {}),
            ...(request.unassignedOnly
              ? { unassignedOnly: true }
              : request.workspaceId
                ? { workspaceId: request.workspaceId }
                : {}),
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
          },
          request.signal,
        );
        return {
          hits: response.data.map((hit) => ({
            session: toSessionSummary(hit.session),
            match: {
              field: hit.match.field,
              ...(typeof hit.match.snippet === 'string'
                ? { snippet: hit.match.snippet }
                : {}),
              ...(typeof hit.match.matchStart === 'number'
                ? { matchStart: hit.match.matchStart }
                : {}),
              ...(typeof hit.match.matchEnd === 'number'
                ? { matchEnd: hit.match.matchEnd }
                : {}),
              ...(hit.match.role === 'user' || hit.match.role === 'assistant'
                ? { role: hit.match.role }
                : {}),
            },
          })),
          truncated: response.truncated,
        };
      } catch (failure) {
        if (
          failure instanceof JavaManagedAgentHttpError &&
          (failure.status === 404 ||
            failure.status === 405 ||
            failure.status === 501)
        ) {
          contentSearchUnsupported = true;
          return fallbackToTitleList();
        }
        throw failure;
      }
    },
    async getSession(sessionId, request) {
      const session = await client.getSession(sessionId, request.signal);
      const summary = toSessionSummary(session);
      const workerEnvironment = session.environment?.workerEnvironment;
      if (workerEnvironment) {
        summary.workerEnvironment = workerEnvironment;
      }
      return summary;
    },
    async getTranscript(sessionId, request) {
      const transcript = await client.getTranscript(
        {
          sessionId,
          cursor: request.before,
          limit: request.limit,
        },
        request.signal,
      );
      if (
        !Number.isSafeInteger(transcript.coveredSequence) ||
        transcript.coveredSequence < 0
      ) {
        throw new Error('Invalid message transcript coverage.');
      }
      const itemEvents = transcript.items.flatMap(projectJavaAgentItem);
      const tailEvents = transcript.events.flatMap((event) => {
        const projected = projectJavaAgentEvent(event);
        return projected ? [projected] : [];
      });
      return {
        events: [...itemEvents, ...tailEvents].sort(
          (left, right) => left.id - right.id,
        ),
        olderCursor: transcript.olderCursor ?? undefined,
        lastEventId: transcript.coveredSequence,
        history: 'items',
      };
    },
    async createSession(request, command) {
      const result = await client.createSession(
        {
          requestId: managedRequestId(),
          idempotencyKey: command.idempotencyKey,
          agentId,
          title: titleFor(request.text),
          ...(request.memoryStoreId === undefined
            ? {}
            : { memoryStoreId: request.memoryStoreId }),
          ...(request.askUserQuestionEnabled === undefined
            ? {}
            : { askUserQuestionEnabled: request.askUserQuestionEnabled }),
          input: request.input ?? [{ type: 'input_text', text: request.text }],
          metadata: { clientId: command.clientId },
        },
        command.signal,
      );
      if (!result.turnId) {
        throw new Error('Managed Agent create response is missing turnId');
      }
      return { sessionId: result.sessionId, turnId: result.turnId };
    },
    async submitPrompt(sessionId, request, command) {
      const result = await client.submitTurn(
        {
          requestId: managedRequestId(),
          idempotencyKey: command.idempotencyKey,
          sessionId,
          input: request.input ?? [{ type: 'input_text', text: request.text }],
          metadata: { clientId: command.clientId },
        },
        command.signal,
      );
      if (
        result.sessionId !== sessionId ||
        !result.turnId ||
        !result.operationId
      ) {
        throw new Error(
          'Managed Agent submit response is missing admission identity',
        );
      }
      return {
        sessionId,
        turnId: result.turnId,
        operationId: result.operationId,
      };
    },
    async cancel(sessionId, turnId, command) {
      const result = await client.cancelTurn(
        {
          requestId: managedRequestId(),
          idempotencyKey: command.idempotencyKey,
          sessionId,
          turnId,
        },
        command.signal,
      );
      if (
        result.sessionId !== sessionId ||
        result.turnId !== turnId ||
        !result.operationId
      ) {
        throw new Error('Managed Turn cancellation identity mismatch');
      }
      return { sessionId, turnId, operationId: result.operationId };
    },
    async *subscribeEvents(sessionId, request) {
      for await (const event of client.streamEvents(
        { sessionId, afterSequence: request.lastEventId },
        request.signal,
        request.onEstablished,
        request.onAlive,
      )) {
        if (isJavaAgentResyncRequired(event)) {
          // Events after the cursor are gone: reload the transcript.
          yield {
            id: request.lastEventId ?? 0,
            at: Date.now(),
            type: 'stream_gap',
            sessionId,
            turnId: '',
            data: event,
          };
          return;
        }
        const projected = projectJavaAgentEvent(event);
        if (projected) yield projected;
      }
    },
  };
  return provider;
}

function toManagedRetryStatus(
  turn: JavaAgentSession['activeTurn'],
): ManagedAgentSessionSummary['retryStatus'] {
  const status = turn?.status.toLowerCase();
  if (
    !turn ||
    (status !== 'accepted' && status !== 'running') ||
    typeof turn.retryCount !== 'number' ||
    !Number.isFinite(turn.retryCount)
  ) {
    return undefined;
  }
  const attempt = Math.trunc(turn.retryCount);
  if (attempt <= 0) {
    return undefined;
  }
  const retryAt =
    typeof turn.retryAfter === 'number' && Number.isFinite(turn.retryAfter)
      ? turn.retryAfter
      : 0;
  return {
    attempt,
    maxRetries: 0,
    delayMs: 0,
    retryAt,
  };
}

function toSessionSummary(
  session: JavaAgentSession,
): ManagedAgentSessionSummary {
  const turnStatus = session.activeTurn?.status.toLowerCase();
  const recoveryBlocked = turnStatus === 'recovery_blocked';
  const runtimeState = toRuntimeState(session.environment?.state);
  const phase = toPhase(turnStatus, runtimeState);
  const lastTurnStartedAt =
    typeof session.activeTurn?.submittedAt === 'number' &&
    Number.isFinite(session.activeTurn.submittedAt)
      ? session.activeTurn.submittedAt
      : undefined;
  const retryStatus = toManagedRetryStatus(session.activeTurn);
  const queuedMessageCount =
    typeof session.queuedMessageCount === 'number' &&
    Number.isFinite(session.queuedMessageCount) &&
    session.queuedMessageCount > 0
      ? Math.trunc(session.queuedMessageCount)
      : undefined;
  const hasRunningBackgroundTasks =
    session.hasRunningBackgroundTasks === true ? true : undefined;
  const childSessionCount =
    typeof session.childSessionCount === 'number' &&
    Number.isFinite(session.childSessionCount) &&
    session.childSessionCount > 0
      ? Math.trunc(session.childSessionCount)
      : undefined;
  const active =
    turnStatus !== undefined &&
    !['completed', 'failed', 'cancelled', 'recovery_blocked'].includes(
      turnStatus,
    );
  const sessionActive = session.status.toLowerCase() === 'active';
  // A bound Session takes later Turns only from the caller the service
  // allows; everything else about a bound Session stays read-only.
  const workspaceTurns =
    Boolean(session.workspace) && session.capabilities?.workspaceTurns === true;
  const errorCode =
    session.activeTurn?.errorCode ?? session.environment?.errorCode;
  const observation = modelContext(session.modelContext);
  const selectedModel = modelSelection(session.modelSelection);
  return {
    sessionId: session.sessionId,
    agentId: session.agentId,
    ...(typeof session.planMode === 'boolean'
      ? { planMode: session.planMode }
      : {}),
    ...(typeof session.planModeSupported === 'boolean'
      ? { planModeSupported: session.planModeSupported }
      : {}),
    ...(isManagedApprovalMode(session.approvalMode)
      ? { approvalMode: session.approvalMode }
      : {}),
    ...(isManagedApprovalMode(session.initialApprovalMode)
      ? { initialApprovalMode: session.initialApprovalMode }
      : {}),
    ...(Number.isSafeInteger(session.approvalRevision) &&
    Number(session.approvalRevision) >= 0
      ? { approvalRevision: session.approvalRevision }
      : {}),
    ...(observation ? { modelContext: observation } : {}),
    ...(selectedModel ? { modelSelection: selectedModel } : {}),
    compactionRevision: session.compactionRevision ?? 0,
    ...(session.contextCompressionOperationId
      ? { contextCompressionOperationId: session.contextCompressionOperationId }
      : {}),
    lifecycleStatus: session.status.toLowerCase(),
    lastSequence: session.lastSequence,
    lifecycleOperation: session.lifecycleOperation,
    activeTurnId: session.activeTurn?.turnId,
    ...(session.recovery ? { recovery: session.recovery } : {}),
    title: session.title || session.sessionId,
    workspace: session.workspace,
    pendingApproval: session.pendingApproval,
    pendingQuestion: session.pendingQuestion,
    ...(session.worktree ? { worktree: session.worktree } : {}),
    ...(Array.isArray(session.prs) && session.prs.length > 0
      ? { prs: session.prs }
      : {}),
    ...(lastTurnStartedAt !== undefined ? { lastTurnStartedAt } : {}),
    ...(retryStatus ? { retryStatus } : {}),
    ...(queuedMessageCount !== undefined ? { queuedMessageCount } : {}),
    ...(hasRunningBackgroundTasks ? { hasRunningBackgroundTasks } : {}),
    ...(childSessionCount !== undefined ? { childSessionCount } : {}),
    createdAt: session.createdAt,
    admittedAt: session.activeTurn?.submittedAt ?? session.createdAt,
    updatedAt: session.updatedAt,
    phase,
    runtimeReady: runtimeState === 'ready',
    runtimeState,
    capabilities: {
      ...(session.capabilities?.sessionClose === true
        ? { sessionClose: true }
        : {}),
      ...(session.capabilities?.sessionArchive === true
        ? { sessionArchive: true }
        : {}),
      ...(session.capabilities?.sessionUnarchive === true
        ? { sessionUnarchive: true }
        : {}),
      ...(session.capabilities?.sessionDelete === true
        ? { sessionDelete: true }
        : {}),
      ...(session.capabilities?.rename === true ? { canRename: true } : {}),
      ...(session.capabilities?.tasks === true ? { tasks: true } : {}),
      ...(session.capabilities?.diagnostics === true
        ? { diagnostics: true }
        : {}),
      ...(session.capabilities?.componentTimings === true
        ? { componentTimings: true }
        : {}),
      ...(session.capabilities?.artifacts === true ? { artifacts: true } : {}),
      ...(session.capabilities?.btw === true ? { btw: true } : {}),
      ...(session.capabilities?.recap === true ? { recap: true } : {}),
      ...(session.capabilities?.terminal !== undefined
        ? { terminal: session.capabilities.terminal }
        : {}),
      ...(session.capabilities?.userShell !== undefined
        ? { userShell: session.capabilities.userShell }
        : {}),
      ...(session.capabilities?.clientFiles === true
        ? { clientFiles: true }
        : {}),
      ...(typeof session.capabilities?.foregroundShell === 'boolean'
        ? { foregroundShell: session.capabilities.foregroundShell }
        : {}),
      canSend:
        sessionActive &&
        !active &&
        !session.contextCompressionOperationId &&
        !recoveryBlocked &&
        session.recovery?.nextTurnAllowed !== false &&
        (!session.workspace ||
          (workspaceTurns && session.capabilities?.foregroundShell !== false)),
      // The creator may cancel a running bound Turn after the Workspace stops
      // admitting new work, so cancel is not tied to workspaceTurns; the
      // server refuses anyone else.
      canCancel:
        sessionActive &&
        (active || recoveryBlocked) &&
        turnStatus !== 'cancelling' &&
        session.recovery?.actions.cancel !== false,
      ...(workspaceTurns ? { workspaceTurns: true } : {}),
      ...(session.capabilities?.modelChange === true
        ? { modelChange: true }
        : {}),
      ...(session.capabilities?.contextCompression === true
        ? { contextCompression: true }
        : {}),
      ...(session.capabilities?.approvalModeChange === true
        ? { approvalModeChange: true }
        : {}),
      ...(session.capabilities?.actions === true ? { actions: true } : {}),
      ...(session.capabilities?.actionQueryBatch === true
        ? { actionQueryBatch: true }
        : {}),
      ...(session.capabilities?.childAgents === true
        ? { childAgents: true }
        : {}),
      ...(session.capabilities?.inputAttachments === true
        ? { inputAttachments: true }
        : {}),
    },
    ...(errorCode ? { failure: { code: errorCode, message: errorCode } } : {}),
  };
}

function modelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Boolean(value.trim()) &&
    new TextEncoder().encode(value).length <= 512 &&
    !Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || (code >= 127 && code <= 159);
    })
  );
}

const reasoningEffort = isManagedReasoningEffort;

function validModelOptions(models: ManagedModelPreferencesSnapshot['models']) {
  return (
    Array.isArray(models) &&
    models.every(
      (item) =>
        modelId(item?.modelId) &&
        typeof item.label === 'string' &&
        item.label.trim() &&
        (item.contextWindowSize === undefined ||
          (typeof item.contextWindowSize === 'number' &&
            Number.isSafeInteger(item.contextWindowSize) &&
            item.contextWindowSize >= 1)) &&
        (item.reasoningEfforts === undefined ||
          (Array.isArray(item.reasoningEfforts) &&
            item.reasoningEfforts.every(reasoningEffort) &&
            new Set(item.reasoningEfforts).size ===
              item.reasoningEfforts.length)),
    ) &&
    new Set(models.map((item) => item.modelId)).size === models.length
  );
}

function validatePreferences(snapshot: ManagedModelPreferencesSnapshot) {
  if (
    !validModelOptions(snapshot.models) ||
    [snapshot.user, snapshot.workspace].some(
      (selection) =>
        selection !== undefined &&
        (!modelId(selection.modelId) ||
          (selection.reasoningEffort !== undefined &&
            !reasoningEffort(selection.reasoningEffort))),
    )
  )
    throw new Error('Invalid Managed model preferences');
  return snapshot;
}

function modelSelection(value: unknown): ManagedModelSelection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = value as Record<string, unknown>;
  const effort = data['reasoningEffort'];
  if (
    !Number.isSafeInteger(data['revision']) ||
    Number(data['revision']) < 0 ||
    (data['modelId'] !== undefined && !modelId(data['modelId'])) ||
    (Number(data['revision']) > 0 && data['modelId'] === undefined) ||
    (effort !== undefined &&
      ((effort !== 'none' && !reasoningEffort(effort)) ||
        data['modelId'] === undefined))
  )
    return undefined;
  return {
    revision: Number(data['revision']),
    ...(modelId(data['modelId']) ? { modelId: data['modelId'] } : {}),
    ...(effort === 'none' || reasoningEffort(effort)
      ? { reasoningEffort: effort }
      : {}),
  };
}

function modelContext(value: unknown): ManagedModelContext | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = value as Record<string, unknown>;
  if (
    typeof data['modelId'] !== 'string' ||
    !data['modelId'].trim() ||
    typeof data['observedAt'] !== 'number' ||
    !Number.isSafeInteger(data['observedAt']) ||
    data['observedAt'] < 0
  )
    return undefined;
  const inputTokens = data['inputTokens'];
  const contextWindowSize = data['contextWindowSize'];
  return {
    modelId: data['modelId'],
    observedAt: data['observedAt'],
    ...(typeof inputTokens === 'number' &&
    Number.isSafeInteger(inputTokens) &&
    inputTokens >= 0
      ? { inputTokens }
      : {}),
    ...(typeof contextWindowSize === 'number' &&
    Number.isSafeInteger(contextWindowSize) &&
    contextWindowSize > 0
      ? { contextWindowSize }
      : {}),
  };
}

function requireContextCompressionOperation(
  operation: Awaited<ReturnType<JavaManagedAgentClient['queryOperation']>>,
  sessionId: string,
) {
  if (
    operation.type !== 'context_compression' ||
    operation.sessionId !== sessionId ||
    !operation.operationId ||
    !Number.isSafeInteger(operation.expectedCompactionRevision) ||
    operation.expectedCompactionRevision < 0 ||
    !['pending', 'running', 'recovery_blocked', 'completed', 'failed'].includes(
      operation.status,
    )
  )
    throw new Error('Context compression operation identity mismatch');
  return operation;
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidActionOption(option: unknown): boolean {
  if (!option || typeof option !== 'object') return false;
  const value = option as Record<string, unknown>;
  return (
    isNonBlankString(value['id']) &&
    isNonBlankString(value['label']) &&
    (value['description'] === undefined ||
      typeof value['description'] === 'string') &&
    (value['recommended'] === undefined ||
      typeof value['recommended'] === 'boolean')
  );
}

function isValidActionSource(source: unknown): boolean {
  if (!source || typeof source !== 'object') return false;
  const value = source as Record<string, unknown>;
  const kind = value['kind'];
  return (
    typeof kind === 'string' &&
    ['tool_call', 'automation_run', 'team_plan', 'user_operation'].includes(
      kind,
    ) &&
    isNonBlankString(value['id'])
  );
}

function collectPendingPage(
  page: JavaAgentActionPage,
  scope: { sessionId: string; includeChildren?: boolean },
  cursors: Set<string>,
  actions: Map<string, ManagedAgentPendingAction>,
): string | undefined {
  if (
    !Array.isArray(page?.data) ||
    page.data.length > 20 ||
    typeof page.hasMore !== 'boolean'
  ) {
    throw new Error('Invalid Action page');
  }
  for (const action of page.data) {
    if (
      action?.state === 'decided' ||
      action?.state === 'cancelled' ||
      action?.state === 'expired'
    ) {
      continue;
    }
    if (
      !isNonBlankString(action?.sessionId) ||
      !isNonBlankString(action?.actionId) ||
      (!scope.includeChildren && action.sessionId !== scope.sessionId) ||
      (action.turnId !== undefined && !isNonBlankString(action.turnId)) ||
      !isValidActionSource(action.source) ||
      !['permission', 'question'].includes(action.kind) ||
      !['requested', 'decided', 'cancelled', 'expired'].includes(
        action.state,
      ) ||
      !Number.isFinite(action.createdAt) ||
      !Number.isFinite(action.expiresAt) ||
      !Number.isSafeInteger(action.inputRevision) ||
      !isNonBlankString(action.functionCallId) ||
      !isNonBlankString(action.policyRevision) ||
      !isNonBlankString(action.toolName) ||
      (action.kind === 'question'
        ? !Array.isArray(action.questions) ||
          (action.state === 'requested' && action.questions.length === 0) ||
          action.questions.some(
            (question) =>
              !question ||
              !isNonBlankString(question.id) ||
              !isNonBlankString(question.prompt) ||
              typeof question.required !== 'boolean' ||
              typeof question.multiple !== 'boolean' ||
              typeof question.allowText !== 'boolean' ||
              !Array.isArray(question.options) ||
              question.options.length === 0 ||
              question.options.some((option) => !isValidActionOption(option)),
          )
        : !Array.isArray(action.options) ||
          action.options.length === 0 ||
          action.options.some((option) => !isValidActionOption(option)) ||
          ('inputPreview' in action &&
            action.inputPreview !== undefined &&
            (typeof action.inputPreview !== 'object' ||
              action.inputPreview === null ||
              typeof action.inputPreview.text !== 'string' ||
              typeof action.inputPreview.truncated !== 'boolean' ||
              !Number.isFinite(action.inputPreview.byteLength))))
    ) {
      throw new Error('Invalid Action');
    }
    for (const item of toPendingAction(action)) {
      actions.set(`${item.sessionId}:${item.actionId}`, item);
    }
  }
  if (!page.hasMore) return undefined;
  const cursor = page.nextCursor;
  if (
    typeof cursor !== 'string' ||
    !cursor.trim() ||
    cursor.length > 512 ||
    cursors.has(cursor)
  ) {
    throw new Error('Invalid Action cursor');
  }
  cursors.add(cursor);
  return cursor;
}

function toPendingAction(action: JavaAgentAction): ManagedAgentPendingAction[] {
  if (action.state !== 'requested') return [];
  return [
    {
      actionId: action.actionId,
      sessionId: action.sessionId,
      ...(action.turnId ? { turnId: action.turnId } : {}),
      functionCallId: action.functionCallId,
      toolName: action.toolName,
      inputRevision: action.inputRevision,
      policyRevision: action.policyRevision,
      createdAt: action.createdAt,
      expiresAt: action.expiresAt,
      ...(action.responseFailureCode
        ? { responseFailureCode: action.responseFailureCode }
        : {}),
      ...(action.kind === 'question'
        ? { kind: 'question' as const, questions: action.questions }
        : {
            options: action.options.map(({ id, label }) => ({ id, label })),
            ...(action.inputPreview
              ? { inputPreview: action.inputPreview }
              : {}),
          }),
    },
  ];
}

function toRuntimeState(value: string | undefined): ManagedAgentRuntimeState {
  const normalized = value?.toLowerCase();
  return normalized === 'starting' ||
    normalized === 'ready' ||
    normalized === 'failed'
    ? normalized
    : 'unknown';
}

function toPhase(
  turnStatus: string | undefined,
  runtimeState: ManagedAgentRuntimeState,
): ManagedAgentSessionPhase {
  if (turnStatus === 'completed') return 'completed';
  if (turnStatus === 'failed' || turnStatus === 'recovery_blocked') {
    return 'failed';
  }
  if (turnStatus === 'cancelled') return 'cancelled';
  if (turnStatus === 'cancelling') return 'cancelling';
  if (
    turnStatus === 'running' ||
    turnStatus === 'in_progress' ||
    turnStatus === 'requires_action'
  ) {
    return 'agent_running';
  }
  if (turnStatus === 'accepted' || turnStatus === 'queued') {
    return runtimeState === 'starting' ? 'runtime_starting' : 'admitted';
  }
  return turnStatus === undefined ? 'created' : 'admitted';
}

function titleFor(text: string): string {
  // The server refuses C0 control characters and DEL in a title; pasted
  // terminal output carries ANSI escapes verbatim, so fold them to spaces
  // beside the whitespace collapse instead of failing the Session create.
  const title = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  // Slice by code point: a code-unit cut can leave a lone high surrogate, which
  // no store column keeps, so the server would persist it as '?'.
  const units = Array.from(title);
  return units.length <= 80 ? title : `${units.slice(0, 77).join('')}...`;
}

function requireTaskCancelOperation(
  operation: Awaited<ReturnType<JavaManagedAgentClient['queryOperation']>>,
  sessionId: string,
  taskId: string,
): ManagedTaskCancelOperation {
  if (
    operation.type !== 'task_cancel' ||
    operation.sessionId !== sessionId ||
    operation.taskId !== taskId ||
    !operation.operationId ||
    operation.status === 'cancelled'
  )
    throw new Error('Task cancel operation identity mismatch');
  return operation as ManagedTaskCancelOperation;
}

function requireMcpManagementSnapshot(
  snapshot: ManagedMcpManagementSnapshot,
  sessionId: string,
): ManagedMcpManagementSnapshot {
  if (
    snapshot.sessionId !== sessionId ||
    !Number.isSafeInteger(snapshot.revision) ||
    snapshot.revision < 0 ||
    typeof snapshot.supported !== 'boolean' ||
    !Array.isArray(snapshot.servers) ||
    !Array.isArray(snapshot.availableServers)
  )
    throw new Error('Managed MCP Session identity mismatch');
  return snapshot;
}

function normalizeProviderBaseUrl(baseUrl: string): string {
  const base = new URL(
    baseUrl,
    typeof window === 'undefined' ? 'http://localhost' : window.location.origin,
  );
  base.search = '';
  base.hash = '';
  return `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
}

function storageKey(options: JavaManagedAgentProviderOptions): string {
  const baseKey = normalizeProviderBaseUrl(options.baseUrl);
  const scope = options.productScope ?? 'default';
  const prefix = `${baseKey}:managed:${scope}`;
  return options.enableWorkspaceBinding
    ? JSON.stringify([
        baseKey,
        scope,
        options.agentId ?? 'qwen-code',
        'workspace-binding-v1',
      ])
    : prefix;
}
