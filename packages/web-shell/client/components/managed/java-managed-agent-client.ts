import type {
  DaemonGitHubPullRequest,
  DaemonGitHubPullRequestFile,
  DaemonSessionPrInfo,
} from '@qwen-code/sdk/daemon';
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
import type { components } from './generated/managed-agent-api';
import {
  InvalidWorkspaceGitCapabilitiesError,
  normalizeGitCwd,
} from './managed-workspace-git';
import type {
  ControlRequest,
  ControlResult,
  Preview,
  GitScope,
  Locator,
  Query,
  Result,
} from './managed-workspace-git';
import type {
  Request as InspectRequest,
  Result as InspectResult,
} from './git/changes/SessionChanges';
import type { ManagedMcpManagementSnapshot } from './managed-mcp-management-types';
import type {
  ManagedAgentSessionSummary,
  ManagedWorkspaceFileQueryRequest,
  ManagedWorkspaceFileReadRequest,
  ManagedWorkspaceFileSaveRequest,
  ManagedWorkspaceFileUploadRequest,
} from './managed-agent-provider';
import type {
  ManagedArtifact,
  ManagedArtifactPage,
  ManagedArtifactResponse,
  ManagedToolResultResponse,
} from './managed-tool-result-types';
import type {
  ManagedDeliverableArtifactPage,
  ManagedDeliverableContentOptions,
  ManagedDeliverableQueryRequest,
} from './managed-deliverables-types';
import type {
  ManagedSideQuery,
  ManagedSideQueryContext,
  ManagedSideQueryCreate,
  ManagedSideQueryPage,
} from './managed-side-query-types';
import type {
  ManagedStatusChannelRetryRequest,
  ManagedStatusChannelRetryResult,
  ManagedStatusIncidentsQuery,
  ManagedStatusIncidentsResponse,
  ManagedStatusPerformanceQuery,
  ManagedStatusPerformanceResponse,
  ManagedStatusSessionsQuery,
  ManagedStatusSessionsResponse,
  ManagedStatusSummary,
  ManagedStatusSummaryQuery,
  ManagedStatusUsageQuery,
  ManagedStatusUsageResponse,
} from './status/managed-status-types';
import {
  adaptManagedStatusChannelRetry,
  adaptManagedStatusIncidents,
  adaptManagedStatusPerformance,
  adaptManagedStatusSessions,
  adaptManagedStatusSummary,
  adaptManagedStatusUsage,
} from './status/managed-status-wire-adapter';
import { nextFrameBoundary, parseEventFrameFields } from './managed-sse-fields';

type Schemas = components['schemas'];

export type JavaAgentTurn = Schemas['WebShellTurn'];

export interface JavaAgentEnvironment {
  environmentId?: string;
  state?: string;
  errorCode?: string;
  workerEnvironment?: ManagedAgentSessionSummary['workerEnvironment'] | null;
}

export type JavaAgentSession = Omit<
  Schemas['WebShellSession'],
  'environment' | 'prs'
> & {
  environment?: JavaAgentEnvironment | null;
  prs?: DaemonSessionPrInfo[] | null;
};

export interface ManagedSessionPrsResponse {
  sessionId: string;
  prs: DaemonSessionPrInfo[];
}

export interface ManagedWorkspaceGitHubCredentialStatus {
  workspaceId: string;
  configured: boolean;
  source: 'workspace' | 'channel' | 'local_gh' | 'none';
  host?: string | null;
  localGhFallbackEnabled: boolean;
}

export type ManagedWorkspaceGitHubPrListRaw =
  Schemas['WebShellWorkspaceGitHubPrListResponse'] & {
    pullRequests?: DaemonGitHubPullRequest[];
  };

export interface ManagedWorkspaceGitHubPrFilesRaw {
  protocolVersion?: number;
  kind: string;
  files?: DaemonGitHubPullRequestFile[];
  hiddenCount?: number;
  additions?: number;
  deletions?: number;
  headSha?: string;
  message?: string;
}

export type JavaAgentWorkspace = Schemas['WebShellWorkspace'];
export type ManagedModelHealthQueryRequest =
  Schemas['WebShellModelHealthQueryRequest'];
export type ManagedModelHealthSnapshotResponse =
  Schemas['ManagedModelHealthSnapshot'];

export type JavaAgentWorkspacePage = Schemas['WebShellWorkspacePage'];

export type JavaAgentSessionPage = Omit<
  Schemas['WebShellSessionPage'],
  'data'
> & {
  data: JavaAgentSession[];
};

export type JavaAgentSessionSearchHit = Omit<
  Schemas['WebShellSessionSearchHit'],
  'session'
> & {
  session: JavaAgentSession;
};

export type JavaAgentSessionSearchResponse = Omit<
  Schemas['WebShellSessionSearchResponse'],
  'data'
> & {
  data: JavaAgentSessionSearchHit[];
};

export type JavaAgentEvent = Schemas['WebShellEvent'];

export type JavaAgentConfirmExternalReattachRequest =
  Schemas['WebShellConfirmExternalReattachRequest'];

export type JavaAgentExternalReattachResult = Schemas['ExternalReattachResult'];

export type JavaAgentResyncRequired = Schemas['WebShellResyncRequired'];

export type JavaAgentTerminalTicket = Schemas['WebShellTerminalTicket'];

const RESYNC_REQUIRED = 'agent.session.resync_required';

// Corrupt frames tolerated in a row before the stream resyncs past the
// poisoned run. Only a decoded event resets the count: heartbeats must not
// dilute a stream that serves nothing but corrupt frames.
const MAX_CONSECUTIVE_CORRUPT_FRAMES = 3;
// Skip warnings are rate-limited per connection: the first carries the frame
// identity, and alternating corruption would otherwise log at stream rate.
const SKIP_LOG_EVERY = 50;

// The only corrupt frames a skip can survive: delta text the durable
// snapshot re-assembles. Anything else resyncs — a lost approval update
// leaves the Hosted approval unreachable, a lost turn terminal leaves the
// last message streaming forever, a lost turn.accepted drops the user's own
// prompt, a lost stream.reconciled keeps retracted text on screen, and an
// unknown name is by definition one the panel has not budgeted for.
export const SKIP_ON_CORRUPT: ReadonlySet<string> = new Set([
  'item.output_text.delta',
  'item.reasoning.delta',
]);

export function isJavaAgentResyncRequired(
  frame: JavaAgentEvent | JavaAgentResyncRequired,
): frame is JavaAgentResyncRequired {
  return frame.type === RESYNC_REQUIRED && !('sequence' in frame);
}

export type JavaAgentContentPart = Schemas['WebShellContentPart'];

export type JavaAgentItem = Schemas['WebShellItem'];

export type JavaAgentCommandAdmission = Schemas['WebShellAdmission'];
export type JavaAgentTurnAdmission = Schemas['WebShellTurnAdmission'];

export type JavaAgentTranscript = Schemas['WebShellTranscript'];
export type JavaAgentAction = Schemas['WebShellAction'];
export type JavaAgentActionPage = Schemas['WebShellActionPage'];

export interface JavaManagedAgentClientOptions {
  baseUrl: string;
  getHeaders?: () => HeadersInit | Promise<HeadersInit>;
  credentials?: RequestCredentials;
  fetch?: typeof fetch;
}

export class JavaManagedAgentHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly serverMessage: string | undefined,
    readonly requestId?: string,
    readonly traceId?: string,
    readonly removedWorkspaceId?: string,
  ) {
    super(serverMessage || `Managed Agent request failed (${status})`);
    this.name = 'JavaManagedAgentHttpError';
  }
}

const API_PREFIX = '/api/agent/web-shell/v1';

export class JavaManagedAgentClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly credentials: RequestCredentials;

  constructor(private readonly options: JavaManagedAgentClientOptions) {
    const base = new URL(
      options.baseUrl,
      typeof window === 'undefined'
        ? 'http://localhost'
        : window.location.origin,
    );
    base.search = '';
    base.hash = '';
    this.baseUrl = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.credentials = options.credentials ?? 'include';
  }

  listSessions(
    request: Schemas['WebShellListRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentSessionPage> {
    return this.post('/sessions/query', request, signal);
  }

  searchSessions(
    request: Schemas['WebShellSessionSearchRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentSessionSearchResponse> {
    return this.post('/sessions/search', request, signal);
  }

  getSession(sessionId: string, signal?: AbortSignal) {
    return this.post<JavaAgentSession>('/sessions/get', { sessionId }, signal);
  }

  terminalTicket(
    sessionId: string,
    terminalId: string,
    signal?: AbortSignal,
  ): Promise<JavaAgentTerminalTicket> {
    return this.post(
      '/sessions/terminal-ticket',
      { sessionId, terminalId },
      signal,
    );
  }

  async runUserShell(
    sessionId: string,
    command: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.post('/sessions/shell', { sessionId, command }, signal);
  }

  terminalWebSocketUrl(sessionId: string, terminalId: string): string {
    const url = new URL(
      `${this.baseUrl}${API_PREFIX}/sessions/${encodeURIComponent(sessionId)}/terminal`,
    );
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('terminalId', terminalId);
    url.searchParams.set('replay', '1');
    return url.toString();
  }

  getRecovery(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['SessionRecovery']>(
      '/session-recovery/query',
      { sessionId },
      signal,
    );
  }

  recheckRecovery(sessionId: string, turnId: string, signal?: AbortSignal) {
    return this.post<Schemas['SessionRecovery']>(
      '/session-recovery/recheck',
      { sessionId, turnId },
      signal,
    );
  }

  async confirmSessionReattach(
    request: JavaAgentConfirmExternalReattachRequest,
    signal?: AbortSignal,
  ): Promise<JavaAgentExternalReattachResult> {
    const response = await this.request(
      '/session-recovery/confirm-reattach',
      request,
      signal,
      false,
    );
    const result = (await response.json()) as JavaAgentExternalReattachResult;
    if (
      response.headers.get('x-qwen-idempotent-replay') === 'true' &&
      !result.replayed
    ) {
      return { ...result, replayed: true };
    }
    return result;
  }

  async renameSession(
    request: Schemas['WebShellRenameRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellRenameResult']> {
    const response = await this.request(
      '/sessions/rename',
      request,
      signal,
      false,
    );
    if (response.status !== 200) {
      throw new JavaManagedAgentHttpError(
        response.status,
        'session_rename_unconfirmed',
        'Managed Agent rename was not confirmed',
      );
    }
    return (await response.json()) as Schemas['WebShellRenameResult'];
  }

  listWorkspaces(
    request: Schemas['WebShellWorkspaceQueryRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentWorkspacePage> {
    return this.post('/workspaces/query', request, signal);
  }

  getWorkspace(workspaceId: string, signal?: AbortSignal) {
    return this.post<JavaAgentWorkspace>(
      '/workspaces/get',
      { workspaceId },
      signal,
    );
  }

  getWorkspaceOrder(
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellWorkspaceOrder']> {
    return this.post('/workspaces/order/query', {}, signal);
  }

  setWorkspaceOrder(
    workspaceIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellWorkspaceOrder']> {
    return this.post(
      '/workspaces/order/set',
      { workspaceIds: [...workspaceIds] },
      signal,
    );
  }

  bindSessionPr(
    request: {
      sessionId: string;
      ref?: string;
      number?: number;
      url?: string;
      state?: 'open' | 'merged' | 'closed';
      headRefName?: string;
      baseRefName?: string;
      isDraft?: boolean;
      role?: 'author' | 'review' | 'watch';
    },
    signal?: AbortSignal,
  ): Promise<ManagedSessionPrsResponse> {
    return this.post('/sessions/prs/bind', request, signal);
  }

  unbindSessionPr(
    request: { sessionId: string; number: number; url?: string },
    signal?: AbortSignal,
  ): Promise<ManagedSessionPrsResponse> {
    return this.post('/sessions/prs/unbind', request, signal);
  }

  refreshSessionPrs(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<ManagedSessionPrsResponse> {
    return this.post('/sessions/prs/refresh', { sessionId }, signal);
  }

  async inspectWorkspaceGit(
    request: InspectRequest,
    signal?: AbortSignal,
  ): Promise<InspectResult> {
    const result = await this.post<InspectResult>(
      '/workspaces/git/inspect',
      request,
      signal,
    );
    if (result?.operation !== request.operation || result?.data?.v !== 1) {
      throw new Error('Invalid workspace Git inspection response');
    }
    return result;
  }

  async workspaceGitCapabilities(scope: GitScope, signal: AbortSignal) {
    const {
      workspaceId,
      cwdRelative,
      sessionId,
      worktreeId,
      worktreeRevision,
    } = scope;
    let cwd: string;
    try {
      cwd = normalizeGitCwd(cwdRelative);
    } catch {
      throw new InvalidWorkspaceGitCapabilitiesError(
        'Invalid workspace Git scope',
      );
    }
    if (
      !workspaceId?.trim() ||
      (sessionId !== undefined && !sessionId?.trim()) ||
      (worktreeId === undefined
        ? worktreeRevision !== undefined
        : !sessionId ||
          !worktreeId?.trim() ||
          !Number.isSafeInteger(worktreeRevision) ||
          (worktreeRevision ?? 0) < 1)
    )
      throw new InvalidWorkspaceGitCapabilitiesError(
        'Invalid workspace Git scope',
      );
    const result = await this.postWithTimeout<{
      operation?: unknown;
      data?: Record<string, unknown>;
    }>(
      '/workspaces/git/read',
      {
        operation: 'capabilities',
        ...(sessionId !== undefined
          ? { sessionId }
          : { workspaceId, cwdRelative: cwd }),
      },
      signal,
    ).catch((error: unknown) => {
      if (
        error instanceof SyntaxError ||
        (error instanceof DOMException && error.name === 'SyntaxError')
      )
        return undefined;
      throw error;
    });
    const data = result?.data;
    if (
      result?.operation !== 'capabilities' ||
      data?.['v'] !== 1 ||
      data['gitRead'] !== true ||
      typeof data['gitInspect'] !== 'boolean' ||
      data['workspaceId'] !== workspaceId ||
      data['cwdRelative'] !== cwd ||
      data['sessionId'] !== sessionId ||
      data['worktreeId'] !== worktreeId ||
      data['worktreeRevision'] !== worktreeRevision ||
      (data['gitInspect'] && !worktreeId)
    )
      throw new InvalidWorkspaceGitCapabilitiesError(
        'Invalid workspace Git capabilities',
      );
    return { gitInspect: data['gitInspect'] };
  }

  async previewPrs(
    request: Schemas['WebShellPrPreviewRequest'],
    signal: AbortSignal,
  ): Promise<Schemas['WebShellPrPreview']> {
    const result = await this.post<Schemas['WebShellPrPreview']>(
      '/workspaces/github/prs/preview',
      request,
      signal,
    );
    const MAX_DATE_MS = 8_640_000_000_000_000;
    const negotiated = request.summaryCacheMode !== undefined;
    if (
      !result ||
      typeof result !== 'object' ||
      result.kind !== 'preview' ||
      result.version !== 1 ||
      typeof result.previewId !== 'string' ||
      result.previewId.trim().length === 0 ||
      typeof result.remainingMs !== 'number' ||
      !Number.isSafeInteger(result.remainingMs) ||
      result.remainingMs < 1 ||
      result.remainingMs > 60_000 ||
      typeof result.hasMore !== 'boolean' ||
      !Array.isArray(result.rows)
    ) {
      throw new Error('Invalid PR preview response');
    }
    if (
      typeof result.observedAt !== 'number' ||
      !Number.isSafeInteger(result.observedAt) ||
      result.observedAt < 0 ||
      result.observedAt > MAX_DATE_MS
    ) {
      throw new Error('Invalid PR preview observedAt');
    }
    if (negotiated) {
      if (typeof result.fromCache !== 'boolean') {
        throw new Error('Invalid PR preview cache metadata');
      }
      if (result.fromCache) {
        if (
          typeof result.cachedAt !== 'number' ||
          !Number.isSafeInteger(result.cachedAt) ||
          result.cachedAt <= 0 ||
          result.cachedAt > MAX_DATE_MS
        ) {
          throw new Error('Invalid PR preview cachedAt');
        }
      } else if ('cachedAt' in result && result.cachedAt !== undefined) {
        throw new Error('Unexpected PR preview cachedAt');
      }
    } else if (
      ('fromCache' in result && result.fromCache !== undefined) ||
      ('cachedAt' in result && result.cachedAt !== undefined)
    ) {
      throw new Error('Unexpected PR preview cache metadata');
    }
    return result;
  }

  previewChecks(
    request: Schemas['WebShellPrPreviewChecksRequest'],
    signal: AbortSignal,
  ): Promise<Schemas['WebShellPrPreviewChecks']> {
    return this.post('/workspaces/github/prs/preview-checks', request, signal);
  }

  previewWorkspaceGit(
    request: Extract<ControlRequest, Preview>,
    signal: AbortSignal,
  ) {
    return this.gitOperation<Extract<ControlResult, Preview>>(
      'inspect',
      request,
      signal,
    );
  }

  mutateWorkspaceGit(
    request: Exclude<ControlRequest, Preview>,
    signal: AbortSignal,
  ) {
    return this.gitOperation<Exclude<ControlResult, Preview>>(
      'mutate',
      request,
      signal,
    );
  }

  private async gitOperation<T extends ControlResult>(
    route: 'inspect' | 'mutate',
    request: ControlRequest,
    signal: AbortSignal,
  ) {
    const result = await this.post<T>(
      `/workspaces/git/${route}`,
      request,
      signal,
    );
    if (result.operation !== request.operation || result.data.v !== 1)
      throw new Error('Invalid workspace Git response');
    return result;
  }

  async readWorkspaceGit(
    request: Locator & Query,
    signal?: AbortSignal,
  ): Promise<Result> {
    const result = await this.post<Result>(
      '/workspaces/git/read',
      request,
      signal,
    );
    const nonNegativeInt = (value: unknown) =>
      Number.isInteger(value) && (value as number) >= 0;
    if (
      !result ||
      typeof result !== 'object' ||
      !result.data ||
      result.operation !== request.operation ||
      result.data.v !== (request.operation === 'status' ? 2 : 1) ||
      (result.operation === 'status' &&
        (typeof result.data.branch !== 'string' ||
          !result.data.branch ||
          typeof result.data.detached !== 'boolean' ||
          typeof result.data.hasHead !== 'boolean' ||
          !nonNegativeInt(result.data.staged) ||
          !nonNegativeInt(result.data.unstaged) ||
          !nonNegativeInt(result.data.untracked) ||
          !nonNegativeInt(result.data.conflicted))) ||
      (result.operation !== 'status' &&
        typeof result.data.available !== 'boolean') ||
      (result.operation === 'diff' &&
        (!nonNegativeInt(result.data.filesCount) ||
          !nonNegativeInt(result.data.linesAdded) ||
          !nonNegativeInt(result.data.linesRemoved) ||
          !nonNegativeInt(result.data.hiddenCount) ||
          !Array.isArray(result.data.files) ||
          result.data.files.some(
            (file) =>
              typeof file?.path !== 'string' ||
              !file.path ||
              (file.oldPath !== undefined &&
                typeof file.oldPath !== 'string') ||
              (file.added !== undefined && !nonNegativeInt(file.added)) ||
              (file.removed !== undefined && !nonNegativeInt(file.removed)) ||
              typeof file.isBinary !== 'boolean' ||
              typeof file.isUntracked !== 'boolean' ||
              typeof file.isDeleted !== 'boolean' ||
              typeof file.truncated !== 'boolean',
          ))) ||
      (result.operation === 'log' &&
        (!Array.isArray(result.data.entries) ||
          typeof result.data.hasMore !== 'boolean' ||
          (result.data.hasMore && result.data.entries.length === 0) ||
          result.data.entries.some(
            (entry) =>
              typeof entry?.sha !== 'string' ||
              typeof entry.shortSha !== 'string' ||
              typeof entry.subject !== 'string' ||
              typeof entry.authorName !== 'string' ||
              !Number.isFinite(entry.authorDate),
          ))) ||
      (result.operation === 'diffFile' &&
        request.operation === 'diffFile' &&
        (result.data.path !== request.path ||
          !Array.isArray(result.data.hunks) ||
          result.data.hunks.some(
            (hunk) =>
              !Number.isInteger(hunk?.oldStart) ||
              !Number.isInteger(hunk.newStart) ||
              !Array.isArray(hunk.lines) ||
              hunk.lines.some((line) => typeof line !== 'string'),
          )))
    ) {
      throw new Error('Invalid workspace Git response');
    }
    return result;
  }

  listWorkspaceGitHubPrs(
    request: Schemas['WebShellWorkspaceGitHubPrListRequest'],
    signal?: AbortSignal,
  ): Promise<ManagedWorkspaceGitHubPrListRaw> {
    return this.post('/workspaces/github/prs/list', request, signal);
  }

  listWorkspaceGitHubPrFiles(
    request: { workspaceId: string; cwdRelative?: string; number: number },
    signal?: AbortSignal,
  ): Promise<ManagedWorkspaceGitHubPrFilesRaw> {
    return this.post('/workspaces/github/prs/files', request, signal);
  }

  getWorkspaceGitHubCredentialStatus(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<ManagedWorkspaceGitHubCredentialStatus> {
    return this.post(
      '/workspaces/github/credentials/status',
      { workspaceId },
      signal,
    );
  }

  setWorkspaceGitHubCredential(
    request: {
      workspaceId: string;
      token?: string;
      host?: string;
      clear?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<ManagedWorkspaceGitHubCredentialStatus> {
    return this.post('/workspaces/github/credentials/set', request, signal);
  }

  listRuntimeNodes(signal?: AbortSignal) {
    return this.post<Schemas['WebShellRuntimeNodePage']>(
      '/runtime-nodes/query',
      {},
      signal,
    );
  }

  checkWorkspaceDirectory(
    request: Schemas['WebShellWorkspaceDirectoryRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellWorkspaceDirectory']>(
      '/workspaces/check-directory',
      request,
      signal,
    );
  }

  registerWorkspace(
    request: Schemas['WebShellWorkspaceRegisterRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellWorkspaceCreateOperation']>(
      '/workspaces/register',
      request,
      signal,
    );
  }

  getWorkspaceOperation(operationId: string, signal?: AbortSignal) {
    return this.post<Schemas['WebShellWorkspaceCreateOperation']>(
      '/workspaces/operations/get',
      { operationId },
      signal,
    );
  }

  listRemovedWorkspaces(
    request: Schemas['WebShellWorkspaceRemovedQueryRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellWorkspaceRemovedQueryResult']>(
      '/workspaces/removed/query',
      request,
      signal,
    );
  }

  async restoreWorkspace(
    request: Schemas['WebShellWorkspaceRestoreRequest'],
    signal?: AbortSignal,
  ) {
    const item = await this.post<Schemas['WebShellWorkspace']>(
      '/workspaces/restore',
      request,
      signal,
    );
    if (item.workspaceId !== request.workspaceId || item.state !== 'active')
      throw new Error('Workspace restoration not confirmed');
    return item;
  }

  async renameWorkspace(workspaceId: string, displayName: string) {
    const result = await this.post<Schemas['WebShellWorkspaceActionResult']>(
      '/workspaces/rename',
      {
        workspaceId,
        displayName,
      },
    );
    if (result.ok !== true) throw new Error('Workspace rename not confirmed');
  }

  async removeWorkspace(workspaceId: string) {
    const result = await this.post<Schemas['WebShellWorkspaceActionResult']>(
      '/workspaces/remove',
      {
        workspaceId,
      },
    );
    if (result.ok !== true) throw new Error('Workspace removal not confirmed');
  }

  createWorkspace(
    request: Schemas['WebShellWorkspaceCreateRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentWorkspace> {
    return this.post('/workspaces/create', request, signal);
  }

  queryWorkspaceFiles(
    request: ManagedWorkspaceFileQueryRequest,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellWorkspaceFilePage']> {
    return this.post('/workspaces/files/query', request, signal);
  }

  readWorkspaceFile(
    request: ManagedWorkspaceFileReadRequest,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellWorkspaceFileSnapshot']> {
    return this.post('/workspaces/files/read', request, signal);
  }

  saveWorkspaceFile(
    request: ManagedWorkspaceFileSaveRequest,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellWorkspaceFileUploadResult']> {
    return this.post('/workspaces/files/save', request, signal);
  }

  async uploadWorkspaceFile(
    request: ManagedWorkspaceFileUploadRequest,
    data: Blob,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellWorkspaceFileUploadResult']> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(request)) {
      if (value !== undefined) query.set(key, value);
    }
    const response = await this.fetchRequest(
      `/workspaces/files/upload?${query}`,
      data,
      signal,
      false,
      'application/octet-stream',
    );
    return (await response.json()) as Schemas['WebShellWorkspaceFileUploadResult'];
  }

  queryWorkspaceFileUpload(
    uploadId: string,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellWorkspaceFileUploadStatus']> {
    return this.post('/workspaces/files/uploads/query', { uploadId }, signal);
  }

  workspaceDirectories(
    request: Schemas['WebShellWorkspaceDirectoryQueryRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellWorkspaceDirectoryPage']> {
    return this.post('/workspaces/directories/query', request, signal);
  }

  getSessionApproval(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionApproval']> {
    return this.post('/session-approval/query', { sessionId }, signal);
  }

  changeApproval(
    request: Schemas['WebShellChangeApprovalRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellApprovalChangeResult']> {
    return this.post('/session-approval/change', request, signal);
  }

  getSessionOptions(
    agentId: string,
    signal?: AbortSignal,
    workspaceId?: string,
  ): Promise<Schemas['WebShellSessionOptions']> {
    return this.post(
      '/session-options/query',
      { agentId, workspaceId },
      signal,
    );
  }

  lifecycleCommand(
    kind: 'close' | 'archive' | 'delete',
    request: Schemas['WebShellLifecycleRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellCommandOperation']>(
      `/sessions/${kind}`,
      request,
      signal,
    );
  }

  unarchiveSession(
    request: Schemas['WebShellLifecycleRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<JavaAgentSession>('/sessions/unarchive', request, signal);
  }

  exportSnapshot(
    request: Schemas['WebShellExportRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellExportPage']>(
      '/sessions/export/query',
      request,
      signal,
    );
  }

  createSessionImport(
    request: Schemas['WebShellSessionImportCreateRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionImport']> {
    return this.post('/session-imports/create', request, signal);
  }

  refreshSessionImportUploadUrls(
    request: Schemas['WebShellSessionImportUploadUrlsRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionImportUploadPlan']> {
    return this.post('/session-imports/upload-urls', request, signal);
  }

  startSessionImport(
    request: Schemas['WebShellSessionImportStartRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionImport']> {
    return this.post('/session-imports/start', request, signal);
  }

  getSessionImport(
    request: Schemas['WebShellSessionImportRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionImport']> {
    return this.post('/session-imports/get', request, signal);
  }

  cancelSessionImport(
    request: Schemas['WebShellSessionImportRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionImport']> {
    return this.post('/session-imports/cancel', request, signal);
  }

  getTranscript(
    request: Schemas['WebShellTranscriptRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentTranscript> {
    return this.post('/transcript/query', request, signal);
  }

  getRecentTranscriptItems(
    request: Schemas['WebShellExportRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellExportPage']> {
    return this.post('/transcript/items/query', request, signal);
  }

  createSession(
    request: Schemas['WebShellCreateRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentCommandAdmission> {
    return this.post('/sessions/create', request, signal);
  }

  worktreeOptions(
    request: Schemas['WebShellSessionWorktreeOptionsRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionWorktreeOptions']> {
    return this.post('/workspaces/worktrees/options', request, signal);
  }

  listSessionWorktrees(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionWorktreePage']> {
    return this.post('/workspaces/worktrees/query', { workspaceId }, signal);
  }

  inspectSessionWorktree(
    workspaceId: string,
    worktreeId: string,
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionWorktreeInspection']> {
    return this.post(
      '/workspaces/worktrees/inspect',
      { workspaceId, worktreeId },
      signal,
    );
  }

  cleanupSessionWorktree(
    request: Schemas['WebShellSessionWorktreeCleanupRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellSessionWorktree']> {
    return this.post('/workspaces/worktrees/cleanup', request, signal);
  }

  submitTurn(
    request: Schemas['WebShellSubmitRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentTurnAdmission> {
    return this.post('/turns/submit', request, signal);
  }

  cancelTurn(
    request: Schemas['WebShellCancelRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentTurnAdmission> {
    return this.post('/turns/cancel', request, signal);
  }

  queryActions(
    request: Schemas['WebShellActionQueryRequest'],
    signal?: AbortSignal,
  ): Promise<JavaAgentActionPage> {
    return this.post('/actions/query', request, signal);
  }

  queryActionsBatch(
    request: Schemas['WebShellActionBatchRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellActionBatchResponse']>(
      '/actions/query-batch',
      request,
      signal,
    );
  }

  listTasks(
    request: Schemas['WebShellTaskQueryRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellTaskPage']>(
      '/tasks/query',
      request,
      signal,
    );
  }

  getTask(request: Schemas['WebShellTaskGetRequest'], signal?: AbortSignal) {
    return this.post<Schemas['WebShellTask']>('/tasks/get', request, signal);
  }

  listTaskEvents(
    request: Schemas['WebShellTaskEventQueryRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellTaskEventPage']>(
      '/tasks/events/query',
      request,
      signal,
    );
  }

  cancelTask(
    request: Schemas['WebShellTaskCancelRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellCommandOperation']>(
      '/tasks/cancel',
      request,
      signal,
    );
  }

  respondAction(
    request: Schemas['WebShellActionRespondRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellCommandOperation']> {
    return this.post('/actions/respond', request, signal);
  }

  /** Reads an operation's latest durable status; polling is not a replay. */
  queryOperation(
    request: Schemas['WebShellOperationRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellOperation']> {
    return this.post('/operations/query', request, signal);
  }

  compressContext(
    request: Schemas['WebShellContextCompressionRequest'],
    signal?: AbortSignal,
  ): Promise<Schemas['WebShellContextCompressionOperation']> {
    return this.post('/sessions/compress', request, signal);
  }

  queryModelPreferences(
    request: Schemas['WebShellModelPreferencesQueryRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellModelPreferences']>(
      '/model-preferences/query',
      request,
      signal,
    );
  }

  updateModelPreferences(
    request: Schemas['WebShellModelPreferencesUpdateRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellModelPreferences']>(
      '/model-preferences/update',
      request,
      signal,
    );
  }

  getSessionModels(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['WebShellSessionModels']>(
      '/session-models/query',
      { sessionId },
      signal,
    );
  }

  getSessionSkills(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['WebShellSessionSkills']>(
      '/session-skills/query',
      { sessionId },
      signal,
    );
  }

  getDiagnosticContextUsage(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['ManagedDiagnosticContextUsage']>(
      '/session-context-usage/query',
      { sessionId },
      signal,
    );
  }

  getDiagnosticStatistics(
    sessionId: string,
    signal?: AbortSignal,
    options?: { includeChildren?: boolean },
  ) {
    return this.post<Schemas['ManagedDiagnosticStats']>(
      '/session-stats/query',
      options?.includeChildren === true
        ? { sessionId, includeChildren: true }
        : { sessionId },
      signal,
    );
  }

  getActivityStatistics(
    sessionId: string,
    signal?: AbortSignal,
    options?: { includeChildren?: boolean },
  ) {
    return this.post<Schemas['ManagedDiagnosticActivityStats']>(
      '/session-activity-stats/query',
      options?.includeChildren === true
        ? { sessionId, includeChildren: true }
        : { sessionId },
      signal,
    );
  }

  listActivity(
    request: Schemas['WebShellActivityQueryRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['ManagedDiagnosticActivityPage']>(
      '/session-activity/query',
      request,
      signal,
    );
  }

  getDiagnosticResources(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['ManagedDiagnosticResources']>(
      '/session-resources/query',
      { sessionId },
      signal,
    );
  }

  listDiagnosticAgentTrace(
    request: Schemas['WebShellDiagnosticTraceRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['ManagedDiagnosticAgentTrace']>(
      '/session-agent-trace/query',
      request,
      signal,
    );
  }

  listDiagnosticTurnTimings(
    request: Schemas['WebShellTurnTimingsQueryRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['ManagedDiagnosticTurnTimingsPage']>(
      '/session-turn-timings/query',
      request,
      signal,
    );
  }

  getComponentTimings(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['WebShellSessionComponentTimings']>(
      '/session-component-timings/query',
      { sessionId },
      signal,
    );
  }

  getTurnTimeline(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['ManagedTurnTimeline']>(
      '/session-turn-timeline/query',
      { sessionId },
      signal,
    );
  }

  getSessionMcp(sessionId: string, signal?: AbortSignal) {
    return this.post<Schemas['PublicMcpCatalog']>(
      '/session-mcp/query',
      { sessionId },
      signal,
    );
  }

  async getSessionHooks(sessionId: string, signal?: AbortSignal) {
    const headers = new Headers(await this.options.getHeaders?.());
    headers.set('accept', 'application/json');
    const response = await this.fetchImpl(
      `${this.baseUrl}/v1/agents/sessions/${encodeURIComponent(sessionId)}/hook-catalog`,
      {
        method: 'GET',
        headers,
        credentials: this.credentials,
        signal,
        redirect: 'error',
      },
    );
    if (!response.ok) throw await toHttpError(response);
    return (await response.json()) as Schemas['PublicHookCatalog'];
  }

  /**
   * The transport the client filesystem bridge drives: the WebShell API base
   * plus a fetch that attaches the provider's auth headers (resolved per call
   * so token refresh is honoured) and credentials. The bridge owns the
   * register/SSE/response exchange; this only supplies the authenticated pipe.
   */
  clientFilesTransport(): {
    baseUrl: string;
    fetch: import('../../local-files/managed-client-files-bridge.js').ManagedFetch;
  } {
    return {
      baseUrl: `${this.baseUrl}${API_PREFIX}`,
      fetch: async (url, init) => {
        const supplied = await this.options.getHeaders?.();
        const headers = new Headers(supplied);
        if (init?.headers) {
          for (const [key, value] of Object.entries(init.headers)) {
            headers.set(key, value);
          }
        }
        if (!headers.has('content-type')) {
          headers.set('content-type', 'application/json');
        }
        return this.fetchImpl(url, {
          method: init?.method,
          headers,
          body: init?.body,
          signal: init?.signal,
          credentials: this.credentials,
        });
      },
    };
  }

  listExtensionPackages(workspaceId: string, signal?: AbortSignal) {
    return this.post<ManagedExtensionCatalog>(
      '/workspace-extensions/query',
      { workspaceId },
      signal,
    );
  }

  async publishExtensionPackage(
    workspaceId: string,
    extensionId: string | undefined,
    packageDigest: string,
    manifest: ManagedExtensionManifest,
    archive: Blob,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<ManagedExtensionPackageOperation> {
    if (archive.size > 100 * 1024 * 1024)
      throw new Error('Managed package exceeds 100 MiB');
    const encoded = btoa(
      String.fromCharCode(
        ...new TextEncoder().encode(JSON.stringify(manifest)),
      ),
    )
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/, '');
    const query = new URLSearchParams({
      workspaceId,
      packageDigest,
      manifest: encoded,
    });
    if (extensionId) query.set('extensionId', extensionId);
    const headers = new Headers(await this.options.getHeaders?.());
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('Idempotency-Key', idempotencyKey);
    const response = await this.fetchImpl(
      `${this.baseUrl}${API_PREFIX}/workspace-extensions/publish?${query}`,
      {
        method: 'POST',
        headers,
        body: archive,
        credentials: this.credentials,
        signal,
      },
    );
    if (!response.ok) throw await toHttpError(response);
    return response.json();
  }

  getExtensionSettings(
    workspaceId: string,
    extensionId: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionSettings>(
      '/workspace-extensions/settings/query',
      { workspaceId, extensionId },
      signal,
    );
  }

  async importExtensionPackage(
    workspaceId: string,
    extensionId: string | undefined,
    metadata: ManagedExtensionImportMetadata,
    source: Blob,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<ManagedExtensionPackageOperation> {
    if (source.size > 100 * 1024 * 1024)
      throw new Error('Managed package exceeds 100 MiB');
    const query = new URLSearchParams({
      workspaceId,
      metadata: JSON.stringify(metadata),
    });
    if (extensionId) query.set('extensionId', extensionId);
    const headers = new Headers(await this.options.getHeaders?.());
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('Idempotency-Key', idempotencyKey);
    const response = await this.fetchImpl(
      `${this.baseUrl}${API_PREFIX}/workspace-extensions/imports?${query}`,
      {
        method: 'POST',
        headers,
        body: source,
        credentials: this.credentials,
        signal,
      },
    );
    if (!response.ok) throw await toHttpError(response);
    return response.json();
  }

  inspectExtensionPackage(
    workspaceId: string,
    pin: ManagedExtensionPin,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionInspection>(
      '/workspace-extensions/inspection/query',
      { workspaceId, pin },
      signal,
    );
  }

  queryModelHealth(
    request?: ManagedModelHealthQueryRequest,
    signal?: AbortSignal,
  ): Promise<ManagedModelHealthSnapshotResponse> {
    const body =
      request?.workspaceId !== undefined
        ? { workspaceId: request.workspaceId }
        : {};
    return this.post<ManagedModelHealthSnapshotResponse>(
      '/model-health/query',
      body,
      signal,
    );
  }

  async previewExtensionPackage(
    workspaceId: string,
    metadata: ManagedExtensionImportMetadata,
    source: Blob,
    signal?: AbortSignal,
  ): Promise<ManagedExtensionInspection> {
    if (source.size > 100 * 1024 * 1024)
      throw new Error('Managed package exceeds 100 MiB');
    const query = new URLSearchParams({
      workspaceId,
      metadata: JSON.stringify(metadata),
    });
    const headers = new Headers(await this.options.getHeaders?.());
    headers.set('Content-Type', 'application/octet-stream');
    const response = await this.fetchImpl(
      `${this.baseUrl}${API_PREFIX}/workspace-extensions/imports/preview?${query}`,
      {
        method: 'POST',
        headers,
        body: source,
        credentials: this.credentials,
        signal,
      },
    );
    if (!response.ok) throw await toHttpError(response);
    return response.json();
  }

  lookupExtensionPackageOperation(
    workspaceId: string,
    kind: 'publish' | 'settings',
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionPackageOperation>(
      '/workspace-extensions/operations/lookup',
      { workspaceId, kind, idempotencyKey },
      signal,
    );
  }

  lookupExtensionApplyOperation(
    sessionId: string,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionSnapshot>(
      '/session-extensions/operations/lookup',
      { sessionId, idempotencyKey },
      signal,
    );
  }

  getRuntimeSkillCandidates(sessionId: string, signal?: AbortSignal) {
    return this.post<ManagedRuntimeSkillCandidates>(
      '/session-extensions/skills/candidates/query',
      { sessionId },
      signal,
    );
  }

  snapshotRuntimeSkill(
    sessionId: string,
    input: {
      owner: ManagedRuntimeSkillOwner;
      path: string;
      digest: string;
      target: ManagedExtensionImportMetadata['target'];
    },
    signal?: AbortSignal,
  ) {
    return this.post<ManagedRuntimeSkillSnapshot>(
      '/session-extensions/skills/snapshot',
      { sessionId, ...input },
      signal,
    );
  }

  importRuntimeSkill(
    sessionId: string,
    input: ManagedRuntimeSkillImport & { extensionId?: string },
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionPackageOperation>(
      '/session-extensions/skills/imports',
      { ...input, sessionId, idempotencyKey },
      signal,
    );
  }

  saveExtensionSettings(
    workspaceId: string,
    extensionId: string,
    expectedRevision: number,
    values: Record<string, string>,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionPackageOperation>(
      '/workspace-extensions/settings/submit',
      { workspaceId, extensionId, expectedRevision, values, idempotencyKey },
      signal,
    );
  }

  queryExtensionConfiguration(
    sessionId: string,
    operationId?: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionSnapshot>(
      '/session-extensions/query',
      { sessionId, ...(operationId ? { operationId } : {}) },
      signal,
    );
  }

  applyExtensionConfiguration(
    sessionId: string,
    command: ManagedExtensionSelection,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionSnapshot>(
      '/session-extensions/submit',
      { sessionId, command, idempotencyKey },
      signal,
    );
  }

  resumeExtensionConfiguration(
    sessionId: string,
    operationId: string,
    recoverPrevious: boolean,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionSnapshot>(
      `/session-extensions/${recoverPrevious ? 'recover-previous' : 'continue'}`,
      { sessionId, operationId },
      signal,
    );
  }

  getExtensionPackage(
    workspaceId: string,
    pin: ManagedExtensionPin,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedExtensionCatalog['extensions'][number]>(
      '/workspace-extensions/packages/query',
      { workspaceId, pin },
      signal,
    );
  }

  queryMcpManagement(
    request: Schemas['WebShellMcpManagementQuery'],
    signal?: AbortSignal,
  ) {
    return this.post<ManagedMcpManagementSnapshot>(
      '/session-mcp/management/query',
      request,
      signal,
    );
  }

  submitMcpManagement(
    request: Schemas['WebShellMcpManagementSubmit'],
    signal?: AbortSignal,
  ) {
    return this.post<ManagedMcpManagementSnapshot>(
      '/session-mcp/management/submit',
      request,
      signal,
    );
  }

  getMcpManagementOperation(
    request: Schemas['WebShellMcpManagementOperationQuery'],
    signal?: AbortSignal,
  ) {
    return this.post<ManagedMcpManagementSnapshot>(
      '/session-mcp/management/operations/query',
      request,
      signal,
    );
  }

  changeModel(
    request: Schemas['WebShellChangeModelRequest'],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellModelChangeResult']>(
      '/session-models/change',
      request,
      signal,
    );
  }

  getToolDetails(sessionId: string, itemId: string, signal?: AbortSignal) {
    return this.post<Schemas['WebShellToolDetails']>(
      '/tool-details/get',
      { sessionId, itemId },
      signal,
    );
  }

  getToolDetailsBatch(
    sessionId: string,
    itemIds: readonly string[],
    signal?: AbortSignal,
  ) {
    return this.post<Schemas['WebShellToolDetailsBatchResponse']>(
      '/tool-details/batch-get',
      { sessionId, itemIds: [...itemIds] },
      signal,
    );
  }

  getToolResult(sessionId: string, itemId: string, signal?: AbortSignal) {
    return this.post<ManagedToolResultResponse>(
      '/tool-results/get',
      { sessionId, itemId },
      signal,
    );
  }

  listArtifacts(
    request: { sessionId: string; cursor?: string; limit?: number },
    signal?: AbortSignal,
  ) {
    return this.post<ManagedArtifactPage>('/artifacts/query', request, signal);
  }

  listWorkspaceArtifacts(
    request: { workspaceId: string; cursor?: string; limit?: number },
    signal?: AbortSignal,
  ) {
    return this.post<ManagedArtifactPage>(
      '/workspaces/artifacts/query',
      request,
      signal,
    );
  }

  getArtifact(sessionId: string, artifactId: string, signal?: AbortSignal) {
    return this.post<ManagedArtifactResponse>(
      '/artifacts/get',
      { sessionId, artifactId },
      signal,
    );
  }

  queryDeliverables(
    request: ManagedDeliverableQueryRequest,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedDeliverableArtifactPage>(
      '/deliverables/query',
      request,
      signal,
    );
  }

  async fetchDeliverableContent(
    sessionId: string,
    deliverableId: string,
    options?: ManagedDeliverableContentOptions,
  ): Promise<Blob> {
    const maxBytes = options?.maxBytes ?? 32 * 1024 * 1024;
    const headers = new Headers(await this.options.getHeaders?.());
    headers.set('accept', 'application/octet-stream');
    const path = `/v1/agents/sessions/${encodeURIComponent(sessionId)}/deliverables/${encodeURIComponent(deliverableId)}/content`;
    const query =
      options?.revision !== undefined
        ? `?revision=${encodeURIComponent(String(options.revision))}`
        : '';
    const response = await this.fetchImpl(`${this.baseUrl}${path}${query}`, {
      method: 'GET',
      headers,
      credentials: this.credentials,
      signal: options?.signal,
      redirect: 'error',
    });
    if (!response.ok) throw await toHttpError(response);
    const contentLengthHeader = response.headers?.get?.('content-length');
    if (contentLengthHeader != null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel?.().catch(() => undefined);
        throw createDeliverableSizeLimitError(maxBytes);
      }
    }
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw createDeliverableSizeLimitError(maxBytes);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const contentType =
        response.headers?.get?.('content-type') || 'application/octet-stream';
      return new Blob(chunks as BlobPart[], { type: contentType });
    }
    const blob = await response.blob();
    if (blob.size > maxBytes) {
      throw createDeliverableSizeLimitError(maxBytes);
    }
    return blob;
  }

  async readArtifactRange(
    artifact: ManagedArtifact,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 1 ||
      length > 1024 * 1024 ||
      offset >= artifact.byte_length
    ) {
      throw new Error('Invalid artifact byte range');
    }
    const end = Math.min(offset + length, artifact.byte_length) - 1;
    const response = await this.artifactContent(
      artifact,
      signal,
      `bytes=${offset}-${end}`,
    );
    if (
      response.status !== 206 ||
      response.headers.get('content-range') !==
        `bytes ${offset}-${end}/${artifact.byte_length}`
    ) {
      await response.body?.cancel();
      throw new Error('Artifact response does not match the requested range');
    }
    const bytes = new Uint8Array(end - offset + 1);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Artifact response has no byte stream');
    let received = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (received + chunk.value.byteLength > bytes.byteLength) {
          throw new Error('Artifact response exceeds the requested range');
        }
        bytes.set(chunk.value, received);
        received += chunk.value.byteLength;
      }
      if (received !== bytes.byteLength) {
        throw new Error('Artifact response ended before the requested range');
      }
      return bytes;
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  async openArtifactStream(
    artifact: ManagedArtifact,
    signal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    const response = await this.artifactContent(artifact, signal);
    if (
      response.status !== 200 ||
      response.headers.get('content-length') !== String(artifact.byte_length) ||
      !response.body
    ) {
      await response.body?.cancel();
      throw new Error('Artifact download does not match its metadata');
    }
    let received = 0;
    return response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received += chunk.byteLength;
          if (received > artifact.byte_length) {
            throw new Error('Artifact download exceeds its declared length');
          }
          controller.enqueue(chunk);
        },
        flush() {
          if (received !== artifact.byte_length) {
            throw new Error('Artifact download is incomplete');
          }
        },
      }),
      { signal },
    );
  }

  private async artifactContent(
    artifact: ManagedArtifact,
    signal?: AbortSignal,
    range?: string,
  ): Promise<Response> {
    if (
      !/^[a-f0-9]{64}$/.test(artifact.revision) ||
      artifact.sha256 !== artifact.revision ||
      !Number.isSafeInteger(artifact.byte_length) ||
      artifact.byte_length < 0
    ) {
      throw new Error('Artifact byte identity is invalid');
    }
    const headers = new Headers(await this.options.getHeaders?.());
    headers.set('accept', 'application/octet-stream');
    headers.set('if-match', `"${artifact.sha256}"`);
    if (range) headers.set('range', range);
    const path = `/v1/agents/sessions/${encodeURIComponent(artifact.session_id)}/artifacts/${encodeURIComponent(artifact.id)}/content`;
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      response = await this.fetchImpl(
        `${this.baseUrl}${path}?revision=${encodeURIComponent(artifact.revision)}`,
        {
          method: 'GET',
          headers,
          credentials: this.credentials,
          signal,
          redirect: 'error',
        },
      );
      if (attempt > 0 || ![429, 503].includes(response.status)) break;
      const retryAfter = response.headers.get('retry-after');
      const delay =
        retryAfter === null
          ? 1000
          : Number.isFinite(Number(retryAfter))
            ? Number(retryAfter) * 1000
            : Date.parse(retryAfter) - Date.now();
      const wait = Number.isFinite(delay) ? Math.max(0, delay) : 1000;
      if (wait > 5000) break;
      await response.body?.cancel();
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, wait);
        const onAbort = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    if (!response.ok) throw await toHttpError(response);
    if (
      response.headers.get('etag') !== `"${artifact.sha256}"` ||
      ![null, 'identity'].includes(response.headers.get('content-encoding'))
    ) {
      await response.body?.cancel();
      throw new Error('Artifact validator does not match its metadata');
    }
    return response;
  }

  async *streamEvents(
    request: Schemas['WebShellStreamRequest'],
    signal?: AbortSignal,
    onOpen?: () => void,
    onAlive?: () => void,
  ): AsyncGenerator<JavaAgentEvent | JavaAgentResyncRequired> {
    const response = await this.request(
      '/events/stream',
      request,
      signal,
      true,
    );
    if (!response.body) {
      throw new JavaManagedAgentHttpError(
        response.status,
        'agent_api_stream_unavailable',
        'Managed Agent event stream is unavailable',
      );
    }
    // The response headers are back and the body is attached: the stream
    // is established even when it then idles on heartbeats, which never
    // decode into events.
    onOpen?.();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let consecutiveCorrupt = 0;
    let skippedTotal = 0;
    let yieldedAny = false;
    // The fields are informational and never read, hence the placeholders.
    const resyncFrame = (): JavaAgentResyncRequired => ({
      type: RESYNC_REQUIRED,
      sessionId: request.sessionId,
      replayFloorSequence: 0,
      snapshotThroughSequence: 0,
      action: 'reload_snapshot',
    });
    const decodeFrame = (
      frame: string,
      trailing = false,
    ): JavaAgentEvent | JavaAgentResyncRequired | undefined => {
      let event: JavaAgentEvent | JavaAgentResyncRequired | undefined;
      let failure: unknown;
      try {
        event = decodeEventFrame(frame);
      } catch (error) {
        failure = error;
      }
      if (event) {
        consecutiveCorrupt = 0;
        return event;
      }
      const { data, id, name } = parseEventFrameFields(frame);
      if (data.length === 0) {
        const hasContent = frame
          .split(/\r?\n/)
          .some((line) => line && !line.startsWith(':'));
        if (!hasContent) {
          // A complete heartbeat or comment frame is the server answering:
          // on an idle Session it is the only sign of life the stream
          // gives. A trailing fragment is a mid-frame disconnect, never a
          // complete frame, so it does not count.
          if (!trailing) onAlive?.();
          return undefined;
        }
        if (!trailing) {
          // A mid-stream frame with id/event lines but no data line is
          // malformed server output, not a heartbeat: count it as corrupt
          // below instead of dropping it silently.
          failure ??= new Error('frame has no data payload');
        }
      }
      if (trailing) {
        // A leftover buffer at end of stream is a mid-frame disconnect, not
        // a corrupt persisted frame: log it as such and spare the budget.
        console.warn(
          `[web-shell] the Managed Agent event stream closed mid-frame; the frame at id ${id ?? 'none'} was discarded`,
        );
        return undefined;
      }
      // Corrupt frame: unparseable JSON, a payload that is not an event
      // object, or a mid-stream frame with no data line. Skip it and let
      // later frames move the consumer's cursor past it — except the shapes
      // a skip cannot recover from, which resync.
      consecutiveCorrupt += 1;
      if (
        // A run of corrupt frames means the log itself is poisoned: resync
        // past the whole run instead of skipping forever. (The id-less
        // resync marker is covered by the fail-closed rule too.)
        consecutiveCorrupt > MAX_CONSECUTIVE_CORRUPT_FRAMES ||
        // Fail closed: only delta text the snapshot re-assembles may skip.
        !SKIP_ON_CORRUPT.has(name ?? '')
      ) {
        console.warn(
          `[web-shell] resyncing on a corrupt Managed Agent frame (id: ${id ?? 'none'}, event: ${name ?? 'unknown'}):`,
          failure ?? 'non-event payload',
        );
        consecutiveCorrupt = 0;
        return resyncFrame();
      }
      skippedTotal += 1;
      if (skippedTotal === 1 || skippedTotal % SKIP_LOG_EVERY === 0) {
        console.warn(
          `[web-shell] skipping a corrupt Managed Agent event frame (id: ${id ?? 'none'}, event: ${name ?? 'unknown'}):`,
          failure ?? 'non-event payload',
        );
      }
      return undefined;
    };
    try {
      while (true) {
        const result = await reader.read();
        buffer += decoder.decode(result.value, { stream: !result.done });
        let boundary = nextFrameBoundary(buffer);
        while (boundary) {
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary.length);
          const event = decodeFrame(frame);
          if (event) {
            yieldedAny = true;
            yield event;
          }
          boundary = nextFrameBoundary(buffer);
        }
        if (result.done) break;
      }
      const event = decodeFrame(buffer, true);
      if (event) {
        yieldedAny = true;
        yield event;
      }
      // A connection that delivered nothing but skips means the rest of the
      // replay log is undeliverable: end with a resync so the consumer
      // reloads the durable transcript instead of retrying the same cursor.
      if (!yieldedAny && skippedTotal > 0) {
        console.warn(
          `[web-shell] resyncing a Managed Agent stream that delivered only corrupt frames (${skippedTotal} skipped)`,
        );
        yield resyncFrame();
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  sideQueryContext(sessionId: string, signal?: AbortSignal) {
    return this.post<ManagedSideQueryContext>(
      '/session-side-queries/context',
      { sessionId },
      signal,
    );
  }

  createSideQuery(
    sessionId: string,
    request: ManagedSideQueryCreate,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<ManagedSideQuery>(
      '/session-side-queries/create',
      { sessionId, ...request, idempotencyKey },
      signal,
    );
  }

  listSideQueries(
    request: { sessionId: string; cursor?: string; limit?: number },
    signal?: AbortSignal,
  ) {
    return this.post<ManagedSideQueryPage>(
      '/session-side-queries/list',
      request,
      signal,
    );
  }

  getSideQuery(sessionId: string, queryId: string, signal?: AbortSignal) {
    return this.post<ManagedSideQuery>(
      '/session-side-queries/get',
      { sessionId, queryId },
      signal,
    );
  }

  cancelSideQuery(sessionId: string, queryId: string, signal?: AbortSignal) {
    return this.post<ManagedSideQuery>(
      '/session-side-queries/cancel',
      { sessionId, queryId },
      signal,
    );
  }

  async *streamSideQuery(
    request: { sessionId: string; queryId: string; afterRevision?: number },
    signal?: AbortSignal,
  ): AsyncGenerator<ManagedSideQuery> {
    const response = await this.request(
      '/session-side-queries/stream',
      request,
      signal,
      true,
    );
    if (!response.body) throw new Error('Side query stream is unavailable');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let revision = request.afterRevision ?? -1;
    try {
      while (true) {
        const result = await reader.read();
        buffer += decoder.decode(result.value, { stream: !result.done });
        let boundary = nextFrameBoundary(buffer);
        while (boundary) {
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary.length);
          const { data } = parseEventFrameFields(frame);
          if (data.length) {
            const value = JSON.parse(data.join('\n')) as ManagedSideQuery;
            if (
              value.sessionId !== request.sessionId ||
              value.queryId !== request.queryId ||
              !Number.isSafeInteger(value.resultRevision)
            )
              throw new Error('Side query stream identity mismatch');
            if (value.resultRevision > revision) {
              revision = value.resultRevision;
              yield value;
            }
          }
          boundary = nextFrameBoundary(buffer);
        }
        if (result.done) break;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  queryUserMessages(sessionId: string, signal?: AbortSignal) {
    return this.post<
      import('./use-managed-user-messages').ManagedUserMessageSnapshot
    >('/user-messages/query', { sessionId }, signal);
  }

  commandUserMessages(
    sessionId: string,
    command: import('./use-managed-user-messages').ManagedUserMessageCommand,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    return this.post<
      import('./use-managed-user-messages').ManagedUserMessageSnapshot
    >('/user-messages/command', { sessionId, command, idempotencyKey }, signal);
  }

  async getStatusSummary(
    query: ManagedStatusSummaryQuery,
    signal?: AbortSignal,
  ): Promise<ManagedStatusSummary> {
    const raw = await this.postWithTimeout<unknown>(
      '/status/summary',
      query,
      signal,
    );
    return adaptManagedStatusSummary(raw);
  }

  async queryStatusUsage(
    query: ManagedStatusUsageQuery,
    signal?: AbortSignal,
  ): Promise<ManagedStatusUsageResponse> {
    const raw = await this.postWithTimeout<unknown>(
      '/status/usage/query',
      query,
      signal,
    );
    return adaptManagedStatusUsage(raw, query.range, query.heatmapDays);
  }

  async queryStatusPerformance(
    query: ManagedStatusPerformanceQuery,
    signal?: AbortSignal,
  ): Promise<ManagedStatusPerformanceResponse> {
    const raw = await this.postWithTimeout<unknown>(
      '/status/performance/query',
      { ...query, range: query.window },
      signal,
    );
    return adaptManagedStatusPerformance(raw, query.window);
  }

  async queryStatusSessions(
    query: ManagedStatusSessionsQuery,
    signal?: AbortSignal,
  ): Promise<ManagedStatusSessionsResponse> {
    const raw = await this.postWithTimeout<unknown>(
      '/status/sessions/query',
      query,
      signal,
    );
    return adaptManagedStatusSessions(raw);
  }

  async queryStatusIncidents(
    query: ManagedStatusIncidentsQuery,
    signal?: AbortSignal,
  ): Promise<ManagedStatusIncidentsResponse> {
    const raw = await this.postWithTimeout<unknown>(
      '/status/incidents/query',
      query,
      signal,
    );
    return adaptManagedStatusIncidents(raw);
  }

  async retryStatusChannelDeliveries(
    request: ManagedStatusChannelRetryRequest & { idempotencyKey: string },
    signal?: AbortSignal,
  ): Promise<ManagedStatusChannelRetryResult> {
    const raw = await this.postWithTimeout<unknown>(
      '/status/channel-deliveries/retry',
      request,
      signal,
    );
    return adaptManagedStatusChannelRetry(raw);
  }

  private async postWithTimeout<T>(
    path: string,
    body: unknown,
    signal?: AbortSignal,
    timeoutMs = 15_000,
  ): Promise<T> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const controller = new AbortController();
    const onAbort = () =>
      controller.abort(
        signal?.reason ?? new DOMException('Aborted', 'AbortError'),
      );
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(
      () =>
        controller.abort(
          new DOMException('Status request timed out', 'TimeoutError'),
        ),
      timeoutMs,
    );
    try {
      return await this.post<T>(path, body, controller.signal);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async post<T>(
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.request(path, body, signal, false);
    return (await response.json()) as T;
  }

  private async request(
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
    stream: boolean,
  ): Promise<Response> {
    return this.fetchRequest(
      path,
      JSON.stringify(body),
      signal,
      stream,
      'application/json',
    );
  }

  private async fetchRequest(
    path: string,
    body: BodyInit,
    signal: AbortSignal | undefined,
    stream: boolean,
    contentType: string,
  ): Promise<Response> {
    const supplied = await this.options.getHeaders?.();
    const headers = new Headers(supplied);
    if (
      contentType === 'application/octet-stream' ||
      !headers.has('content-type')
    ) {
      headers.set('content-type', contentType);
    }
    headers.set('accept', stream ? 'text/event-stream' : 'application/json');
    const response = await this.fetchImpl(
      `${this.baseUrl}${API_PREFIX}${path}`,
      {
        method: 'POST',
        headers,
        credentials: this.credentials,
        body,
        signal,
      },
    );
    if (!response.ok) {
      throw await toHttpError(response);
    }
    return response;
  }
}

function decodeEventFrame(
  frame: string,
): JavaAgentEvent | JavaAgentResyncRequired | undefined {
  const { data, id, name } = parseEventFrameFields(frame);
  if (data.length === 0) return undefined;
  const parsed: unknown = JSON.parse(data.join('\n'));
  // Both frame shapes this stream carries are objects with a string `type`
  // (WebShellEvent and WebShellResyncRequired); anything else is corrupt.
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as { type?: unknown }).type !== 'string'
  )
    return undefined;
  // The server's only frame without an id: the cursor fell below the replay
  // floor, and the stream ends after it.
  if (name === RESYNC_REQUIRED && id === undefined) {
    return parsed as JavaAgentResyncRequired;
  }
  const event = parsed as JavaAgentEvent;
  return id === undefined || event.sequence === id
    ? event
    : { ...event, sequence: id };
}

async function toHttpError(
  response: Response,
): Promise<JavaManagedAgentHttpError> {
  let code = `http_${response.status}`;
  let message: string | undefined;
  let requestId = response.headers.get('x-request-id')?.trim() || undefined;
  let traceId = response.headers.get('x-trace-id')?.trim() || undefined;
  let removedWorkspaceId: string | undefined;
  try {
    const payload: unknown = await response.json();
    if (typeof payload === 'object' && payload !== null) {
      const error = (payload as Record<string, unknown>)['error'];
      if (typeof error === 'object' && error !== null) {
        const fields = error as Record<string, unknown>;
        if (typeof fields['code'] === 'string') code = fields['code'];
        if (typeof fields['message'] === 'string') message = fields['message'];
        if (typeof fields['removedWorkspaceId'] === 'string')
          removedWorkspaceId = fields['removedWorkspaceId'];
        if (typeof fields['request_id'] === 'string')
          requestId = fields['request_id'].trim() || undefined;
        if (typeof fields['trace_id'] === 'string')
          traceId = fields['trace_id'].trim() || undefined;
      }
    }
  } catch {
    // Preserve the stable HTTP fallback when the response is not JSON.
  }
  return new JavaManagedAgentHttpError(
    response.status,
    code,
    message,
    requestId,
    traceId,
    removedWorkspaceId,
  );
}

function createDeliverableSizeLimitError(maxBytes: number): Error {
  const error = new Error(
    `Deliverable content exceeds size limit (${maxBytes} bytes).`,
  );
  error.name = 'DeliverableSizeLimitError';
  return error;
}
