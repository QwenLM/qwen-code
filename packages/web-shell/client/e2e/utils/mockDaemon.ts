import type { Page, Route } from '@playwright/test';
import {
  DAEMON_APPROVAL_MODES,
  type DaemonApprovalMode,
  type DaemonCapabilities,
  type DaemonChannelsSnapshot,
  type DaemonChannelPairingRequest,
  type DaemonChannelTypeCatalog,
  type DaemonPersistedBranchedSession,
  type DaemonEvent,
  type DaemonRestoredSession,
  type DaemonSession,
  type DaemonSessionArtifact,
  type DaemonSessionArtifactsEnvelope,
  type DaemonSessionGroup,
  type DaemonSessionGroupCatalog,
  type DaemonSessionCatalogVersion,
  type DaemonSessionPrInfo,
  type DaemonSessionState,
  type DaemonSessionSummary,
  type DaemonSessionSubSessionTaskStatus,
  type DaemonRestoredStandaloneSession,
  type DaemonStandaloneSession,
  type DaemonStandaloneSessionSummary,
  type DaemonWorkspaceExtensionsStatus,
  type DaemonWorkspaceFile,
  type DaemonGitHubPullRequestList,
  type DaemonGitRemoteInfo,
  type DaemonWorkspaceGitStatus,
  type DaemonWorkspaceMcpResourcesStatus,
  type DaemonWorkspaceMcpStatus,
  type WorkspaceExtensionProjection,
  type DaemonWorkspaceHooksStatus,
  type DaemonWorkspaceMemoryStatus,
  type DaemonWorkspaceMcpToolsStatus,
  type DaemonWorkspaceProvidersStatus,
  type DaemonWorkspaceSettingsStatus,
  type DaemonWorkspaceSkillsStatus,
  type DaemonWorkspaceToolsStatus,
  type DaemonWorkspaceVoiceStatus,
  type ExtensionActiveOperations,
  type ExtensionUpdateCheckResponse,
  type GoalControlRequest,
  type GoalSnapshotV2,
  type PermissionResponse,
  type PromptRequest,
} from '@qwen-code/sdk/daemon';
import { installBootRetry } from './bootRetry';
import { installSseTransport, type SseTransport } from './sseTransport';

/** One transcript page as the mock daemon serves it. */
export interface MockTranscriptPage {
  events: DaemonEvent[];
  hasMore?: boolean;
  nextCursor?: string;
}

/** PR binding roles supported by the session metadata route. */
export type SessionPrRole = 'review' | 'verify' | 'fix';

/** Session PR entry widened with the route's closed-vocabulary `role` field. */
export type SessionPrWithRole = DaemonSessionPrInfo & {
  role?: SessionPrRole;
};

/** Cursors whose one-off failure has already been served, per scenario. */
const failedTranscriptReads = new WeakMap<object, Set<string>>();

export interface DaemonRequestRecord {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

export interface WebShellDaemonScenario {
  workspaceCwd: string;
  sessionId: string;
  clientId: string;
  displayName: string;
  currentModel: string;
  currentMode: string;
  capabilities: DaemonCapabilities;
  /** Extra fields merged into `GET /session/:id/supported-commands`. */
  supportedCommands?: Record<string, unknown>;
  /** Tasks returned by `GET /session/:id/tasks` (workflow snapshots included). */
  workflowTasks?: unknown[];
  /** Sent sub-session launches returned when `includeSubSessions=true`. */
  subSessions?: DaemonSessionSubSessionTaskStatus[];
  /** Definitions served by `GET /session/:id/saved-workflows/:name`, keyed by name. */
  savedWorkflowDetails?: Record<string, Record<string, unknown>>;
  providers: DaemonWorkspaceProvidersStatus;
  skills: DaemonWorkspaceSkillsStatus;
  settings: DaemonWorkspaceSettingsStatus;
  voice: DaemonWorkspaceVoiceStatus;
  extensions: DaemonWorkspaceExtensionsStatus;
  extensionOperations: ExtensionActiveOperations;
  extensionUpdateCheck: ExtensionUpdateCheckResponse;
  mcp: DaemonWorkspaceMcpStatus;
  /**
   * Per-workspace overrides for the sidebar overview facets, keyed by the
   * workspace cwd the qualified route names. Unlisted workspaces answer the
   * scenario-level `mcp` / `skills` and empty daemon-side facets, so a spec
   * can give a secondary workspace counts that differ from the primary's.
   */
  workspaceOverviews: Record<string, WorkspaceOverviewOverrides>;
  channelTypes: DaemonChannelTypeCatalog;
  channels: DaemonChannelsSnapshot;
  pairingRequests: Record<string, DaemonChannelPairingRequest[]>;
  pairingApprovals: Record<string, string[]>;
  pairingGroupApprovals: Record<string, string[]>;
  sessions: DaemonSessionSummary[];
  workspaceOrder: string[];
  workspaceOrderSaveError?: boolean;
  standaloneSessions: DaemonStandaloneSessionSummary[];
  standaloneCreateError?: {
    status: number;
    code: string;
    message: string;
  };
  sessionGroups: DaemonSessionGroup[];
  sessionCatalogVersion: DaemonSessionCatalogVersion;
  events: DaemonEvent[];
  state: DaemonSessionState;
  savedReasoningDefault?: string;
  contextDelayMs?: number;
  providersDelayMs?: number;
  /** Artifact list returned by `GET /session/:id/artifacts`. */
  artifacts: DaemonSessionArtifact[];
  /**
   * Pages served by `GET /session/:id/transcript`. Unset answers an empty page,
   * which is what a session with no persisted records reads as. `older` is
   * keyed by the `cursor` the previous page handed back, so a spec can walk
   * backwards. A `{ status }` entry answers that read with a failure instead
   * of a page; with `then`, only the first read fails and later ones get the
   * page, which is how a retry is exercised.
   */
  transcriptPage?: MockTranscriptPage & {
    older?: Record<
      string,
      MockTranscriptPage | { status: number; then?: MockTranscriptPage }
    >;
  };
  /** File contents served by `GET /file?path=...`, keyed by requested path. */
  workspaceFiles: Record<string, string>;
  /**
   * Directory names `GET /workspace-path-suggestions` lists for a requested
   * prefix, keyed by that prefix with or without its trailing separator. An
   * unlisted prefix answers an empty list.
   */
  pathSuggestions?: Record<string, string[]>;
  /**
   * Response for `GET /workspaces/:cwd/git`. Defaults to a null-branch status
   * (non-git workspace), matching the real daemon's graceful degradation.
   */
  gitStatus?: DaemonWorkspaceGitStatus;
  /**
   * Response for `GET /workspaces/:cwd/github/prs`. Defaults to an available,
   * empty pull-request list.
   */
  gitHubPrs?: DaemonGitHubPullRequestList;
  /** Response for `GET /workspaces/:cwd/git/branches`. */
  gitBranches?: unknown;
  /**
   * When true, a plain `POST .../git/checkout` (no stash/force in the body)
   * answers 409 dirty_working_tree; the stash resolution answers 200 with a
   * kept stash entry, the force resolution answers 200. Exercises the
   * branch picker's checkout resolution panel.
   */
  gitCheckoutDirty?: boolean;
  /**
   * Remotes served by `GET /workspaces/:cwd/git/remotes`. The add/remove
   * routes mutate this array in place so later reads see earlier writes.
   */
  gitRemotes?: DaemonGitRemoteInfo[];
  /** Response for `GET /workspaces/:cwd/git/diff`. */
  gitDiff?: unknown;
  /** Response for `GET /workspaces/:cwd/git/log`. */
  gitLog?: unknown;
  /** Response for `POST /session/:id/btw`. */
  btwAnswer?: string;
  /** Text streamed back by `POST /session/:id/generate`. */
  generationAnswer?: string;
  goalSnapshot: GoalSnapshotV2;
  /**
   * Per-workspace goal listings for `GET /workspaces/:id/goals`, keyed by
   * workspace id. Each entry projects exactly like the primary `/goals`
   * branch. The route gates on `capabilities.workspaces` registration (400
   * `workspace_mismatch`) and trust (403 `untrusted_workspace`), not on map
   * membership: an advertised workspace absent from the map lists empty.
   * An entry keyed by the PRIMARY workspace id is ignored — the primary
   * always derives from `goalSnapshot` on both surfaces.
   */
  goalsByWorkspace?: Record<
    string,
    {
      sessionId: string;
      displayName?: string | null;
      snapshot: GoalSnapshotV2;
    }
  >;
  /**
   * Sessions allocated by `POST /session` with a non-primary cwd. The real
   * daemon creates a fresh session in the requested workspace; the mock
   * mirrors that so picker-targeted creation and stranded-retry flows can
   * prove WHERE a goal landed (a fixed primary session id would reduce every
   * goal into the primary snapshot). Each entry owns its goal snapshot.
   */
  allocatedSessions: Array<{
    sessionId: string;
    workspaceCwd: string;
    displayName: string | null;
    snapshot: GoalSnapshotV2;
  }>;
  midTurnMessages: Array<{ messageId: string; text: string }>;
  pendingPrompts: Array<{
    promptId: string;
    text: string;
    state: 'queued' | 'running' | 'submitted';
  }>;
  queueSubmittedPrompts: boolean;
  /** Stateful response and replay used by historical branch E2E flows. */
  branch?: {
    sessionId: string;
    clientId?: string;
    displayName: string;
    events: DaemonEvent[];
  };
}

export interface MockDaemonController {
  scenario: WebShellDaemonScenario;
  sse: SseTransport<DaemonEvent>;
  requests: readonly DaemonRequestRecord[];
  sendEvent(event: DaemonEvent): Promise<void>;
  burstEvents(events: readonly DaemonEvent[]): Promise<void>;
  promptRequests(): DaemonRequestRecord[];
  permissionRequests(): DaemonRequestRecord[];
  modelRequests(): DaemonRequestRecord[];
  branchRequests(): DaemonRequestRecord[];
  configOptionRequests(): DaemonRequestRecord[];
}

export interface WorkspaceOverviewOverrides {
  mcp?: Partial<DaemonWorkspaceMcpStatus>;
  skills?: Partial<DaemonWorkspaceSkillsStatus>;
  extensions?: Partial<WorkspaceExtensionProjection>;
  memory?: Partial<DaemonWorkspaceMemoryStatus>;
  hooks?: Partial<DaemonWorkspaceHooksStatus>;
}

type ScenarioOverrides = Partial<
  Omit<
    WebShellDaemonScenario,
    | 'capabilities'
    | 'providers'
    | 'skills'
    | 'settings'
    | 'voice'
    | 'extensions'
    | 'extensionOperations'
    | 'extensionUpdateCheck'
    | 'mcp'
    | 'workspaceOverviews'
    | 'channelTypes'
    | 'channels'
    | 'pairingRequests'
    | 'pairingApprovals'
    | 'pairingGroupApprovals'
    | 'sessions'
    | 'sessionGroups'
    | 'sessionCatalogVersion'
    | 'state'
  >
> & {
  capabilities?: Partial<DaemonCapabilities>;
  providers?: Partial<DaemonWorkspaceProvidersStatus>;
  skills?: Partial<DaemonWorkspaceSkillsStatus>;
  settings?: Partial<DaemonWorkspaceSettingsStatus>;
  voice?: Partial<DaemonWorkspaceVoiceStatus>;
  extensions?: Partial<DaemonWorkspaceExtensionsStatus>;
  extensionOperations?: Partial<ExtensionActiveOperations>;
  extensionUpdateCheck?: Partial<ExtensionUpdateCheckResponse>;
  mcp?: Partial<DaemonWorkspaceMcpStatus>;
  workspaceOverviews?: Record<string, WorkspaceOverviewOverrides>;
  channelTypes?: DaemonChannelTypeCatalog;
  channels?: DaemonChannelsSnapshot;
  pairingRequests?: Record<string, DaemonChannelPairingRequest[]>;
  pairingApprovals?: Record<string, string[]>;
  pairingGroupApprovals?: Record<string, string[]>;
  sessions?: DaemonSessionSummary[];
  sessionGroups?: DaemonSessionGroup[];
  sessionCatalogVersion?: DaemonSessionCatalogVersion;
  state?: Partial<DaemonSessionState>;
};

const now = '2026-07-03T00:00:00.000Z';

export function applyScenarioCurrentModel(
  scenario: WebShellDaemonScenario,
  modelId: string,
): void {
  scenario.currentModel = modelId;
  const models =
    scenario.state.models && typeof scenario.state.models === 'object'
      ? scenario.state.models
      : {};
  scenario.state.models = {
    ...models,
    currentModelId: modelId,
  };
  scenario.providers = {
    ...scenario.providers,
    current: {
      ...scenario.providers.current,
      modelId,
      fastModelId: modelId,
    },
    providers: scenario.providers.providers.map((provider) => ({
      ...provider,
      models: provider.models?.map((model) => ({
        ...model,
        isCurrent: model.modelId === modelId,
      })),
    })),
  };
}

export const DEFAULT_DAEMON_CAPABILITIES_FEATURES = [
  'session_events',
  'permission_vote',
  'session_permission_vote',
  'session_scope_override',
  'session_source_metadata',
  'session_btw_stream',
  'session_shell_command',
  'workspace_settings',
  'workspace_voice',
] as const;

export function createWebShellDaemonScenario(
  overrides: ScenarioOverrides = {},
): WebShellDaemonScenario {
  const workspaceCwd = overrides.workspaceCwd ?? '/tmp/qwen-web-shell-e2e';
  const sessionId = overrides.sessionId ?? 'web-shell-e2e-session';
  const clientId = overrides.clientId ?? 'web-shell-e2e-client';
  const displayName = overrides.displayName ?? 'E2E Harness Session';
  const currentModel = overrides.currentModel ?? 'qwen-test';
  const currentMode = overrides.currentMode ?? 'default';
  const state: DaemonSessionState = {
    displayName,
    models: {
      currentModelId: currentModel,
      availableModels: [
        {
          modelId: currentModel,
          baseModelId: currentModel,
          name: 'Qwen Test',
          contextLimit: 32_768,
        },
        {
          modelId: 'qwen-test-alt',
          baseModelId: 'qwen-test-alt',
          name: 'Qwen Test Alt',
          contextLimit: 16_384,
        },
      ],
    },
    modes: {
      currentModeId: currentMode,
    },
    ...(overrides.state ?? {}),
  };

  const capabilities: DaemonCapabilities = {
    v: 1,
    mode: 'http-bridge',
    features: [...DEFAULT_DAEMON_CAPABILITIES_FEATURES],
    modelServices: ['qwen-test'],
    transports: ['rest-sse'],
    workspaceCwd,
    qwenCodeVersion: '0.0.0-e2e',
    shell: 'bash',
    ...(overrides.capabilities ?? {}),
  };

  const providers: DaemonWorkspaceProvidersStatus = {
    v: 1,
    workspaceCwd,
    initialized: true,
    acpChannelLive: true,
    approvalMode: currentMode as DaemonWorkspaceProvidersStatus['approvalMode'],
    current: {
      authType: 'qwen-oauth',
      modelId: currentModel,
      fastModelId: currentModel,
    },
    providers: [
      {
        kind: 'model_provider',
        status: 'ok',
        authType: 'qwen-oauth',
        current: true,
        models: [
          {
            modelId: currentModel,
            baseModelId: currentModel,
            name: 'Qwen Test',
            contextLimit: 32_768,
            isCurrent: true,
            isRuntime: true,
          },
          {
            modelId: 'qwen-test-alt',
            baseModelId: 'qwen-test-alt',
            name: 'Qwen Test Alt',
            contextLimit: 16_384,
            isCurrent: false,
            isRuntime: true,
          },
        ],
      },
    ],
    ...(overrides.providers ?? {}),
  };

  const skills: DaemonWorkspaceSkillsStatus = {
    v: 1,
    workspaceCwd,
    initialized: true,
    skills: [],
    ...(overrides.skills ?? {}),
  };

  const settings: DaemonWorkspaceSettingsStatus = {
    v: 1,
    settings: [],
    ...(overrides.settings ?? {}),
  };

  const voice: DaemonWorkspaceVoiceStatus = {
    v: 1,
    workspaceCwd,
    enabled: false,
    mode: 'hold',
    language: 'en',
    voiceModel: null,
    availableVoiceModels: [],
    ...(overrides.voice ?? {}),
  };

  const extensions: DaemonWorkspaceExtensionsStatus = {
    v: 1,
    workspaceCwd,
    initialized: true,
    extensions: [],
    errors: [],
    ...(overrides.extensions ?? {}),
  };

  const extensionOperations: ExtensionActiveOperations = {
    v: 1,
    operations: [],
    ...(overrides.extensionOperations ?? {}),
  };

  const extensionUpdateCheck: ExtensionUpdateCheckResponse = {
    states: {},
    ...(overrides.extensionUpdateCheck ?? {}),
  };

  const mcp: DaemonWorkspaceMcpStatus = {
    v: 1,
    workspaceCwd,
    initialized: true,
    discoveryState: 'completed',
    servers: [],
    errors: [],
    clientCount: 0,
    budgetMode: 'off',
    budgets: [],
    ...(overrides.mcp ?? {}),
  };

  // Clone the caller-supplied collections that routes mutate in place:
  // sessions here, standaloneSessions, midTurnMessages and gitRemotes below,
  // and goalsByWorkspace. gitRemotes counts because materializeRemotes hands
  // the array itself to the add/remove routes, which splice and push it.
  // Notification-path cases mutate these after install, and without the clone
  // that mutation would reach the caller's fixture and leak into every later
  // case sharing it. installMockDaemon still holds the scenario itself by
  // reference, so those mutations stay visible to routes. allocatedSessions is
  // factory-owned, and whole-field reassignments (capabilities, channels,
  // providers, pairing*, workspaceOrder, goalSnapshot) replace the reference
  // rather than writing into the caller's value, so neither needs a clone.
  const sessions = structuredClone(
    overrides.sessions ?? [
      {
        sessionId,
        workspaceCwd,
        createdAt: now,
        updatedAt: now,
        displayName,
        clientCount: 1,
        hasActivePrompt: false,
      },
      {
        sessionId: 'previous-session',
        workspaceCwd,
        createdAt: now,
        updatedAt: now,
        displayName: 'Previous Session',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ],
  );

  return {
    workspaceCwd,
    sessionId,
    clientId,
    displayName,
    currentModel,
    currentMode,
    capabilities,
    providers,
    skills,
    settings,
    voice,
    extensions,
    extensionOperations,
    extensionUpdateCheck,
    mcp,
    workspaceOverviews: overrides.workspaceOverviews ?? {},
    channelTypes: overrides.channelTypes ?? [],
    channels: overrides.channels ?? { revision: '1', instances: {} },
    pairingRequests: overrides.pairingRequests ?? {},
    pairingApprovals: overrides.pairingApprovals ?? {},
    pairingGroupApprovals: overrides.pairingGroupApprovals ?? {},
    sessions,
    workspaceOrder: overrides.workspaceOrder ?? [],
    workspaceOrderSaveError: overrides.workspaceOrderSaveError,
    standaloneSessions: structuredClone(overrides.standaloneSessions ?? []),
    standaloneCreateError: overrides.standaloneCreateError,
    sessionGroups: overrides.sessionGroups ?? [],
    sessionCatalogVersion: overrides.sessionCatalogVersion ?? {
      generation: 'web-shell-e2e',
      revision: 0,
    },
    events: overrides.events ?? [],
    state,
    contextDelayMs: overrides.contextDelayMs,
    supportedCommands: overrides.supportedCommands,
    workflowTasks: overrides.workflowTasks,
    subSessions: overrides.subSessions
      ? structuredClone(overrides.subSessions)
      : undefined,
    savedWorkflowDetails: overrides.savedWorkflowDetails,
    providersDelayMs: overrides.providersDelayMs,
    artifacts: overrides.artifacts ?? [],
    transcriptPage: overrides.transcriptPage,
    workspaceFiles: overrides.workspaceFiles ?? {},
    pathSuggestions: overrides.pathSuggestions,
    gitStatus: overrides.gitStatus,
    gitHubPrs: overrides.gitHubPrs,
    gitBranches: overrides.gitBranches,
    gitCheckoutDirty: overrides.gitCheckoutDirty,
    gitRemotes: overrides.gitRemotes
      ? structuredClone(overrides.gitRemotes)
      : undefined,
    gitDiff: overrides.gitDiff,
    gitLog: overrides.gitLog,
    btwAnswer: overrides.btwAnswer,
    generationAnswer: overrides.generationAnswer,
    goalSnapshot: overrides.goalSnapshot ?? {
      v: 2,
      goal: null,
      activity: 'idle',
    },
    goalsByWorkspace: overrides.goalsByWorkspace
      ? structuredClone(overrides.goalsByWorkspace)
      : undefined,
    allocatedSessions: [],
    midTurnMessages: structuredClone(overrides.midTurnMessages ?? []),
    pendingPrompts: structuredClone(overrides.pendingPrompts ?? []),
    queueSubmittedPrompts: overrides.queueSubmittedPrompts ?? false,
    branch: overrides.branch,
  };
}

/**
 * One daemon installed on a page, addressable by the proxy routes the shell
 * uses to reach a second computer without navigating away from the first.
 */
interface DaemonPeer {
  scenario: WebShellDaemonScenario;
  requests: DaemonRequestRecord[];
  routePattern?: RegExp;
  routeHandler?: (route: Route) => Promise<void>;
}

/**
 * Daemons installed on one page, keyed by origin. A real daemon answers
 * `/remote-workspace-path-suggestions` and `/remote-workspaces` by fetching the
 * target daemon server-side; the mock has no server side, so the route handler
 * for the page origin dispatches to the mock installed for the target origin
 * and records the forwarded request there, exactly as the upstream daemon would
 * see it. Keyed by page so scenarios never leak between tests.
 */
const installedDaemons = new WeakMap<Page, Map<string, DaemonPeer>>();

export async function installMockDaemon(
  page: Page,
  scenario: WebShellDaemonScenario,
  options: { baseURL?: string } = {},
): Promise<MockDaemonController> {
  const baseURL = options.baseURL ?? getPlaywrightBaseURL();
  const baseOrigin = new URL(baseURL).origin;
  const requests: DaemonRequestRecord[] = [];
  const peers = installedDaemons.get(page) ?? new Map<string, DaemonPeer>();
  installedDaemons.set(page, peers);
  const previousPeer = peers.get(baseOrigin);
  const resolvePeer = (origin: string): DaemonPeer | undefined =>
    origin ? peers.get(origin) : undefined;
  // Most app specs install their daemon before navigating, so hooking the
  // boot retry here covers them without a page-setup line in each spec.
  await installBootRetry(page);
  const sse = await installSseTransport<DaemonEvent>(page, { baseURL });

  // Match only daemon endpoints via a server-side RegExp so Playwright
  // continues Vite dev-server module requests in-process without a per-module
  // RPC round-trip to the test worker.
  const routePattern = daemonUrlPattern(baseOrigin);
  const routeHandler = async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const path = url.pathname;

    if (url.origin !== baseOrigin) {
      await route.fallback();
      return;
    }

    if (!isDaemonPath(path)) {
      await route.fallback();
      return;
    }

    const body = readRequestBody(request.postData());
    requests.push({
      method,
      path,
      body,
      headers: request.headers(),
    });

    if (!isDaemonRoute(method, path)) {
      await methodNotAllowed(route, method, path);
      return;
    }

    await handleDaemonRoute(
      route,
      method,
      path,
      scenario,
      body,
      url.searchParams,
      resolvePeer,
    );
  };

  peers.set(baseOrigin, { scenario, requests, routePattern, routeHandler });
  await page.route(routePattern, routeHandler);
  if (previousPeer?.routePattern && previousPeer.routeHandler) {
    await page.unroute(previousPeer.routePattern, previousPeer.routeHandler);
  }

  return {
    scenario,
    sse,
    requests,
    sendEvent: (event) => sse.send(event),
    burstEvents: (events) => sse.burst(events),
    promptRequests: () =>
      requests.filter((request) =>
        /\/session\/[^/]+\/prompt\/?$/.test(request.path),
      ),
    permissionRequests: () =>
      requests.filter((request) => /\/permission\/[^/]+$/.test(request.path)),
    modelRequests: () =>
      requests.filter((request) =>
        /\/session\/[^/]+\/model$/.test(request.path),
      ),
    branchRequests: () =>
      requests.filter((request) =>
        /\/session\/[^/]+\/branch\/?$/.test(request.path),
      ),
    configOptionRequests: () =>
      requests.filter((request) =>
        /\/session\/[^/]+\/config-option$/.test(request.path),
      ),
  };
}

export function userTextEvent(
  text: string,
  options: { id?: number; sessionId?: string; promptId?: string } = {},
): DaemonEvent {
  return sessionUpdateEvent(
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text },
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      // Mirrors the production replay stamp: the user record's
      // daemonPromptId lands in the chunk's `_meta.promptId`.
      ...(options.promptId ? { _meta: { promptId: options.promptId } } : {}),
    },
    options.id,
  );
}

export function assistantTextEvent(
  text: string,
  options: {
    id?: number;
    sessionId?: string;
    branchRecordId?: string;
  } = {},
): DaemonEvent {
  return sessionUpdateEvent(
    {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.branchRecordId
        ? {
            _meta: {
              qwenTranscript: { branchRecordId: options.branchRecordId },
            },
          }
        : {}),
    },
    options.id,
  );
}

export function thoughtTextEvent(
  text: string,
  options: { id?: number; sessionId?: string } = {},
): DaemonEvent {
  return sessionUpdateEvent(
    {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text },
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    },
    options.id,
  );
}

export function toolCallEvent(
  toolCallId: string,
  toolName: string,
  rawInput: Record<string, unknown>,
  options: { id?: number; rawOutput?: Record<string, unknown> } = {},
): DaemonEvent {
  return sessionUpdateEvent(
    {
      sessionUpdate: 'tool_call',
      toolCallId,
      toolName,
      title: toolName,
      kind: 'other',
      status: 'completed',
      rawInput,
      ...(options.rawOutput ? { rawOutput: options.rawOutput } : {}),
    },
    options.id,
  );
}

export function turnCompleteEvent(
  promptId: string,
  options: { id?: number; sessionId?: string } = {},
): DaemonEvent {
  return {
    ...(options.id !== undefined ? { id: options.id } : {}),
    v: 1,
    type: 'turn_complete',
    data: {
      promptId,
      sessionId: options.sessionId,
      stopReason: 'end_turn',
    },
  };
}

export function replayCompleteEvent(
  options: { replayedCount?: number; sessionId?: string } = {},
): DaemonEvent {
  return {
    v: 1,
    type: 'replay_complete',
    data: {
      sessionId: options.sessionId,
      replayedCount: options.replayedCount ?? 0,
    },
  };
}

export function permissionRequestEvent(
  requestId: string,
  options: { id?: number; sessionId?: string; toolCall?: unknown } = {},
): DaemonEvent {
  return {
    ...(options.id !== undefined ? { id: options.id } : {}),
    v: 1,
    type: 'permission_request',
    data: {
      requestId,
      sessionId: options.sessionId,
      toolCall: options.toolCall ?? {
        name: 'Bash',
        input: {
          command: 'printf web-shell-e2e',
        },
      },
      options: [
        { optionId: 'allow_once', label: 'Allow', kind: 'allow_once' },
        { optionId: 'cancel', label: 'Reject', kind: 'reject_once' },
      ],
    },
  };
}

export function sessionUpdateEvent(
  update: Record<string, unknown>,
  id?: number,
): DaemonEvent {
  return {
    ...(id !== undefined ? { id } : {}),
    v: 1,
    type: 'session_update',
    data: { update },
  };
}

function getPlaywrightBaseURL(): string {
  const port = process.env['PLAYWRIGHT_PORT'] ?? '5174';
  return process.env['PLAYWRIGHT_BASE_URL'] ?? `http://127.0.0.1:${port}`;
}

function readRequestBody(raw: string | null): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

// Mirror production query modes: `group=pinned` is the pinned bucket;
// `group=all` (and missing group) returns the full active list. The UI
// renders pinned rows in the Pinned section and keeps them inside their
// named groups; unassigned pinned rows stay out of Ungrouped.
function filterScenarioSessions(
  scenario: WebShellDaemonScenario,
  searchParams: URLSearchParams,
  workspaceCwd: string,
): DaemonSessionSummary[] {
  const group = searchParams.get('group');
  const sourceType = searchParams.get('sourceType');
  const workspaceSessions = scenario.sessions.filter(
    (session) => session.workspaceCwd === workspaceCwd,
  );
  const sourceSessions = sourceType
    ? workspaceSessions.filter(
        (session) =>
          session.sourceType === sourceType ||
          (sourceType === 'default' &&
            (session.sourceType === undefined ||
              session.sourceType === 'qwen-live')),
      )
    : workspaceSessions;
  return group === 'pinned'
    ? sourceSessions.filter((session) => Boolean(session.isPinned))
    : sourceSessions;
}

type WorkspaceSessionsRouteMatch = {
  workspaceCwd: string;
  liveState: boolean;
};

function decodeRouteSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function matchWorkspaceSessionsRoute(
  path: string,
): WorkspaceSessionsRouteMatch | undefined {
  const liveStateMatch = path.match(
    /^\/workspaces\/([^/]+)\/sessions\/live-state\/?$/,
  );
  if (liveStateMatch) {
    const workspaceCwd = decodeRouteSegment(liveStateMatch[1]);
    if (workspaceCwd === undefined) return undefined;
    return {
      workspaceCwd,
      liveState: true,
    };
  }

  const sessionsMatch =
    path.match(/^\/workspaces\/([^/]+)\/sessions\/?$/) ??
    path.match(/^\/workspace\/([^/]+)\/sessions\/?$/);
  if (!sessionsMatch) {
    return undefined;
  }
  const workspaceCwd = decodeRouteSegment(sessionsMatch[1]);
  if (workspaceCwd === undefined) return undefined;

  return {
    workspaceCwd,
    liveState: false,
  };
}

const DAEMON_PATH_SEGMENTS: readonly string[] = [
  '/(?:health|daemon/status|daemon/inbox/agent(?:/status|/cases)?|capabilities|workspace-order|brand|auth/subscription|workspace-path-suggestions|remote-workspace-path-suggestions|remote-workspaces|workspaces|session|goals)',
  '/file/?',
  '/permission/[^/?#]+/?',
  '/standalone/sessions(?:/[^/?#]+(?:/(?:load|resume|repair-directory|metadata|export))?/?)?',
  '/workspace/(?:models(?:/test)?|settings|hooks|providers|skills|tools|extensions(?:/(?:operations|check-updates))?|mcp(?:/[^/?#]+/(?:tools|resources)/?)?|voice)',
  // Remotes are scoped-only in the real daemon; the legacy git table
  // intentionally omits them.
  '/workspace/git/(?:branches|checkout|branch|push|pull|commit|diff|log)/?',
  '/workspace/github/(?:prs/create|default-branch)/?',
  '/autofix-pr/watch-diagnostics/?',
  '/workspace/[^/?#]+/sessions/?',
  '/workspace/[^?#]+/(?:sessions/search|session-groups)/?',
  '/workspaces/[^/?#]+/(?:voice|providers|settings(?:/vision-bridge)?|skills|mcp|extensions|memory|hooks|open|channel-types|channels(?:/[^/?#]+(?:/(?:pairing-requests(?:/approve)?|pairing-approvals))?)?|sessions(?:/(?:live-state|search))?|session-groups|goals|session/[^/?#]+/metadata|models(?:/test)?)/?',
  '/workspaces/[^?#]+/git(?:/(?:branches|checkout|branch|push|pull|commit|conflict-preflight|diff|log|remotes|remote(?:/remove)?))?/?',
  '/workspaces/[^?#]+/github/(?:prs(?:/(?:resolve|create))?|default-branch)/?',
  '/session/[^/?#]+/(?:metadata|artifacts|transcript|pending-prompts(?:/[^/?#]+)?|goal|status|stats|tasks|saved-workflows/[^/?#]+|mid-turn-message|mid-turn-messages(?:/[^/?#]+)?|btw/stream(?:/[^/?#]+)?|load|resume|branch|prompt|permission/[^/?#]+|context(?:-usage)?|supported-commands|events|model|config-option|approval-mode|heartbeat|cancel|detach|btw|generate)/?',
];

const DAEMON_PATH_BODY = DAEMON_PATH_SEGMENTS.join('|');
const DAEMON_PATH_REGEX = new RegExp(`^(?:${DAEMON_PATH_BODY})$`);
const WORKSPACE_SESSIONS_ROUTE_PATTERN =
  /^\/workspaces?\/[^/]+\/sessions(?:\/live-state)?\/?$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function daemonUrlPattern(baseOrigin: string): RegExp {
  return new RegExp(
    `^${escapeRegExp(baseOrigin)}(?:${DAEMON_PATH_BODY})(?:[?#].*)?$`,
  );
}

export function isDaemonPath(path: string): boolean {
  if (!DAEMON_PATH_REGEX.test(path)) {
    return false;
  }
  if (WORKSPACE_SESSIONS_ROUTE_PATTERN.test(path)) {
    return Boolean(matchWorkspaceSessionsRoute(path));
  }
  return true;
}

function isDaemonRoute(method: string, path: string): boolean {
  if ((method === 'GET' || method === 'POST') && path === '/workspace-order')
    return true;
  if (
    method === 'GET' &&
    (path === '/health' ||
      path === '/daemon/status' ||
      path === '/capabilities' ||
      path === '/brand')
  ) {
    return true;
  }
  if (method === 'GET' && path === '/auth/subscription') return true;
  if (
    method === 'GET' &&
    (path === '/daemon/inbox/agent/status' ||
      path === '/daemon/inbox/agent/cases')
  ) {
    return true;
  }
  if (method === 'GET' && /^\/autofix-pr\/watch-diagnostics\/?$/.test(path)) {
    return true;
  }
  if (
    (method === 'GET' || method === 'PATCH' || method === 'DELETE') &&
    (path === '/workspace/models' ||
      /^\/workspaces\/[^/]+\/models\/?$/.test(path))
  ) {
    return true;
  }
  if (method === 'GET' && path === '/workspace-path-suggestions') return true;
  if (method === 'GET' && path === '/remote-workspace-path-suggestions') {
    return true;
  }
  if (method === 'POST' && path === '/workspaces') return true;
  if (method === 'POST' && path === '/remote-workspaces') return true;
  if (
    (method === 'GET' || method === 'POST' || method === 'DELETE') &&
    path === '/workspace/settings'
  ) {
    return true;
  }
  if (
    (method === 'GET' || method === 'DELETE') &&
    /^\/workspaces\/[^/]+\/channels\/[^/]+\/pairing-approvals\/?$/.test(path)
  ) {
    return true;
  }
  if (method === 'GET' && path === '/workspace/providers') return true;
  if (method === 'GET' && path === '/workspace/hooks') return true;
  if (method === 'GET' && path === '/workspace/skills') return true;
  if (method === 'GET' && path === '/workspace/tools') return true;
  if (method === 'GET' && path === '/workspace/extensions') return true;
  if (method === 'GET' && path === '/workspace/extensions/operations') {
    return true;
  }
  if (method === 'POST' && path === '/workspace/extensions/check-updates') {
    return true;
  }
  if (method === 'GET' && path === '/workspace/mcp') return true;
  if (method === 'GET' && path === '/workspace/voice') return true;
  if (
    (method === 'GET' || method === 'POST' || method === 'DELETE') &&
    /^\/workspaces\/[^/]+\/settings\/?$/.test(path)
  ) {
    return true;
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/[^/]+\/(voice|providers)\/?$/.test(path)
  ) {
    return true;
  }
  if (method === 'GET' && /^\/workspaces\/[^/]+\/skills\/?$/.test(path)) {
    return true;
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/[^/]+\/(mcp|extensions|memory|hooks)\/?$/.test(path)
  ) {
    return true;
  }
  if (method === 'POST' && /^\/workspaces\/[^/]+\/open\/?$/.test(path)) {
    return true;
  }
  if (method === 'GET' && /^\/workspace\/mcp\/[^/]+\/tools\/?$/.test(path)) {
    return true;
  }
  if (
    method === 'GET' &&
    /^\/workspace\/mcp\/[^/]+\/resources\/?$/.test(path)
  ) {
    return true;
  }
  const workspaceSessionsRoute = matchWorkspaceSessionsRoute(path);
  if (method === 'GET' && workspaceSessionsRoute) {
    return true;
  }
  if (
    method === 'GET' &&
    (/^\/workspace\/.+\/sessions\/search\/?$/.test(path) ||
      /^\/workspaces\/[^/]+\/sessions\/search\/?$/.test(path))
  ) {
    return true;
  }
  if (
    method === 'GET' &&
    (/^\/workspace\/.+\/session-groups\/?$/.test(path) ||
      /^\/workspaces\/[^/]+\/session-groups\/?$/.test(path))
  ) {
    return true;
  }
  if (
    method === 'GET' &&
    (/^\/workspaces\/[^/]+\/channel-types\/?$/.test(path) ||
      /^\/workspaces\/[^/]+\/channels\/?$/.test(path) ||
      /^\/workspaces\/[^/]+\/channels\/events\/?$/.test(path))
  ) {
    return true;
  }
  if (
    (method === 'PUT' || method === 'DELETE') &&
    /^\/workspaces\/[^/]+\/channels\/[^/]+\/?$/.test(path)
  ) {
    return true;
  }
  if (
    (method === 'GET' || method === 'POST') &&
    /^\/workspaces\/[^/]+\/channels\/[^/]+\/pairing-requests(?:\/approve)?\/?$/.test(
      path,
    )
  ) {
    return true;
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/.+\/git\/(branches|conflict-preflight|diff|log|remotes)\/?$/.test(
      path,
    )
  )
    return true;
  if (
    method === 'GET' &&
    /^\/workspace\/git\/(branches|diff|log)\/?$/.test(path)
  )
    return true;
  if (
    method === 'POST' &&
    /^\/workspaces\/.+\/git\/(checkout|branch|push|pull|commit|remote|remote\/remove)\/?$/.test(
      path,
    )
  )
    return true;
  if (
    method === 'POST' &&
    /^\/workspace\/git\/(checkout|branch|push|pull|commit)\/?$/.test(path)
  )
    return true;
  if (
    method === 'GET' &&
    /^\/workspaces\/.+\/github\/default-branch\/?$/.test(path)
  )
    return true;
  if (method === 'GET' && /^\/workspace\/github\/default-branch\/?$/.test(path))
    return true;
  if (
    method === 'POST' &&
    /^\/workspaces\/.+\/github\/prs\/create\/?$/.test(path)
  )
    return true;
  if (method === 'POST' && /^\/workspace\/github\/prs\/create\/?$/.test(path))
    return true;
  if (method === 'POST' && /^\/session\/[^/]+\/btw(?:\/stream)?\/?$/.test(path))
    return true;
  if (method === 'POST' && /^\/session\/[^/]+\/generate\/?$/.test(path))
    return true;
  if (
    method === 'DELETE' &&
    /^\/session\/[^/]+\/btw\/stream\/[^/]+$/.test(path)
  )
    return true;
  if (method === 'GET' && /^\/file\/?$/.test(path)) return true;
  if (method === 'GET' && /^\/session\/[^/]+\/artifacts\/?$/.test(path)) {
    return true;
  }
  if (method === 'GET' && /^\/session\/[^/]+\/transcript\/?$/.test(path)) {
    return true;
  }
  if (method === 'POST' && path === '/session') return true;
  if (
    path === '/standalone/sessions' &&
    (method === 'GET' || method === 'POST')
  ) {
    return true;
  }
  if (
    method === 'POST' &&
    /^\/standalone\/sessions\/(archive|unarchive|delete)\/?$/.test(path)
  ) {
    return true;
  }
  if (
    method === 'GET' &&
    /^\/standalone\/sessions\/[^/]+(?:\/export)?\/?$/.test(path)
  ) {
    return true;
  }
  if (
    method === 'POST' &&
    /^\/standalone\/sessions\/[^/]+\/(load|resume|repair-directory)\/?$/.test(
      path,
    )
  ) {
    return true;
  }
  if (
    method === 'PATCH' &&
    /^\/standalone\/sessions\/[^/]+\/metadata\/?$/.test(path)
  ) {
    return true;
  }
  if (
    method === 'PATCH' &&
    (/^\/session\/[^/]+\/metadata\/?$/.test(path) ||
      /^\/workspaces\/[^/]+\/session\/[^/]+\/metadata\/?$/.test(path))
  ) {
    return true;
  }
  if (method === 'GET' && path === '/goals') return true;
  if (method === 'GET' && /^\/workspaces\/[^/]+\/goals\/?$/.test(path)) {
    return true;
  }
  if (
    (method === 'GET' || method === 'POST') &&
    /^\/session\/[^/]+\/goal\/?$/.test(path)
  ) {
    return true;
  }
  if (
    method === 'POST' &&
    /^\/session\/[^/]+\/mid-turn-message\/?$/.test(path)
  ) {
    return true;
  }
  if (
    (method === 'GET' || method === 'DELETE') &&
    /^\/session\/[^/]+\/mid-turn-messages(?:\/[^/]+)?\/?$/.test(path)
  ) {
    return true;
  }
  if (method === 'POST' && /^\/permission\/[^/]+\/?$/.test(path)) return true;
  if (
    (method === 'GET' || method === 'DELETE') &&
    /^\/session\/[^/]+\/pending-prompts(?:\/[^/]+)?\/?$/.test(path)
  ) {
    return true;
  }
  if (method === 'GET' && /^\/session\/[^/]+\/events\/?$/.test(path)) {
    return true;
  }
  if (method === 'GET' && /^\/session\/[^/]+\/status\/?$/.test(path)) {
    return true;
  }
  if (method === 'GET' && /^\/session\/[^/]+\/stats\/?$/.test(path)) {
    return true;
  }
  if (method === 'GET' && /^\/workspaces\/.+\/git\/?$/.test(path)) {
    return true;
  }
  if (method === 'GET' && /^\/workspaces\/.+\/github\/prs\/?$/.test(path)) {
    return true;
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/.+\/github\/prs\/resolve\/?$/.test(path)
  ) {
    return true;
  }
  if (
    method === 'POST' &&
    /^\/session\/[^/]+\/(load|resume|branch|prompt|permission\/[^/]+|model|config-option|approval-mode|heartbeat|cancel|detach)\/?$/.test(
      path,
    )
  ) {
    return true;
  }
  return (
    (method === 'GET' &&
      /^\/session\/[^/]+\/(context(?:-usage)?|supported-commands|tasks)\/?$/.test(
        path,
      )) ||
    (method === 'GET' &&
      /^\/session\/[^/]+\/saved-workflows\/[^/]+\/?$/.test(path))
  );
}

// The remotes list lives on the scenario so the add/remove routes can
// mutate what later GETs (and later mutations) observe — the same contract
// the real daemon's fresh-list responses give the client.
function materializeRemotes(
  scenario: WebShellDaemonScenario,
): DaemonGitRemoteInfo[] {
  scenario.gitRemotes ??= [
    {
      name: 'origin',
      fetchUrl: 'https://example.com/o/r.git',
      pushUrl: 'https://example.com/o/r.git',
      extraFetchUrls: 0,
      extraPushUrls: 0,
      promisor: false,
      customRefspec: false,
      otherSettings: 0,
    },
  ];
  return scenario.gitRemotes;
}

function plainRemote(name: string, url: string): DaemonGitRemoteInfo {
  return {
    name,
    fetchUrl: url,
    pushUrl: url,
    extraFetchUrls: 0,
    extraPushUrls: 0,
    promisor: false,
    customRefspec: false,
    otherSettings: 0,
  };
}

/** Directory listing the daemon answers with, for a requested prefix. */
function pathSuggestionsPayload(
  scenario: WebShellDaemonScenario,
  prefix: string,
): Record<string, unknown> {
  const listed =
    scenario.pathSuggestions?.[prefix] ??
    scenario.pathSuggestions?.[prefix.replace(/\/+$/, '')] ??
    [];
  const base = !prefix || prefix.endsWith('/') ? prefix : `${prefix}/`;
  return {
    kind: 'workspace-path-suggestions',
    dir: prefix,
    sep: '/',
    suggestions: listed.map((name) => ({ name, path: `${base}${name}` })),
    truncated: false,
  };
}

/**
 * Registers a workspace and reports it, the way `POST /workspaces` does. Also
 * used by the proxy route, which registers on the target daemon's behalf.
 */
function registerWorkspacePayload(
  scenario: WebShellDaemonScenario,
  body: unknown,
): Record<string, unknown> {
  const record = isRecord(body) ? body : {};
  const cwd = typeof record['cwd'] === 'string' ? record['cwd'] : '';
  const displayName =
    typeof record['displayName'] === 'string'
      ? record['displayName']
      : undefined;
  const workspace = {
    id: `e2e-${cwd.replace(/[^a-zA-Z0-9]+/g, '-')}`,
    cwd,
    ...(displayName ? { displayName } : {}),
    primary: false,
    trusted: true,
  };
  // Mutate the capability snapshot so the refresh the app performs right
  // after registering reports the new workspace, as the real daemon does.
  scenario.capabilities = {
    ...scenario.capabilities,
    workspaces: [...(scenario.capabilities.workspaces ?? []), workspace],
  };
  return { ...workspace, persisted: record['persist'] === true };
}

/** The proxy routes only forward to a plain HTTP(S) origin. */
function daemonOriginParam(raw: string | null): string {
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function remoteUnreachable(): Record<string, unknown> {
  return {
    error: 'Failed to reach remote daemon',
    code: 'remote_unreachable',
  };
}

export async function handleDaemonRoute(
  route: Route,
  method: string,
  path: string,
  scenario: WebShellDaemonScenario,
  body: unknown,
  searchParams: URLSearchParams = new URLSearchParams(),
  resolvePeer?: (origin: string) => DaemonPeer | undefined,
): Promise<void> {
  if (path === '/workspace-order') {
    if (method === 'POST') {
      if (scenario.workspaceOrderSaveError) {
        await json(
          route,
          {
            error: 'Failed to persist workspace order',
            code: 'workspace_registration_store_error',
          },
          500,
        );
        return;
      }
      scenario.workspaceOrder = getRecordValue(body, 'cwds') as string[];
    }
    await json(route, { cwds: scenario.workspaceOrder });
    return;
  }
  if (method === 'GET' && path === '/health') {
    await json(route, { status: 'ok' });
    return;
  }
  if (method === 'GET' && path === '/daemon/inbox/agent/status') {
    // The sidebar decision snapshot probes scheduler status on every page.
    await json(route, {
      mode: 'off',
      queued: 0,
      running: 0,
      callsLastHour: 0,
      createdLastDay: 0,
    });
    return;
  }
  if (method === 'GET' && path === '/daemon/inbox/agent/cases') {
    await json(route, { items: [] });
    return;
  }
  if (method === 'GET' && /^\/autofix-pr\/watch-diagnostics\/?$/.test(path)) {
    // PR Watches polls this while the page is open. Serve a clean snapshot so
    // mock-daemon specs never fall through to Vite's proxy and log 502s.
    await json(route, {
      v: 1,
      now: new Date().toISOString(),
      watches: [],
      unreadableCount: 0,
      invalidCount: 0,
      truncated: false,
    });
    return;
  }
  if (method === 'GET' && path === '/daemon/status') {
    // The overload pause hook polls GET /daemon/status?detail=summary at boot
    // and every 5 s. Serve a minimal healthy summary (omitting loadAdmission,
    // matching older daemons so no overload strip triggers unless a spec
    // overrides **/daemon/status* via Playwright's LIFO page.route). Without
    // this default, every spec falls through to Vite's proxy and logs 502s.
    await json(route, {
      v: 1,
      detail: searchParams.get('detail') === 'full' ? 'full' : 'summary',
      generatedAt: new Date().toISOString(),
      status: 'ok',
      issues: [],
      daemon: {
        pid: 1,
        uptimeMs: 1000,
        mode: 'http-bridge',
        workspaceCwd: scenario.workspaceCwd,
        qwenCodeVersion: '0.0.0-e2e',
      },
      security: {
        tokenConfigured: false,
        requireAuth: false,
        loopbackBind: true,
        allowOriginConfigured: false,
        allowOriginMode: 'loopback',
        sessionShellCommandEnabled: true,
      },
      limits: {
        maxSessions: null,
        maxPendingPromptsPerSession: 5,
        eventRingSize: 8000,
        eventRingMaxBytes: 8 * 1024 * 1024,
        compactedReplayMaxBytes: 4 * 1024 * 1024,
        maxJournalEvents: 10000,
        maxJournalBytes: 8 * 1024 * 1024,
        channelIdleTimeoutMs: 0,
        sessionIdleTimeoutMs: 1800000,
        sessionPromptSettledCloseGraceMs: 0,
        maxTotalSessions: null,
      },
      capabilities: {
        features: scenario.capabilities.features,
        workspaces: scenario.capabilities.workspaces ?? [],
      },
      runtime: {
        sessions: { active: 0 },
        permissions: { pending: 0, policy: 'first-responder' },
        channel: { live: true },
        channelWorker: { state: 'disabled', enabled: false, channels: [] },
        transport: { restSseActive: 0, acp: { enabled: false } },
        rateLimit: { enabled: false, rejectedSinceStart: {} },
        process: {
          rss: 0,
          heapTotal: 0,
          heapUsed: 0,
          external: 0,
          arrayBuffers: 0,
        },
      },
    });
    return;
  }
  if (method === 'GET' && path === '/capabilities') {
    await json(route, scenario.capabilities);
    return;
  }
  if (method === 'GET' && path === '/brand') {
    // Always an empty brand, so the mock serves the built-in name and logo and
    // the visual baselines stay valid. A spec that needs a white-label shell
    // should give this a scenario field rather than loosening it here.
    await json(route, {});
    return;
  }
  if (method === 'GET' && path === '/auth/subscription') {
    // The shell reads the subscription config at boot. Keep it disabled unless
    // a spec opts in with its own route, so the read succeeds without reaching
    // the real network and without turning subscription UI on everywhere.
    await json(route, { enabled: false });
    return;
  }
  if (method === 'GET' && path === '/workspace-path-suggestions') {
    await json(
      route,
      pathSuggestionsPayload(scenario, searchParams.get('prefix') ?? ''),
    );
    return;
  }
  // The shell browses another computer through this daemon's proxy route, so
  // the forwarded request is served by — and recorded against — the mock
  // installed for the target origin.
  if (method === 'GET' && path === '/remote-workspace-path-suggestions') {
    const peer = resolvePeer?.(daemonOriginParam(searchParams.get('daemon')));
    if (!peer) {
      await json(route, remoteUnreachable(), 502);
      return;
    }
    peer.requests.push({
      method: 'GET',
      path: '/workspace-path-suggestions',
      body: null,
      headers: {},
    });
    await json(
      route,
      pathSuggestionsPayload(peer.scenario, searchParams.get('prefix') ?? ''),
    );
    return;
  }
  if (method === 'POST' && path === '/workspaces') {
    await json(route, registerWorkspacePayload(scenario, body));
    return;
  }
  if (method === 'POST' && path === '/remote-workspaces') {
    const record = isRecord(body) ? body : {};
    const peer = resolvePeer?.(
      daemonOriginParam(
        typeof record['daemon'] === 'string' ? record['daemon'] : '',
      ),
    );
    if (!peer || typeof record['cwd'] !== 'string' || !record['cwd']) {
      await json(route, remoteUnreachable(), 502);
      return;
    }
    const upstreamBody = {
      cwd: record['cwd'],
      ...(record['persist'] === true ? { persist: true } : {}),
      ...(typeof record['displayName'] === 'string'
        ? { displayName: record['displayName'] }
        : {}),
    };
    peer.requests.push({
      method: 'POST',
      path: '/workspaces',
      body: upstreamBody,
      headers: { 'content-type': 'application/json' },
    });
    await json(route, registerWorkspacePayload(peer.scenario, upstreamBody));
    return;
  }
  if (method === 'GET' && path === '/workspace/providers') {
    const providers = scenario.providers;
    if (scenario.providersDelayMs) {
      await new Promise((resolve) =>
        setTimeout(resolve, scenario.providersDelayMs),
      );
    }
    await json(route, providers);
    return;
  }
  if (method === 'GET' && path === '/workspace/skills') {
    await json(route, scenario.skills);
    return;
  }
  // Sidebar workspace overview facets, keyed by the workspace the route
  // names so two workspaces can answer differently. The qualified extensions
  // route answers with the workspace projection, not the manager's status
  // document.
  const overviewMatch = path.match(
    /^\/workspaces\/([^/]+)\/(mcp|skills|extensions|memory|hooks)\/?$/,
  );
  if (method === 'GET' && overviewMatch) {
    const workspaceCwd = decodeURIComponent(overviewMatch[1] ?? '');
    const facet = overviewMatch[2];
    const overrides = scenario.workspaceOverviews[workspaceCwd] ?? {};
    if (facet === 'mcp') {
      await json(route, {
        ...workspaceMcp(scenario),
        workspaceCwd,
        ...(overrides.mcp ?? {}),
      });
    } else if (facet === 'skills') {
      await json(route, {
        ...scenario.skills,
        workspaceCwd,
        ...(overrides.skills ?? {}),
      });
    } else if (facet === 'extensions') {
      await json(route, {
        v: 1,
        workspaceId: workspaceCwd,
        workspaceCwd,
        trusted: true,
        desiredGeneration: 0,
        appliedGeneration: 0,
        extensions: [],
        ...(overrides.extensions ?? {}),
      });
    } else if (facet === 'memory') {
      await json(route, {
        v: 1,
        workspaceCwd,
        initialized: true,
        files: [],
        totalBytes: 0,
        fileCount: 0,
        ruleCount: 0,
        ...(overrides.memory ?? {}),
      });
    } else {
      await json(route, {
        v: 1,
        workspaceCwd,
        initialized: true,
        disabled: false,
        hooks: [],
        events: {},
        ...(overrides.hooks ?? {}),
      });
    }
    return;
  }
  if (method === 'GET' && path === '/workspace/hooks') {
    // The legacy primary-workspace route answers the same projection as the
    // scoped /workspaces/:cwd/hooks route above.
    const overrides = scenario.workspaceOverviews[scenario.workspaceCwd] ?? {};
    await json(route, {
      v: 1,
      workspaceCwd: scenario.workspaceCwd,
      initialized: true,
      disabled: false,
      hooks: [],
      events: {},
      ...(overrides.hooks ?? {}),
    });
    return;
  }
  if (method === 'GET' && path === '/workspace/settings') {
    await json(route, scenario.settings);
    return;
  }
  if (method === 'POST' && path === '/workspace/settings') {
    await json(route, {
      key: getRecordValue(body, 'key') ?? 'unknown',
      scope: getRecordValue(body, 'scope') ?? 'workspace',
      value: getRecordValue(body, 'value'),
      requiresRestart: false,
    });
    return;
  }
  if (method === 'DELETE' && path === '/workspace/settings') {
    const scope = deleteSettingField(body, searchParams, 'scope');
    const key = deleteSettingField(body, searchParams, 'key');
    if (scope !== 'workspace' && scope !== 'user') {
      await json(
        route,
        {
          error: 'scope must be one of: workspace, user',
          code: 'invalid_scope',
        },
        400,
      );
      return;
    }
    if (!key) {
      await json(
        route,
        { error: 'key is required and must be a string', code: 'invalid_key' },
        400,
      );
      return;
    }
    await json(route, { key, scope, unset: true, requiresRestart: false });
    return;
  }
  if (
    method === 'GET' &&
    (path === '/workspace/models' ||
      /^\/workspaces\/[^/]+\/models\/?$/.test(path))
  ) {
    await json(route, { models: [] });
    return;
  }
  if (
    method === 'PATCH' &&
    (path === '/workspace/models' ||
      /^\/workspaces\/[^/]+\/models\/?$/.test(path))
  ) {
    await json(route, { updated: true, requiresRestart: true });
    return;
  }
  if (
    method === 'DELETE' &&
    (path === '/workspace/models' ||
      /^\/workspaces\/[^/]+\/models\/?$/.test(path))
  ) {
    await json(route, { removed: true, clearedActiveModel: false });
    return;
  }
  if (method === 'GET' && path === '/workspace/tools') {
    await json(route, workspaceTools(scenario));
    return;
  }
  if (method === 'GET' && path === '/workspace/extensions') {
    await json(route, scenario.extensions);
    return;
  }
  if (method === 'GET' && path === '/workspace/extensions/operations') {
    // The manager polls in-flight operations on mount. Defaults to an idle
    // (empty) list so the capture has no error banner; a scenario can seed
    // `extensionOperations` to preview an in-progress install/update.
    await json(route, scenario.extensionOperations);
    return;
  }
  if (method === 'POST' && path === '/workspace/extensions/check-updates') {
    // The manager kicks off an update check on mount. Defaults to "no updates
    // available", overridable via the scenario's `extensionUpdateCheck`.
    await json(route, scenario.extensionUpdateCheck);
    return;
  }
  if (method === 'GET' && path === '/workspace/mcp') {
    await json(route, workspaceMcp(scenario));
    return;
  }
  if (method === 'GET' && path === '/workspace/voice') {
    await json(route, workspaceVoice(scenario));
    return;
  }
  if (method === 'GET' && /^\/file\/?$/.test(path)) {
    const filePath = searchParams.get('path') ?? '';
    const content = scenario.workspaceFiles[filePath];
    if (content === undefined) {
      await json(route, { error: `No such file: ${filePath}` }, 404);
      return;
    }
    await json(route, workspaceFile(filePath, content));
    return;
  }
  if (method === 'GET' && /^\/workspaces\/[^/]+\/voice\/?$/.test(path)) {
    await json(route, workspaceVoice(scenario));
    return;
  }
  if (method === 'GET' && /^\/workspaces\/[^/]+\/providers\/?$/.test(path)) {
    const providers = scenario.providers;
    if (scenario.providersDelayMs) {
      await new Promise((resolve) =>
        setTimeout(resolve, scenario.providersDelayMs),
      );
    }
    await json(route, providers);
    return;
  }
  if (method === 'GET' && /^\/workspaces\/[^/]+\/settings\/?$/.test(path)) {
    await json(route, scenario.settings);
    return;
  }
  if (method === 'POST' && /^\/workspaces\/[^/]+\/settings\/?$/.test(path)) {
    await json(route, {
      key: getRecordValue(body, 'key') ?? 'unknown',
      scope: getRecordValue(body, 'scope') ?? 'workspace',
      value: getRecordValue(body, 'value'),
      requiresRestart: false,
    });
    return;
  }
  if (method === 'DELETE' && /^\/workspaces\/[^/]+\/settings\/?$/.test(path)) {
    const scope = deleteSettingField(body, searchParams, 'scope');
    const key = deleteSettingField(body, searchParams, 'key');
    if (scope !== 'workspace') {
      await json(
        route,
        { error: 'scope must be one of: workspace', code: 'invalid_scope' },
        400,
      );
      return;
    }
    if (!key) {
      await json(
        route,
        { error: 'key is required and must be a string', code: 'invalid_key' },
        400,
      );
      return;
    }
    await json(route, { key, scope, unset: true, requiresRestart: false });
    return;
  }
  if (method === 'GET' && /^\/workspace\/mcp\/[^/]+\/tools\/?$/.test(path)) {
    const serverName = decodeURIComponent(path.split('/')[3] ?? 'server');
    await json(route, workspaceMcpTools(scenario, serverName));
    return;
  }
  if (
    method === 'GET' &&
    /^\/workspace\/mcp\/[^/]+\/resources\/?$/.test(path)
  ) {
    const serverName = decodeURIComponent(path.split('/')[3] ?? 'server');
    await json(route, workspaceMcpResources(scenario, serverName));
    return;
  }
  const workspaceSessionsRoute = matchWorkspaceSessionsRoute(path);
  if (method === 'GET' && workspaceSessionsRoute?.liveState) {
    const { workspaceCwd } = workspaceSessionsRoute;
    await json(route, {
      v: 1,
      catalogVersion: scenario.sessionCatalogVersion,
      sessions: scenario.sessions
        .filter((session) => session.workspaceCwd === workspaceCwd)
        .filter(
          (session) =>
            (session.clientCount ?? 0) > 0 ||
            session.hasActivePrompt === true ||
            session.isWaitingForPermission === true ||
            session.isWaitingForUserQuestion === true,
        )
        .map((session) => ({
          sessionId: session.sessionId,
          clientCount: session.clientCount ?? 0,
          hasActivePrompt: session.hasActivePrompt ?? false,
          isWaitingForPermission: session.isWaitingForPermission ?? false,
          isWaitingForUserQuestion: session.isWaitingForUserQuestion ?? false,
        })),
    });
    return;
  }
  if (
    method === 'GET' &&
    (/^\/workspace\/.+\/sessions\/search\/?$/.test(path) ||
      /^\/workspaces\/[^/]+\/sessions\/search\/?$/.test(path))
  ) {
    // Content search scans transcript bodies server-side; scenarios don't
    // model those, so answer with no hits and let the client fall back to
    // its local title/id/git filter.
    await json(route, { results: [] });
    return;
  }
  if (method === 'GET' && workspaceSessionsRoute) {
    const { workspaceCwd } = workspaceSessionsRoute;
    if (searchParams.has('group') && searchParams.get('view') !== 'organized') {
      await json(
        route,
        {
          error: '`group` requires `view=organized`',
          code: 'invalid_session_group_filter',
        },
        400,
      );
      return;
    }
    await json(route, {
      sessions: filterScenarioSessions(scenario, searchParams, workspaceCwd),
    });
    return;
  }
  if (
    method === 'GET' &&
    (/^\/workspace\/.+\/session-groups\/?$/.test(path) ||
      /^\/workspaces\/[^/]+\/session-groups\/?$/.test(path))
  ) {
    const catalog: DaemonSessionGroupCatalog = {
      groups: scenario.sessionGroups,
      colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
    };
    await json(route, catalog);
    return;
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/[^/]+\/channel-types\/?$/.test(path)
  ) {
    await json(route, scenario.channelTypes);
    return;
  }
  if (method === 'GET' && /^\/workspaces\/[^/]+\/channels\/?$/.test(path)) {
    await json(route, scenario.channels);
    return;
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/[^/]+\/channels\/events\/?$/.test(path)
  ) {
    await json(route, { events: [], truncated: false });
    return;
  }
  const pairingMatch = path.match(
    /^\/workspaces\/[^/]+\/channels\/([^/]+)\/pairing-requests(\/approve)?\/?$/,
  );
  if (pairingMatch) {
    const name = decodeURIComponent(pairingMatch[1]);
    const requests = scenario.pairingRequests[name] ?? [];
    if (method === 'GET' && !pairingMatch[2]) {
      await json(route, { requests });
      return;
    }
    if (method === 'POST' && pairingMatch[2]) {
      const code = String(getRecordValue(body, 'code') ?? '').toUpperCase();
      const approved = requests.find((request) => request.code === code);
      if (!approved) {
        await json(route, { error: 'Pairing request not found.' }, 404);
        return;
      }
      const remaining = requests.filter((request) => request.code !== code);
      scenario.pairingRequests = {
        ...scenario.pairingRequests,
        [name]: remaining,
      };
      if (approved.subject?.type === 'group') {
        scenario.pairingGroupApprovals = {
          ...scenario.pairingGroupApprovals,
          [name]: Array.from(
            new Set([
              ...(scenario.pairingGroupApprovals[name] ?? []),
              approved.subject.id,
            ]),
          ),
        };
      } else {
        scenario.pairingApprovals = {
          ...scenario.pairingApprovals,
          [name]: Array.from(
            new Set([
              ...(scenario.pairingApprovals[name] ?? []),
              approved.senderId,
            ]),
          ),
        };
      }
      await json(route, { approved, requests: remaining });
      return;
    }
  }
  const pairingApprovalsMatch = path.match(
    /^\/workspaces\/[^/]+\/channels\/([^/]+)\/pairing-approvals\/?$/,
  );
  if (pairingApprovalsMatch) {
    const name = decodeURIComponent(pairingApprovalsMatch[1]);
    const senderIds = scenario.pairingApprovals[name] ?? [];
    const groupIds = scenario.pairingGroupApprovals[name] ?? [];
    if (method === 'GET') {
      await json(route, { senderIds, groupIds });
      return;
    }
    if (method === 'DELETE') {
      const senderId = String(getRecordValue(body, 'senderId') ?? '');
      const groupId = String(getRecordValue(body, 'groupId') ?? '');
      const known = senderId
        ? senderIds.includes(senderId)
        : groupIds.includes(groupId);
      if (!known) {
        await json(
          route,
          {
            error: 'Pairing approval was not found.',
            code: 'channel_pairing_approval_not_found',
          },
          404,
        );
        return;
      }
      const remainingSenders = senderId
        ? senderIds.filter((item) => item !== senderId)
        : senderIds;
      const remainingGroups =
        groupId && !senderId
          ? groupIds.filter((item) => item !== groupId)
          : groupIds;
      scenario.pairingApprovals = {
        ...scenario.pairingApprovals,
        [name]: remainingSenders,
      };
      scenario.pairingGroupApprovals = {
        ...scenario.pairingGroupApprovals,
        [name]: remainingGroups,
      };
      await json(route, {
        revoked: senderId || groupId,
        senderIds: remainingSenders,
        groupIds: remainingGroups,
      });
      return;
    }
  }
  const channelMutationMatch = path.match(
    /^\/workspaces\/[^/]+\/channels\/([^/]+)\/?$/,
  );
  if (channelMutationMatch && (method === 'PUT' || method === 'DELETE')) {
    const name = decodeURIComponent(channelMutationMatch[1]);
    if (
      !isRecord(body) ||
      body['expectedRevision'] !== scenario.channels.revision
    ) {
      await json(route, { error: 'Channel settings changed.' }, 409);
      return;
    }
    const revision = nextRevision(scenario.channels.revision);
    if (method === 'DELETE') {
      const instances = { ...scenario.channels.instances };
      delete instances[name];
      scenario.channels = { revision, instances };
      await json(route, {
        snapshot: scenario.channels,
        instance: {
          name,
          config: {},
          secrets: {},
          startsWithServe: false,
          runtime: { state: 'stopped' },
        },
      });
      return;
    }
    if (!isRecord(body['config'])) {
      await badRequest(route, 'Invalid Channel configuration.');
      return;
    }
    const previous = scenario.channels.instances[name];
    const secrets = { ...(previous?.secrets ?? {}) };
    if (isRecord(body['secrets'])) {
      for (const [key, update] of Object.entries(body['secrets'])) {
        if (!isRecord(update)) continue;
        if (update['operation'] === 'clear') {
          delete secrets[key];
        } else if (update['operation'] === 'replace') {
          secrets[key] = { present: true, source: 'literal' };
        }
      }
    }
    const instance = {
      name,
      config: body['config'],
      secrets,
      startsWithServe: previous?.startsWithServe ?? false,
      runtime: previous?.runtime ?? ({ state: 'stopped' } as const),
    };
    scenario.channels = {
      revision,
      instances: { ...scenario.channels.instances, [name]: instance },
    };
    await json(route, { snapshot: scenario.channels, instance });
    return;
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/.+\/git\/conflict-preflight\/?$/.test(path)
  ) {
    await json(route, {
      v: 1,
      status: 'unavailable',
      reason: 'not_a_git_repo',
      isShallow: false,
      conflictedFiles: [],
      truncated: false,
    });
    return;
  }
  if (method === 'GET' && /^\/workspaces\/.+\/git\/?$/.test(path)) {
    await json(
      route,
      scenario.gitStatus ?? {
        v: 2,
        workspaceCwd: scenario.workspaceCwd,
        branch: null,
      },
    );
    return;
  }
  if (method === 'POST' && /^\/workspaces\/[^/]+\/open\/?$/.test(path)) {
    await json(route, { kind: 'workspace-local-open', opened: true });
    return;
  }
  if (method === 'GET' && /^\/workspaces\/.+\/github\/prs\/?$/.test(path)) {
    await json(
      route,
      scenario.gitHubPrs ?? {
        v: 1,
        workspaceCwd: scenario.workspaceCwd,
        available: true,
        pullRequests: [],
      },
    );
    return;
  }
  if (
    method === 'GET' &&
    /^\/workspaces\/.+\/github\/prs\/resolve\/?$/.test(path)
  ) {
    const ref = searchParams.get('ref') ?? '';
    const match = (scenario.gitHubPrs?.pullRequests ?? []).find(
      (pr) => String(pr.number) === ref || pr.url === ref,
    );
    if (match) {
      const state =
        match.state === 'merged' || match.state === 'closed'
          ? match.state
          : 'open';
      await json(route, {
        v: 1,
        workspaceCwd: scenario.workspaceCwd,
        status: 'pr',
        number: match.number,
        url: match.url,
        state,
      });
    } else {
      await json(route, {
        v: 1,
        workspaceCwd: scenario.workspaceCwd,
        status: 'error',
        reason: 'failed',
      });
    }
    return;
  }
  if (
    method === 'GET' &&
    /^\/(workspaces\/.+\/|workspace\/)?git\/branches\/?$/.test(path)
  ) {
    await json(
      route,
      scenario.gitBranches ?? {
        v: 1,
        workspaceCwd: scenario.workspaceCwd,
        available: true,
        local: [
          {
            name: 'main',
            isHead: false,
            ahead: 0,
            behind: 0,
            commitDate: 0,
            commitSubject: '',
          },
          {
            name: 'feat/demo',
            isHead: true,
            ahead: 3,
            behind: 0,
            commitDate: 0,
            commitSubject: '',
          },
        ],
        remote: [
          {
            name: 'origin/main',
            isHead: false,
            ahead: 0,
            behind: 0,
            commitDate: 0,
            commitSubject: '',
          },
          {
            name: 'origin/develop',
            isHead: false,
            ahead: 0,
            behind: 0,
            commitDate: 0,
            commitSubject: '',
          },
          {
            name: 'upstream/main',
            isHead: false,
            ahead: 0,
            behind: 0,
            commitDate: 0,
            commitSubject: '',
          },
        ],
        tags: [{ name: 'v1.0.0', date: 0, subject: 'Release 1.0' }],
        recent: ['main', 'develop'],
        head: 'feat/demo',
        detached: false,
      },
    );
    return;
  }
  if (
    method === 'GET' &&
    /^\/(workspaces\/.+\/|workspace\/)?git\/diff\/?$/.test(path)
  ) {
    await json(
      route,
      scenario.gitDiff ?? {
        v: 1,
        workspaceCwd: scenario.workspaceCwd,
        available: true,
        files: [
          {
            path: 'src/foo.ts',
            added: 10,
            removed: 3,
            isBinary: false,
            isUntracked: false,
            isDeleted: false,
          },
          {
            path: 'src/bar.ts',
            added: 5,
            removed: 0,
            isBinary: false,
            isUntracked: true,
            isDeleted: false,
          },
        ],
      },
    );
    return;
  }
  if (
    method === 'GET' &&
    /^\/(workspaces\/.+\/|workspace\/)?git\/log\/?$/.test(path)
  ) {
    await json(
      route,
      scenario.gitLog ?? {
        v: 1,
        workspaceCwd: scenario.workspaceCwd,
        available: true,
        entries: [
          {
            sha: 'abc1234',
            shortSha: 'abc1234',
            subject: 'feat: add branch picker',
            authorName: 'dev',
            authorEmail: 'dev@example.com',
            authorDate: 0,
            refs: 'HEAD -> feat/demo',
            parents: [],
          },
          {
            sha: 'def5678',
            shortSha: 'def5678',
            subject: 'fix: resolve session per workspace',
            authorName: 'dev',
            authorEmail: 'dev@example.com',
            authorDate: 0,
            parents: [],
          },
        ],
        hasMore: false,
      },
    );
    return;
  }
  if (method === 'GET' && /^\/workspaces\/.+\/git\/remotes\/?$/.test(path)) {
    await json(route, {
      v: 1,
      workspaceCwd: scenario.workspaceCwd,
      available: true,
      remotes: materializeRemotes(scenario),
    });
    return;
  }
  if (
    method === 'POST' &&
    /^\/workspaces\/.+\/git\/remote(?:\/remove)?\/?$/.test(path)
  ) {
    const remotes = materializeRemotes(scenario);
    const name =
      body && typeof body === 'object' && 'name' in body
        ? String(body.name)
        : '';
    if (path.includes('/remote/remove')) {
      const index = remotes.findIndex((r) => r.name === name);
      if (index === -1) {
        await json(
          route,
          {
            error: 'no_such_remote',
            message: `error: No such remote: '${name}'`,
          },
          404,
        );
        return;
      }
      remotes.splice(index, 1);
    } else {
      const url =
        body && typeof body === 'object' && 'url' in body
          ? String(body.url)
          : '';
      if (remotes.some((r) => r.name === name)) {
        await json(
          route,
          {
            error: 'remote_already_exists',
            message: `error: remote ${name} already exists.`,
          },
          409,
        );
        return;
      }
      remotes.push(plainRemote(name, url));
    }
    await json(route, {
      v: 1,
      workspaceCwd: scenario.workspaceCwd,
      remotes,
    });
    return;
  }
  if (
    method === 'POST' &&
    /^\/(workspaces\/.+\/|workspace\/)?git\/(checkout|branch|push|pull|commit)\/?$/.test(
      path,
    )
  ) {
    const action = path.replace(/\/$/, '').split('/').pop();
    if (action === 'commit') {
      await json(route, { sha: 'abc1234', subject: 'test commit' });
    } else if (action === 'checkout') {
      const checkoutBody = (body ?? {}) as Record<string, unknown>;
      if (
        scenario.gitCheckoutDirty &&
        checkoutBody['stash'] !== true &&
        checkoutBody['force'] !== true
      ) {
        await json(
          route,
          {
            error: 'dirty_working_tree',
            message:
              'error: Your local changes to the following files would be overwritten by checkout:\n\ta.txt\nPlease commit your changes or stash them before you switch branches.\nAborting',
          },
          409,
        );
        return;
      }
      await json(route, {
        branch: 'feat/demo',
        detached: false,
        ...(checkoutBody['stash'] === true
          ? { stashSha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0' }
          : {}),
      });
    } else if (action === 'branch') {
      await json(route, { branch: 'feat/demo', detached: false });
    } else {
      await json(route, { success: true, output: '' });
    }
    return;
  }
  if (
    method === 'GET' &&
    /^\/(workspaces\/.+\/|workspace\/)?github\/default-branch\/?$/.test(path)
  ) {
    await json(route, { branch: 'origin/main' });
    return;
  }
  if (
    method === 'POST' &&
    /^\/(workspaces\/.+\/|workspace\/)?github\/prs\/create\/?$/.test(path)
  ) {
    await json(
      route,
      { url: 'https://github.com/example/repo/pull/42', number: 42 },
      201,
    );
    return;
  }
  if (method === 'POST' && /^\/session\/[^/]+\/generate\/?$/.test(path)) {
    const requestId = 'generation-e2e';
    const text = scenario.generationAnswer ?? '{"suggestion":"none"}';
    const events = [
      `event: delta\ndata: ${JSON.stringify({ v: 1, type: 'delta', requestId, seq: 0, text })}\n\n`,
      `event: done\ndata: ${JSON.stringify({ v: 1, type: 'done', requestId, model: 'qwen-test', modelSource: 'fast' })}\n\n`,
    ];
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: events.join(''),
    });
    return;
  }
  if (method === 'POST' && /^\/session\/[^/]+\/btw\/stream\/?$/.test(path)) {
    const requestId = (body as Record<string, unknown>)['requestId'];
    const answer = scenario.btwAnswer ?? 'A side answer.';
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: ['answer', 'done']
        .map(
          (type) =>
            `event: ${type}\ndata: ${JSON.stringify({ v: 1, type, requestId, answer })}\n\n`,
        )
        .join(''),
    });
    return;
  }
  if (
    method === 'DELETE' &&
    /^\/session\/[^/]+\/btw\/stream\/[^/]+$/.test(path)
  ) {
    await route.fulfill({ status: 204 });
    return;
  }
  if (method === 'POST' && /^\/session\/[^/]+\/btw\/?$/.test(path)) {
    await json(route, {
      sessionId: path.split('/')[2],
      answer:
        scenario.btwAnswer ??
        'feat(web-shell): add git branch picker and commit dialog\n\n## What this PR does\nAdds branch picker, commit dialog, and create PR flow to the web shell.\n\n## Why it is needed\nCompletes the git workflow in the browser.',
    });
    return;
  }
  if (path === '/standalone/sessions') {
    if (method === 'GET') {
      const archiveState = searchParams.get('archiveState') ?? 'active';
      await json(route, {
        sessions: scenario.standaloneSessions.filter((session) =>
          archiveState === 'archived'
            ? session.isArchived === true
            : session.isArchived !== true,
        ),
      });
      return;
    }
    if (scenario.standaloneCreateError) {
      await json(
        route,
        {
          code: scenario.standaloneCreateError.code,
          message: scenario.standaloneCreateError.message,
        },
        scenario.standaloneCreateError.status,
      );
      return;
    }
    const sessionId = readStringField(body, 'sessionId');
    if (!sessionId) {
      await badRequest(route, 'Standalone sessionId is required.');
      return;
    }
    let summary = scenario.standaloneSessions.find(
      (session) => session.sessionId === sessionId,
    );
    if (!summary) {
      summary = standaloneSummary(scenario, sessionId);
      scenario.standaloneSessions.unshift(summary);
    }
    await json(route, standaloneSessionEnvelope(scenario, summary, false), 201);
    return;
  }

  const standaloneBatchMatch = path.match(
    /^\/standalone\/sessions\/(archive|unarchive|delete)\/?$/,
  );
  if (method === 'POST' && standaloneBatchMatch) {
    const action = standaloneBatchMatch[1];
    const sessionIds = readStringArrayField(body, 'sessionIds');
    const found = sessionIds.filter((sessionId) =>
      scenario.standaloneSessions.some(
        (session) => session.sessionId === sessionId,
      ),
    );
    const notFound = sessionIds.filter(
      (sessionId) => !found.includes(sessionId),
    );
    if (action === 'delete') {
      scenario.standaloneSessions = scenario.standaloneSessions.filter(
        (session) => !found.includes(session.sessionId),
      );
      await json(route, {
        removed: found,
        notFound,
        errors: [],
        fileCleanupPending: [],
      });
      return;
    }
    const targetArchived = action === 'archive';
    const changed: string[] = [];
    const unchanged: string[] = [];
    scenario.standaloneSessions = scenario.standaloneSessions.map((session) => {
      if (!found.includes(session.sessionId)) return session;
      if (Boolean(session.isArchived) === targetArchived) {
        unchanged.push(session.sessionId);
        return session;
      }
      changed.push(session.sessionId);
      return { ...session, isArchived: targetArchived, updatedAt: now };
    });
    await json(
      route,
      action === 'archive'
        ? {
            archived: changed,
            alreadyArchived: unchanged,
            notFound,
            errors: [],
          }
        : {
            unarchived: changed,
            alreadyActive: unchanged,
            notFound,
            errors: [],
          },
    );
    return;
  }

  const standaloneMatch = path.match(
    /^\/standalone\/sessions\/([^/]+)(?:\/(load|resume|repair-directory|metadata|export))?\/?$/,
  );
  if (standaloneMatch) {
    const sessionId = decodeURIComponent(standaloneMatch[1]);
    const action = standaloneMatch[2];
    const index = scenario.standaloneSessions.findIndex(
      (session) => session.sessionId === sessionId,
    );
    const summary = scenario.standaloneSessions[index];
    if (!summary) {
      await json(
        route,
        {
          code: 'standalone_session_not_found',
          message: `Standalone session ${sessionId} was not found.`,
        },
        404,
      );
      return;
    }
    if (method === 'GET' && !action) {
      await json(route, summary);
      return;
    }
    if (method === 'POST' && (action === 'load' || action === 'resume')) {
      await json(route, restoredStandaloneSessionEnvelope(scenario, summary));
      return;
    }
    if (method === 'POST' && action === 'repair-directory') {
      await json(route, {
        sessionId,
        projectlessOutputDirectory: standaloneOutputDirectory(sessionId),
        workingDirectory: { state: 'ready' },
      });
      return;
    }
    if (method === 'PATCH' && action === 'metadata') {
      const displayName = readStringField(body, 'displayName') ?? '';
      scenario.standaloneSessions[index] = {
        ...summary,
        displayName,
        updatedAt: now,
      };
      await json(route, { sessionId, displayName });
      return;
    }
    if (method === 'GET' && action === 'export') {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        headers: {
          'access-control-allow-origin': '*',
          'content-disposition': `attachment; filename="${sessionId}.html"`,
        },
        body: `<p>${summary.displayName ?? sessionId}</p>`,
      });
      return;
    }
  }
  const sessionMetadataMatch =
    path.match(/^\/session\/([^/]+)\/metadata\/?$/) ??
    path.match(/^\/workspaces\/([^/]+)\/session\/([^/]+)\/metadata\/?$/);
  if (method === 'PATCH' && sessionMetadataMatch) {
    // The workspace-scoped route resolves the session INSIDE the named
    // workspace; mirror that ownership rule so a wrong-workspace write
    // fails here like it does in production. A workspace segment that
    // cannot be decoded fails closed (workspace_mismatch), not as an
    // unscoped route.
    const isWorkspaceRoute = sessionMetadataMatch[2] !== undefined;
    const workspaceSegment = isWorkspaceRoute
      ? decodeRouteSegment(sessionMetadataMatch[1])
      : undefined;
    const sessionId = decodeRouteSegment(
      sessionMetadataMatch[2] ?? sessionMetadataMatch[1],
    );
    const index =
      sessionId === undefined
        ? -1
        : scenario.sessions.findIndex(
            (session) => session.sessionId === sessionId,
          );
    if (index < 0) {
      await json(
        route,
        {
          code: 'session_not_found',
          message: `Session ${sessionId ?? ''} was not found.`,
        },
        404,
      );
      return;
    }
    if (
      isWorkspaceRoute &&
      (workspaceSegment === undefined ||
        scenario.sessions[index].workspaceCwd !== workspaceSegment)
    ) {
      await json(
        route,
        {
          code: 'workspace_mismatch',
          message: `Session ${sessionId} does not belong to the named workspace.`,
        },
        400,
      );
      return;
    }
    const summary = scenario.sessions[index];
    const initialDisplayName = readStringField(body, 'initialDisplayName');
    const displayName =
      readStringField(body, 'displayName') ??
      (summary.displayName?.trim() ? undefined : initialDisplayName);
    const prInput = getRecordValue(body, 'pr');
    let prs = summary.prs ?? [];
    if (prInput !== undefined) {
      // Mirror the real route's parseSessionPrBody: an invalid pr is a 400
      // invalid_metadata, not a payload the mock silently accepts.
      const pr = isRecord(prInput) ? prInput : null;
      const number = pr?.['number'];
      const url = pr?.['url'];
      const state = pr?.['state'];
      const role = pr?.['role'];
      if (
        pr === null ||
        typeof number !== 'number' ||
        !Number.isInteger(number) ||
        number <= 0 ||
        typeof url !== 'string' ||
        url.length > 2048 ||
        !/^https?:\/\//i.test(url) ||
        Array.from(url).some((character) => {
          const code = character.charCodeAt(0);
          return code <= 31 || code === 127;
        }) ||
        (state !== undefined &&
          state !== 'open' &&
          state !== 'merged' &&
          state !== 'closed') ||
        (role !== undefined &&
          role !== null &&
          role !== 'review' &&
          role !== 'verify' &&
          role !== 'fix')
      ) {
        await json(
          route,
          {
            // The real route answers { error, code, field } and the SDK reads
            // `error` first; keep the same shape AND the route's verbatim text
            // so a test asserting the production body is written against the
            // route, not a fixture paraphrase.
            error:
              '`pr` must be an object with a positive integer `number` and an http(s) `url` of at most 2048 characters, without control characters, an optional `state` that is one of `open`, `merged`, or `closed`, and an optional `role` that is one of `review`, `verify`, `fix`, or null to clear',
            code: 'invalid_metadata',
            field: 'pr',
          },
          400,
        );
        return;
      }
      // Mirror upsertSessionPr's merge: an omitted state/role preserves the
      // known entry's value (matched by number AND url), and role:null clears.
      // The route matches on the canonical URL; the fixture uses exact equality
      // because the bind URLs here are already canonical. A different URL is a
      // different PR and carries nothing across (no known entry matches).
      const known = prs.find((p) => p.number === number && p.url === url) as
        | SessionPrWithRole
        | undefined;
      const mergedState =
        state === 'open' || state === 'merged' || state === 'closed'
          ? state
          : known?.state;
      const mergedRole: SessionPrRole | undefined =
        role === undefined
          ? known?.role
          : role === 'review' || role === 'verify' || role === 'fix'
            ? role
            : undefined;
      const entry: SessionPrWithRole = {
        number,
        url,
        ...(mergedState ? { state: mergedState } : {}),
        ...(mergedRole ? { role: mergedRole } : {}),
      };
      prs = [...prs.filter((p) => p.number !== number), entry];
    }
    scenario.sessions[index] = {
      ...summary,
      ...(displayName !== undefined ? { displayName } : {}),
      prs,
      updatedAt: now,
    };
    await json(route, {
      sessionId,
      ...(displayName !== undefined
        ? { displayName }
        : initialDisplayName !== undefined
          ? { displayName: summary.displayName }
          : {}),
      prs,
    });
    return;
  }
  if (method === 'POST' && path === '/session') {
    const persistReasoningPreference = getRecordValue(
      body,
      'persistReasoningPreference',
    );
    if (
      persistReasoningPreference !== undefined &&
      typeof persistReasoningPreference !== 'boolean'
    ) {
      await badRequest(
        route,
        '`persistReasoningPreference` must be a boolean when provided',
      );
      return;
    }
    const startupConfig = getRecordValue(body, 'startupConfig');
    let startupRequest:
      | {
          modelServiceId: string;
          reasoningEffort?: 'none' | 'default' | MockTierEffort;
        }
      | undefined;
    if (startupConfig !== undefined) {
      if (!isRecord(startupConfig)) {
        await badRequest(route, 'Invalid startupConfig.');
        return;
      }
      const modelServiceId = readStringField(startupConfig, 'modelServiceId');
      const rawReasoningEffort = readStringField(
        startupConfig,
        'reasoningEffort',
      );
      let reasoningEffort: 'none' | 'default' | MockTierEffort | undefined;
      if (rawReasoningEffort !== undefined) {
        if (!isMockReasoningSelection(rawReasoningEffort)) {
          await badRequest(route, 'Invalid startupConfig.');
          return;
        }
        reasoningEffort = rawReasoningEffort;
      }
      if (!modelServiceId) {
        await badRequest(route, 'Invalid startupConfig.');
        return;
      }
      if (
        reasoningEffort !== undefined &&
        !isStartupReasoningSupported(
          findStartupReasoningOption(scenario, modelServiceId),
          reasoningEffort,
        )
      ) {
        await badRequest(route, 'Invalid startupConfig.');
        return;
      }
      startupRequest = {
        modelServiceId,
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      };
    }
    const cwd = readStringField(body, 'cwd');
    // The primary keeps ONE snapshot (scenario.goalSnapshot) on both listing
    // surfaces, so a primary-targeted allocation returns the primary session
    // rather than a second copy that could disagree with it.
    const primaryCwd =
      (scenario.capabilities.workspaces ?? []).find((w) => w.primary)?.cwd ??
      scenario.workspaceCwd;
    const isPrimaryTarget =
      cwd === undefined || cwd === scenario.workspaceCwd || cwd === primaryCwd;
    if (!isPrimaryTarget) {
      // Mirror the real daemon: validate workspace registration and trust
      // before applying startupConfig or persisting reasoning.
      const ws = (scenario.capabilities.workspaces ?? []).find(
        (w) => w.cwd === cwd,
      );
      if (!ws) {
        await json(
          route,
          {
            error:
              'Workspace mismatch: daemon is bound to the registered workspaces; none matched the requested workspace.',
            code: 'workspace_mismatch',
          },
          400,
        );
        return;
      }
      if (!ws.trusted) {
        await json(
          route,
          { error: 'Workspace is not trusted.', code: 'untrusted_workspace' },
          403,
        );
        return;
      }
    }
    let startupResponse:
      | Pick<DaemonSession, 'modelApplied' | 'startupConfigApplied'>
      | undefined;
    if (startupRequest) {
      const { modelServiceId, reasoningEffort } = startupRequest;
      applyScenarioCurrentModel(scenario, modelServiceId);
      let effectiveReasoningValue:
        | ReturnType<typeof effectiveReasoning>
        | undefined;
      if (reasoningEffort !== undefined) {
        if (Array.isArray(scenario.state.configOptions)) {
          scenario.state.configOptions = updateReasoningConfigOptions(
            scenario.state.configOptions,
            reasoningEffort,
          );
        }
        const stateReasoningOption = Array.isArray(scenario.state.configOptions)
          ? scenario.state.configOptions.find(
              (option) =>
                isRecord(option) && option['id'] === 'reasoning_effort',
            )
          : undefined;
        let reasoningOption =
          stateReasoningOption ??
          findStartupReasoningOption(scenario, modelServiceId);
        if (
          reasoningOption !== undefined &&
          reasoningOption !== stateReasoningOption
        ) {
          reasoningOption = updateReasoningConfigOptions(
            [reasoningOption],
            reasoningEffort,
          )[0];
        }
        effectiveReasoningValue = effectiveReasoning(
          reasoningOption,
          reasoningEffort,
        );
        if (persistReasoningPreference === true) {
          persistMockStartupReasoning(
            scenario,
            modelServiceId,
            reasoningEffort,
          );
        }
      }
      startupResponse = {
        modelApplied: true,
        startupConfigApplied: {
          modelServiceId,
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          ...(effectiveReasoningValue !== undefined
            ? { effectiveReasoning: effectiveReasoningValue }
            : {}),
        },
      };
    }
    if (isPrimaryTarget) {
      await json(route, {
        ...sessionEnvelope(scenario, { attached: false }),
        ...startupResponse,
      });
      return;
    }
    const sessionId = `sess-alloc-${scenario.allocatedSessions.length + 1}`;
    scenario.allocatedSessions.push({
      sessionId,
      workspaceCwd: cwd,
      displayName: null,
      snapshot: { v: 2, goal: null, activity: 'idle' },
    });
    await json(route, {
      sessionId,
      workspaceCwd: cwd,
      attached: false,
      clientId: scenario.clientId,
      createdAt: now,
      hasActivePrompt: false,
      ...startupResponse,
    });
    return;
  }
  const workspaceGoalsMatch = path.match(/^\/workspaces\/([^/]+)\/goals\/?$/);
  if (method === 'GET' && workspaceGoalsMatch) {
    const selector = decodeURIComponent(workspaceGoalsMatch[1]!);
    // Gate on registration and trust like the real route, not on map
    // membership: an advertised workspace with no goals lists empty, and an
    // untrusted one is rejected even if the fixture gave it goals.
    const ws = (scenario.capabilities.workspaces ?? []).find(
      (w) => w.id === selector || w.cwd === selector,
    );
    if (!ws) {
      await json(
        route,
        {
          error:
            'Workspace mismatch: the requested workspace is not registered with this daemon.',
          code: 'workspace_mismatch',
        },
        400,
      );
      return;
    }
    if (!ws.trusted) {
      await json(
        route,
        { error: 'Workspace is not trusted.', code: 'untrusted_workspace' },
        403,
      );
      return;
    }
    // The primary workspace derives from scenario.goalSnapshot on BOTH
    // surfaces (the real daemon reads one runtime); a map entry keyed by the
    // primary id is ignored so the two listings can never disagree.
    const entry = ws.primary ? undefined : scenario.goalsByWorkspace?.[ws.id];
    const fixtureSnapshot = ws.primary
      ? scenario.goalSnapshot
      : entry?.snapshot;
    const fixtureSessionId = ws.primary ? scenario.sessionId : entry?.sessionId;
    const fixtureDisplayName = ws.primary
      ? scenario.displayName
      : (entry?.displayName ?? null);
    const project = (
      sessionId: string | undefined,
      displayName: string | null,
      snapshot: GoalSnapshotV2 | undefined,
    ) => {
      const goal = snapshot?.goal;
      return snapshot && goal && goal.status !== 'complete'
        ? [
            {
              sessionId,
              displayName,
              condition: goal.objective,
              iterations: goal.turnCount,
              setAt: goal.createdAt,
              hasActivePrompt: snapshot.activity !== 'idle',
              snapshot,
            },
          ]
        : [];
    };
    // Sessions allocated into this workspace by POST /session carry their
    // own goals, exactly like the real route enumerating live sessions.
    const goals = [
      ...project(fixtureSessionId, fixtureDisplayName, fixtureSnapshot),
      ...scenario.allocatedSessions
        .filter((session) => session.workspaceCwd === ws.cwd)
        .flatMap((session) =>
          project(session.sessionId, session.displayName, session.snapshot),
        ),
    ].sort((a, b) => b.setAt - a.setAt);
    await json(route, { v: 1, goals, droppedCount: 0 });
    return;
  }
  if (method === 'GET' && path === '/goals') {
    const goal = scenario.goalSnapshot.goal;
    await json(route, {
      v: 1,
      goals:
        goal && goal.status !== 'complete'
          ? [
              {
                sessionId: scenario.sessionId,
                displayName: scenario.displayName,
                condition: goal.objective,
                iterations: goal.turnCount,
                setAt: goal.createdAt,
                hasActivePrompt: scenario.goalSnapshot.activity !== 'idle',
                snapshot: scenario.goalSnapshot,
              },
            ]
          : [],
      droppedCount: 0,
    });
    return;
  }

  const goalMatch = path.match(/^\/session\/([^/]+)\/goal\/?$/);
  if (goalMatch) {
    // Resolve the target snapshot by session id so controlling a secondary
    // goal does not mutate the primary's card (the real routes address the
    // owning runtime). The primary session always derives from
    // scenario.goalSnapshot — the map must not hold a second primary copy.
    const sessionId = decodeURIComponent(goalMatch[1]!);
    const wsEntry =
      sessionId === scenario.sessionId
        ? undefined
        : Object.values(scenario.goalsByWorkspace ?? {}).find(
            (entry) => entry.sessionId === sessionId,
          );
    const alloc = scenario.allocatedSessions.find(
      (session) => session.sessionId === sessionId,
    );
    const snapshot = wsEntry
      ? wsEntry.snapshot
      : alloc
        ? alloc.snapshot
        : scenario.goalSnapshot;
    if (method === 'GET') {
      await json(route, { snapshot });
      return;
    }
    const reduced = reduceMockGoal(snapshot, body as GoalControlRequest);
    if (wsEntry) {
      wsEntry.snapshot = reduced;
    } else if (alloc) {
      alloc.snapshot = reduced;
    } else {
      scenario.goalSnapshot = reduced;
    }
    await json(route, { snapshot: reduced });
    return;
  }
  const statusMatch = path.match(/^\/session\/([^/]+)\/status\/?$/);
  if (method === 'GET' && statusMatch) {
    // The real route answers with a flat `DaemonSessionSummary`; a `{v, state}`
    // envelope leaves every field the client reads (workspaceCwd, displayName,
    // worktree, branch) undefined, so session metadata restoration silently
    // does nothing in every scenario.
    const statusSessionId = decodeURIComponent(statusMatch[1]!);
    const statusAlloc = scenario.allocatedSessions.find(
      (session) => session.sessionId === statusSessionId,
    );
    // The daemon hydrates persisted bindings into this response as well. The
    // identity fields must come from the same addressed entry: answering a
    // secondary session's bindings under the primary's sessionId defeats the
    // client's cross-session guard and folds foreign bindings into the current
    // summary.
    const statusEntry = scenario.sessions?.find(
      (session) => session.sessionId === statusSessionId,
    );
    await json(route, {
      // Branch on the addressed entry rather than a ?? chain: an allocated
      // session's displayName is legitimately null, and falling through would
      // answer the primary's name under the new session's id.
      sessionId: statusAlloc
        ? statusAlloc.sessionId
        : statusEntry
          ? statusEntry.sessionId
          : scenario.sessionId,
      workspaceCwd: statusAlloc
        ? statusAlloc.workspaceCwd
        : statusEntry
          ? statusEntry.workspaceCwd
          : scenario.workspaceCwd,
      displayName: statusAlloc
        ? statusAlloc.displayName
        : statusEntry
          ? statusEntry.displayName
          : scenario.displayName,
      ...(statusEntry?.prs ? { prs: statusEntry.prs } : {}),
      ...(statusEntry?.parentSessionId
        ? { parentSessionId: statusEntry.parentSessionId }
        : {}),
    });
    return;
  }
  const statsMatch = path.match(/^\/session\/([^/]+)\/stats\/?$/);
  if (method === 'GET' && statsMatch) {
    // The composer reads session usage in the background. A mock session makes
    // no model API calls, so it reports zero usage and the reading renders
    // nothing; specs that exercise the reading override this route with their
    // own totals.
    await json(route, {
      v: 1,
      sessionId: decodeURIComponent(statsMatch[1] ?? ''),
      workspaceCwd: scenario.workspaceCwd,
      sessionStartTimeMs: Date.now() - 60_000,
      durationMs: 60_000,
      promptCount: 0,
      models: {},
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        byName: {},
      },
      files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
    });
    return;
  }

  const midTurnMatch = path.match(
    /^\/session\/([^/]+)\/mid-turn-messages(?:\/([^/]+))?\/?$/,
  );
  if (midTurnMatch) {
    const messageId = midTurnMatch[2]
      ? decodeURIComponent(midTurnMatch[2])
      : undefined;
    if (method === 'DELETE' && messageId) {
      const before = scenario.midTurnMessages.length;
      scenario.midTurnMessages = scenario.midTurnMessages.filter(
        (message) => message.messageId !== messageId,
      );
      await json(route, {
        removed: scenario.midTurnMessages.length !== before,
      });
      return;
    }
    await json(route, {
      messages: scenario.midTurnMessages,
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    return;
  }
  if (
    method === 'POST' &&
    /^\/session\/[^/]+\/mid-turn-message\/?$/.test(path)
  ) {
    const text = readStringField(body, 'message');
    const messageId =
      readStringField(body, 'messageId') ??
      `mid-turn-${scenario.midTurnMessages.length + 1}`;
    if (!text) {
      await badRequest(route, 'Invalid mid-turn message.');
      return;
    }
    scenario.midTurnMessages.push({ messageId, text });
    await json(route, { accepted: true, messageId });
    return;
  }

  const sessionMatch = path.match(
    /^\/session\/([^/]+)\/([^/]+)(?:\/([^/]+))?\/?$/,
  );
  if (sessionMatch) {
    const sessionId = decodeURIComponent(sessionMatch[1]);
    const action = sessionMatch[2];
    const extra = sessionMatch[3] ? decodeURIComponent(sessionMatch[3]) : '';
    if (action === 'load' || action === 'resume') {
      await json(route, restoredSessionEnvelope(scenario, sessionId));
      return;
    }
    if (action === 'branch') {
      if (!scenario.branch) {
        await json(route, { error: 'Branch scenario is not configured.' }, 404);
        return;
      }
      const branch = scenario.branch;
      const response: DaemonPersistedBranchedSession = {
        sessionId: branch.sessionId,
        displayName: branch.displayName,
        forkedFrom: {
          sessionId,
          displayName: scenario.displayName,
        },
      };
      await json(route, response, 201);
      return;
    }
    if (action === 'artifacts') {
      await json(route, sessionArtifactsEnvelope(scenario, sessionId));
      return;
    }
    if (action === 'transcript') {
      const cursor = searchParams.get('cursor');
      // The daemon refuses a cursor sent with a direction or an anchor: the
      // cursor already carries both. Answer the same way, so a client that
      // sends the pair fails here rather than only against a real daemon.
      if (
        cursor &&
        (searchParams.has('direction') ||
          searchParams.has('beforeRecordId') ||
          searchParams.has('atRecordId'))
      ) {
        await json(
          route,
          {
            error: 'Invalid transcript cursor and anchor combination',
            code: 'invalid_transcript_cursor',
          },
          400,
        );
        return;
      }
      const configured = scenario.transcriptPage;
      let page: MockTranscriptPage | undefined = configured;
      if (cursor) {
        const entry = configured?.older?.[cursor];
        if (entry && 'status' in entry) {
          let failed = failedTranscriptReads.get(scenario);
          if (!failed) {
            failed = new Set();
            failedTranscriptReads.set(scenario, failed);
          }
          if (!entry.then || !failed.has(cursor)) {
            failed.add(cursor);
            await json(
              route,
              { error: 'Transcript page is unavailable' },
              entry.status,
            );
            return;
          }
          page = entry.then;
        } else {
          page = entry;
        }
      }
      await json(route, {
        v: 1,
        sessionId,
        events: page?.events ?? [],
        hasMore: page?.hasMore ?? false,
        ...(page?.nextCursor !== undefined
          ? { nextCursor: page.nextCursor }
          : {}),
      });
      return;
    }
    if (action === 'prompt') {
      if (!isPromptRequest(body)) {
        await badRequest(route, 'Invalid prompt request.');
        return;
      }
      const promptId = promptIdFor(body);
      if (scenario.queueSubmittedPrompts) {
        const text = body.prompt
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('');
        scenario.pendingPrompts.push({ promptId, text, state: 'queued' });
      }
      await json(
        route,
        {
          promptId,
          lastEventId: maxEventId(scenario.events),
        },
        202,
      );
      return;
    }
    if (action === 'pending-prompts') {
      if (method === 'DELETE') {
        if (scenario.pendingPrompts.length === 0) {
          await json(route, { removed: true });
          return;
        }
        const before = scenario.pendingPrompts.length;
        scenario.pendingPrompts = scenario.pendingPrompts.filter(
          (prompt) => prompt.promptId !== extra,
        );
        await json(route, {
          removed: scenario.pendingPrompts.length !== before,
        });
        return;
      }
      await json(route, { pendingPrompts: scenario.pendingPrompts });
      return;
    }
    if (action === 'permission') {
      await json(route, {});
      return;
    }
    if (action === 'context') {
      if (scenario.contextDelayMs) {
        await new Promise((resolve) =>
          setTimeout(resolve, scenario.contextDelayMs),
        );
      }
      await json(route, {
        v: 1,
        sessionId,
        workspaceCwd: scenario.workspaceCwd,
        state: scenario.state,
      });
      return;
    }
    if (action === 'context-usage') {
      const detail = searchParams.get('detail') === 'true';
      const modelsState = scenario.state.models as
        | {
            currentModelId?: string;
            availableModels?: ReadonlyArray<{
              modelId?: string;
              name?: string;
              contextLimit?: number;
              _meta?: { contextLimit?: number };
            }>;
          }
        | undefined;
      const currentModelId =
        modelsState?.currentModelId ?? scenario.currentModel;
      const matchedModel = modelsState?.availableModels?.find(
        (candidate) => candidate.modelId === currentModelId,
      );
      const contextWindowSize =
        matchedModel?.contextLimit ?? matchedModel?._meta?.contextLimit ?? 0;
      await json(route, {
        v: 1,
        sessionId,
        workspaceCwd: scenario.workspaceCwd,
        formattedText: '',
        usage: {
          modelName: matchedModel?.name ?? currentModelId,
          totalTokens: 0,
          contextWindowSize,
          breakdown: {
            systemPrompt: 0,
            builtinTools: 0,
            mcpTools: 0,
            memoryFiles: 0,
            skills: 0,
            messages: 0,
            freeSpace: contextWindowSize,
            autocompactBuffer: 0,
          },
          builtinTools: [],
          mcpTools: [],
          memoryFiles: [],
          skills: [],
          showDetails: detail,
        },
      });
      return;
    }
    if (action === 'supported-commands') {
      await json(route, {
        v: 1,
        sessionId,
        availableCommands: [],
        availableSkills: [],
        ...(scenario.supportedCommands ?? {}),
      });
      return;
    }
    if (action === 'tasks') {
      const includeSubSessions =
        searchParams?.get('includeSubSessions') === 'true';
      const includeRemoteSubSessions =
        searchParams?.get('includeRemoteSubSessions') === 'true';
      const subSessions = includeSubSessions
        ? (scenario.subSessions ?? []).filter(
            (task) => includeRemoteSubSessions || !task.daemonLink,
          )
        : undefined;
      await json(route, {
        v: 1,
        sessionId,
        now: Date.now(),
        tasks: scenario.workflowTasks ?? [],
        ...(subSessions !== undefined ? { subSessions } : {}),
      });
      return;
    }
    if (action === 'saved-workflows') {
      const detail = scenario.savedWorkflowDetails?.[extra];
      await json(route, {
        v: 1,
        sessionId,
        name: extra,
        workflow: detail ? { v: 1, sessionId, name: extra, ...detail } : null,
      });
      return;
    }
    if (action === 'model') {
      const modelId = readStringField(body, 'modelId');
      if (!modelId) {
        await badRequest(route, 'Invalid model request.');
        return;
      }
      applyScenarioCurrentModel(scenario, modelId);
      await json(route, { sessionId, modelId });
      return;
    }
    if (action === 'config-option') {
      const configId = readStringField(body, 'configId');
      const value = readStringField(body, 'value');
      const persist = getRecordValue(body, 'persist');
      const persistIfUnset = getRecordValue(body, 'persistIfUnset');
      const persistModelPreference = getRecordValue(
        body,
        'persistModelPreference',
      );
      if (configId === 'workflow_mode') {
        const currentConfigOptions = Array.isArray(scenario.state.configOptions)
          ? scenario.state.configOptions
          : [];
        const workflow = currentConfigOptions.find(
          (option) => isRecord(option) && option['id'] === configId,
        );
        const metadata = getRecordValue(
          getRecordValue(workflow, '_meta'),
          'qwen.workflowMode',
        );
        if (
          (value !== 'on' && value !== 'off') ||
          persist !== undefined ||
          persistIfUnset !== undefined ||
          persistModelPreference !== undefined ||
          !isRecord(metadata) ||
          typeof metadata['available'] !== 'boolean' ||
          (value === 'on' && !metadata['available'])
        ) {
          await badRequest(route, 'Unsupported workflow mode request.');
          return;
        }
        const configOptions = currentConfigOptions.map((option) =>
          isRecord(option) && option['id'] === configId
            ? {
                ...option,
                currentValue: value,
                _meta: {
                  ...(isRecord(option['_meta']) ? option['_meta'] : {}),
                  'qwen.workflowMode': {
                    ...metadata,
                    effective: value === 'on' && metadata['available'],
                  },
                },
              }
            : option,
        );
        scenario.state.configOptions = configOptions;
        await json(route, { configOptions, persisted: true });
        return;
      }
      if (
        configId !== 'reasoning_effort' ||
        !value ||
        (persist !== undefined && typeof persist !== 'boolean') ||
        (persistIfUnset !== undefined && typeof persistIfUnset !== 'boolean') ||
        (persistModelPreference !== undefined &&
          typeof persistModelPreference !== 'boolean') ||
        [
          persist === true,
          persistIfUnset === true,
          persistModelPreference === true,
        ].filter(Boolean).length > 1 ||
        (persistIfUnset === true && persist !== undefined) ||
        (persistModelPreference === true &&
          (persist !== undefined || persistIfUnset !== undefined))
      ) {
        await badRequest(route, 'Invalid config-option request.');
        return;
      }
      const currentConfigOptions = Array.isArray(scenario.state.configOptions)
        ? scenario.state.configOptions
        : [];
      const reasoningOption = currentConfigOptions.find(
        (option) => isRecord(option) && option['id'] === configId,
      );
      const allowedValues = isRecord(reasoningOption)
        ? reasoningOption['options']
        : undefined;
      const reasoningMeta = isRecord(reasoningOption)
        ? getRecordValue(reasoningOption, '_meta')
        : undefined;
      const qwenReasoningMeta = isRecord(reasoningMeta)
        ? getRecordValue(reasoningMeta, 'qwenCode/reasoning')
        : undefined;
      const defaultEffort = isRecord(qwenReasoningMeta)
        ? readStringField(qwenReasoningMeta, 'defaultEffort')
        : undefined;
      const selectedValue =
        value === 'default' && defaultEffort ? defaultEffort : value;
      if (
        !Array.isArray(allowedValues) ||
        ((value !== 'default' || !defaultEffort) &&
          !allowedValues.some((option) => {
            return (
              isRecord(option) &&
              readStringField(option, 'value') === selectedValue
            );
          }))
      ) {
        await badRequest(route, 'Unsupported config-option value.');
        return;
      }
      const configOptions = currentConfigOptions.map((option) =>
        isRecord(option) && option['id'] === configId
          ? { ...option, currentValue: selectedValue }
          : option,
      );
      scenario.state.configOptions = configOptions;
      const persisted =
        persist === true ||
        persistModelPreference === true ||
        (persistIfUnset === true &&
          scenario.savedReasoningDefault === undefined &&
          value !== 'none' &&
          value !== 'default');
      if (persisted) {
        scenario.savedReasoningDefault =
          value === 'default' ? undefined : value;
      }
      await json(route, { configOptions, persisted });
      return;
    }
    if (action === 'approval-mode') {
      const mode = readStringField(body, 'mode');
      if (!mode || !isApprovalMode(mode)) {
        await badRequest(route, 'Invalid approval mode request.');
        return;
      }
      const previous = scenario.currentMode;
      scenario.currentMode = mode;
      scenario.state.modes = {
        ...(isRecord(scenario.state.modes) ? scenario.state.modes : {}),
        currentModeId: mode,
      };
      scenario.providers = {
        ...scenario.providers,
        approvalMode: mode,
      };
      await json(route, {
        sessionId,
        previous,
        mode,
        persisted: getRecordValue(body, 'persist') === true,
      });
      return;
    }
    if (action === 'heartbeat') {
      await json(route, { ok: true });
      return;
    }
    if (action === 'cancel') {
      const task = scenario.subSessions?.find(
        (candidate) =>
          candidate.sessionId === sessionId && candidate.status === 'running',
      );
      if (task) {
        task.status = 'cancelled';
        task.endTime = Date.now();
      }
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    if (action === 'detach') {
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    if (action === 'events' || extra) {
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: ': web-shell mock daemon\n\n',
      });
      return;
    }
  }

  if (method === 'POST' && /^\/permission\/[^/]+\/?$/.test(path)) {
    const response = body as PermissionResponse | undefined;
    await json(route, response ?? {});
    return;
  }

  await json(
    route,
    { error: `Unhandled mock daemon route: ${method} ${path}` },
    404,
  );
}

const MOCK_TIER_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
type MockTierEffort = (typeof MOCK_TIER_EFFORTS)[number];

function isMockReasoningSelection(
  value: string,
): value is 'none' | 'default' | MockTierEffort {
  return (
    value === 'none' ||
    value === 'default' ||
    (MOCK_TIER_EFFORTS as readonly string[]).includes(value)
  );
}

function findStartupReasoningOption(
  scenario: WebShellDaemonScenario,
  modelServiceId: string,
): unknown {
  const providers: unknown[] = Array.isArray(scenario.providers?.providers)
    ? scenario.providers.providers
    : [];
  for (const provider of providers) {
    if (!isRecord(provider) || !Array.isArray(provider['models'])) continue;
    for (const model of provider['models']) {
      if (!isRecord(model)) continue;
      const matches =
        model['modelId'] === modelServiceId ||
        model['baseModelId'] === modelServiceId ||
        `${String(model['modelId'])}(${String(provider['authType'])})` ===
          modelServiceId;
      if (!matches || !Array.isArray(model['configOptions'])) continue;
      const option = model['configOptions'].find(
        (candidate) =>
          isRecord(candidate) && candidate['id'] === 'reasoning_effort',
      );
      if (isRecord(option)) return option;
    }
  }
  const bareModelId = modelServiceId.replace(/\([^()]*\)$/, '');
  if (
    bareModelId === scenario.currentModel &&
    Array.isArray(scenario.state.configOptions)
  ) {
    return scenario.state.configOptions.find(
      (option) => isRecord(option) && option['id'] === 'reasoning_effort',
    );
  }
  return undefined;
}

function isStartupReasoningSupported(
  option: unknown,
  selection: 'none' | 'default' | MockTierEffort,
): boolean {
  if (!isRecord(option) || !Array.isArray(option['options'])) return true;
  const allowedValues = option['options'];
  const meta = getRecordValue(option, '_meta');
  const qwenMeta = getRecordValue(meta, 'qwenCode/reasoning');
  const defaultEffort = isRecord(qwenMeta)
    ? readStringField(qwenMeta, 'defaultEffort')
    : undefined;
  if (selection === 'default' && defaultEffort) return true;
  const selectedValue =
    selection === 'default' && defaultEffort ? defaultEffort : selection;
  return allowedValues.some(
    (choice) =>
      isRecord(choice) && readStringField(choice, 'value') === selectedValue,
  );
}

function effectiveReasoning(
  option: unknown,
  selection: 'none' | 'default' | MockTierEffort,
): NonNullable<
  NonNullable<DaemonSession['startupConfigApplied']>['effectiveReasoning']
> {
  const resolved = isRecord(option)
    ? (readStringField(option, 'currentValue') ?? selection)
    : selection;
  if (resolved === 'none') return { state: 'disabled' };
  if (resolved === 'default') {
    const meta = isRecord(option) ? getRecordValue(option, '_meta') : undefined;
    const qwenMeta = getRecordValue(meta, 'qwenCode/reasoning');
    return isRecord(qwenMeta) && qwenMeta['toggleOnly'] === true
      ? { state: 'enabled' }
      : { state: 'provider-default' };
  }
  return { state: 'enabled', effort: resolved as MockTierEffort };
}

function updateReasoningConfigOptions(
  options: readonly unknown[],
  selection: string,
): unknown[] {
  return options.map((option) => {
    if (!isRecord(option) || option['id'] !== 'reasoning_effort') return option;
    const meta = getRecordValue(option, '_meta');
    const qwenMeta = getRecordValue(meta, 'qwenCode/reasoning');
    const defaultEffort = isRecord(qwenMeta)
      ? readStringField(qwenMeta, 'defaultEffort')
      : undefined;
    const currentValue =
      selection === 'default' ? (defaultEffort ?? 'default') : selection;
    return { ...option, currentValue };
  });
}

function persistMockStartupReasoning(
  scenario: WebShellDaemonScenario,
  modelServiceId: string,
  selection: 'none' | 'default' | MockTierEffort,
): void {
  scenario.savedReasoningDefault =
    selection === 'default' ? undefined : selection;
  scenario.providers = {
    ...scenario.providers,
    providers: scenario.providers.providers.map((provider) => ({
      ...provider,
      models: provider.models.map((model) => {
        const matches =
          model.modelId === modelServiceId ||
          model.baseModelId === modelServiceId ||
          `${model.modelId}(${provider.authType})` === modelServiceId;
        if (!matches || !Array.isArray(model.configOptions)) return model;
        return {
          ...model,
          configOptions: updateReasoningConfigOptions(
            model.configOptions,
            selection,
          ),
        };
      }),
    })),
  };
}

function sessionEnvelope(
  scenario: WebShellDaemonScenario,
  options: { attached: boolean },
): DaemonSession {
  return {
    sessionId: scenario.sessionId,
    workspaceCwd: scenario.workspaceCwd,
    attached: options.attached,
    clientId: scenario.clientId,
    createdAt: now,
    hasActivePrompt: false,
  };
}

function standaloneOutputDirectory(sessionId: string): string {
  return `/tmp/qwen-web-shell-standalone/${sessionId}`;
}

function standaloneSummary(
  scenario: WebShellDaemonScenario,
  sessionId: string,
): DaemonStandaloneSessionSummary {
  return {
    sessionId,
    workspaceCwd: standaloneOutputDirectory(sessionId),
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    createdAt: now,
    updatedAt: now,
    displayName: `Standalone ${scenario.standaloneSessions.length + 1}`,
    clientCount: 1,
    hasActivePrompt: false,
    isArchived: false,
  };
}

function standaloneSessionEnvelope(
  scenario: WebShellDaemonScenario,
  summary: DaemonStandaloneSessionSummary,
  attached: boolean,
): DaemonStandaloneSession {
  return {
    sessionId: summary.sessionId,
    workspaceCwd: summary.workspaceCwd,
    attached,
    clientId: scenario.clientId,
    createdAt: summary.createdAt ?? now,
    hasActivePrompt: false,
    sourceType: 'standalone',
    context: { kind: 'standalone' },
    projectlessOutputDirectory: standaloneOutputDirectory(summary.sessionId),
    workingDirectory: { state: 'ready' },
  };
}

function restoredStandaloneSessionEnvelope(
  scenario: WebShellDaemonScenario,
  summary: DaemonStandaloneSessionSummary,
): DaemonRestoredStandaloneSession {
  return {
    ...standaloneSessionEnvelope(scenario, summary, true),
    state: { ...scenario.state, displayName: summary.displayName },
    compactedReplay: [],
    liveJournal: [],
    lastEventId: 0,
  };
}

function restoredSessionEnvelope(
  scenario: WebShellDaemonScenario,
  sessionId: string,
): DaemonRestoredSession {
  const branch =
    scenario.branch?.sessionId === sessionId ? scenario.branch : undefined;
  const events = branch?.events ?? scenario.events;
  return {
    sessionId,
    workspaceCwd: scenario.workspaceCwd,
    attached: true,
    clientId: branch?.clientId ?? scenario.clientId,
    createdAt: now,
    hasActivePrompt: false,
    state: branch
      ? { ...scenario.state, displayName: branch.displayName }
      : scenario.state,
    compactedReplay: events,
    liveJournal: [],
    lastEventId: maxEventId(events),
  };
}

function maxEventId(events: readonly DaemonEvent[]): number {
  return events.reduce((max, event) => Math.max(max, event.id ?? max), 0);
}

export function promptIdFor(body: PromptRequest): string {
  const meta = body?._meta;
  if (meta && typeof meta['promptId'] === 'string') return meta['promptId'];
  return 'prompt-e2e';
}

function reduceMockGoal(
  snapshot: GoalSnapshotV2,
  request: GoalControlRequest,
): GoalSnapshotV2 {
  const current = snapshot.goal;
  const timestamp = Date.now();
  if (request.action === 'clear') {
    // The daemon attaches the tombstone on clear, and it is what stops a stale
    // frame resurrecting the goal client-side — without it the e2e clear step
    // cannot exercise that path at all.
    return {
      v: 2,
      goal: null,
      activity: 'idle',
      ...(current
        ? {
            clearedGoal: {
              goalId: current.goalId,
              revision: current.revision + 1,
              updatedAt: timestamp,
            },
          }
        : {}),
    };
  }
  if (request.action === 'create' || request.action === 'replace') {
    return {
      v: 2,
      goal: {
        goalId: `goal-${timestamp}`,
        revision: 1,
        objective: request.objective.trim(),
        status: 'active',
        evidenceCursor: { recordId: null },
        turnCount: 0,
        activeTimeMs: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      activity: 'idle',
    };
  }
  if (!current) return snapshot;
  const activeTimeMs =
    current.activeTimeMs +
    (current.status === 'active'
      ? Math.max(0, timestamp - current.updatedAt)
      : 0);
  return {
    v: 2,
    goal: {
      ...current,
      revision: current.revision + 1,
      ...(request.action === 'edit'
        ? { objective: request.objective.trim() }
        : {}),
      ...(request.action === 'pause'
        ? { status: 'paused' as const }
        : request.action === 'resume'
          ? { status: 'active' as const }
          : {}),
      activeTimeMs,
      updatedAt: timestamp,
    },
    activity: 'idle',
  };
}

function isPromptRequest(body: unknown): body is PromptRequest {
  if (!isRecord(body)) return false;
  const prompt = body['prompt'];
  return Array.isArray(prompt) && prompt.some(isPromptContentBlock);
}

function isPromptContentBlock(block: unknown): boolean {
  if (!isRecord(block)) return false;
  if (block['type'] === 'text') {
    return readStringField(block, 'text') !== undefined;
  }
  if (block['type'] === 'image') {
    return (
      readStringField(block, 'data') !== undefined ||
      readStringField(block, 'url') !== undefined
    );
  }
  return false;
}

function readStringField(body: unknown, key: string): string | undefined {
  const value = getRecordValue(body, key);
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

function readStringArrayField(body: unknown, key: string): string[] {
  const value = getRecordValue(body, key);
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function nextRevision(revision: string): string {
  const numeric = Number(revision);
  return Number.isSafeInteger(numeric) && numeric >= 0
    ? String(numeric + 1)
    : `${revision}-next`;
}

function isApprovalMode(mode: string): mode is DaemonApprovalMode {
  const modes: readonly string[] = DAEMON_APPROVAL_MODES;
  return modes.includes(mode);
}

function getRecordValue(body: unknown, key: string): unknown {
  if (!isRecord(body)) return undefined;
  return body[key];
}

// Mirrors the route's per-field resolution: a body own-property wins for that
// field, the query fills the other. A present-but-non-string value (e.g. null)
// must stay non-string so the caller refuses it instead of defaulting.
function deleteSettingField(
  body: unknown,
  searchParams: URLSearchParams,
  field: 'scope' | 'key',
): string | undefined {
  const raw =
    isRecord(body) && Object.prototype.hasOwnProperty.call(body, field)
      ? body[field]
      : searchParams.get(field);
  return typeof raw === 'string' ? raw : undefined;
}

function isRecord(body: unknown): body is Record<string, unknown> {
  return typeof body === 'object' && body !== null;
}

function workspaceMcp(
  scenario: WebShellDaemonScenario,
): DaemonWorkspaceMcpStatus {
  return scenario.mcp;
}

function workspaceMcpTools(
  scenario: WebShellDaemonScenario,
  serverName: string,
): DaemonWorkspaceMcpToolsStatus {
  return {
    v: 1,
    workspaceCwd: scenario.workspaceCwd,
    serverName,
    initialized: true,
    acpChannelLive: true,
    tools: [],
    errors: [],
  };
}

function workspaceMcpResources(
  scenario: WebShellDaemonScenario,
  serverName: string,
): DaemonWorkspaceMcpResourcesStatus {
  return {
    v: 1,
    workspaceCwd: scenario.workspaceCwd,
    serverName,
    initialized: true,
    acpChannelLive: true,
    resources: [],
    errors: [],
  };
}

function workspaceTools(
  scenario: WebShellDaemonScenario,
): DaemonWorkspaceToolsStatus {
  return {
    v: 1,
    workspaceCwd: scenario.workspaceCwd,
    initialized: true,
    acpChannelLive: true,
    tools: [],
    errors: [],
  };
}

function workspaceVoice(
  scenario: WebShellDaemonScenario,
): DaemonWorkspaceVoiceStatus {
  return scenario.voice;
}

function sessionArtifactsEnvelope(
  scenario: WebShellDaemonScenario,
  sessionId: string,
): DaemonSessionArtifactsEnvelope {
  return {
    v: 1,
    sessionId,
    artifacts: scenario.artifacts,
    generatedAt: now,
    limits: { maxArtifacts: 100 },
  };
}

function workspaceFile(path: string, content: string): DaemonWorkspaceFile {
  const sizeBytes = new TextEncoder().encode(content).byteLength;
  return {
    kind: 'file',
    path,
    content,
    encoding: 'utf-8',
    bom: false,
    lineEnding: 'lf',
    sizeBytes,
    returnedBytes: sizeBytes,
    truncated: false,
    matchedIgnore: null,
    originalLineCount: null,
  };
}

async function json(route: Route, body: unknown, status = 200): Promise<void> {
  await route.fulfill({
    status,
    contentType: 'application/json',
    headers: {
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    },
    body: JSON.stringify(body),
  });
}

async function badRequest(route: Route, error: string): Promise<void> {
  await json(route, { error }, 400);
}

async function methodNotAllowed(
  route: Route,
  method: string,
  path: string,
): Promise<void> {
  await json(route, { error: `Method not allowed: ${method} ${path}` }, 405);
}
