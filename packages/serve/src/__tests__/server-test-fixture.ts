/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as fs from 'node:fs';
import type { BridgePromptRequest } from '@qwen-code/acp-bridge/bridgeTypes';
import { promises as fsp } from 'node:fs';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { listenOnLoopback, requestOnLoopback } from './loopback-request.js';
import * as os from 'node:os';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/settings.js';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { expect, afterAll, afterEach, beforeAll, vi } from 'vitest';
import supertest from 'supertest';
import { createServeApp as createServeAppImpl } from '../server.js';
import { getServeAppLifecycle } from '../serve-app-lifecycle.js';
import type {
  CancelNotification,
  PromptResponse,
  RequestPermissionResponse,
  SetSessionModelRequest,
  SetSessionModelResponse,
} from '@agentclientprotocol/sdk';
import type {
  GoalControlRequest,
  GoalSnapshotV2,
} from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { DaemonStatusProvider } from '@qwen-code/acp-bridge';
import {
  SessionNotFoundError,
  type BridgeHeartbeatResult,
  type BridgeHeartbeatState,
  type BridgeDaemonStatusSnapshot,
  type BridgeRestoredSession,
  type BridgeClientRequestContext,
  type BridgeTurnStatus,
  type BridgeRestoreSessionRequest,
  type BridgeSession,
  type BridgeSessionSummary,
  type BridgeSpawnRequest,
  type AcpSessionBridge,
  type SessionMetadataUpdate,
} from '../acp-session-bridge.js';
import type {
  BridgeEvent,
  SubscribeOptions,
} from '@qwen-code/acp-bridge/eventBus';
import type {
  ServeSessionAgentsStatus,
  ServeSessionAgentTrace,
  ServeSessionContextStatus,
  ServeSessionContextUsageStatus,
  ServeSessionHooksStatus,
  ServeSessionLspStatus,
  ServeSessionResourcesStatus,
  ServeSessionStatsStatus,
  ServeSessionSupportedCommandsStatus,
  ServeSessionTasksStatus,
  ServeWorkspaceEnvStatus,
  ServeWorkspaceExtensionsStatus,
  ServeWorkspaceHooksStatus,
  ServeWorkspaceMcpStatus,
  ServeWorkspaceMcpToolsStatus,
  ServeWorkspaceMcpResourcesStatus,
  ServeWorkspacePreflightStatus,
  ServeWorkspaceProvidersStatus,
  ServeWorkflowActionInput,
  ServeWorkspaceSkillsStatus,
  ServeWorkspaceToolsStatus,
} from '@qwen-code/acp-bridge/status';
import { type ServeOptions } from '../types.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { type WorkspaceFileSystemFactory } from '../fs/index.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import {
  type WorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { ClientMcpSenderRegistry } from '../acp-http/client-mcp-sender-registry.js';
import type express from 'express';

const execFileAsync = promisify(execFile);

// ── Worktree mock infrastructure ────────────────────────────────────
// GitWorktreeService's constructor calls simpleGit() which validates
// the directory exists — test workspaces (/work/bound) don't. Replace
// the class with a controllable mock; each worktree test sets
// `mockWt.impl` to control instance behaviour.
const mockWt = vi.hoisted(() => ({
  impl: undefined as ((cwd?: string) => Record<string, unknown>) | undefined,
  createMarker: undefined as
    | ((...args: unknown[]) => Promise<unknown>)
    | undefined,
  readMarker: undefined as
    | ((...args: unknown[]) => Promise<unknown>)
    | undefined,
  readSidecar: undefined as
    | ((...args: unknown[]) => Promise<unknown>)
    | undefined,
  readSidecarStrict: undefined as
    | ((...args: unknown[]) => Promise<unknown>)
    | undefined,
  writeSidecar: undefined as
    | ((...args: unknown[]) => Promise<unknown>)
    | undefined,
  readMarkerLenient: undefined as
    | ((...args: unknown[]) => Promise<unknown>)
    | undefined,
  realpath: undefined as ((p: string) => string) | undefined,
}));
const mockTmpdir = vi.hoisted(() => ({
  value: undefined as string | undefined,
}));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    tmpdir: () => mockTmpdir.value ?? actual.tmpdir(),
  };
});
const { exportSessionTranscriptSpy } = vi.hoisted(() => ({
  exportSessionTranscriptSpy: vi.fn(),
}));

// Delegates to the real exporter by default so existing export suites keep
// their end-to-end behavior; individual cases can stub one call to observe
// the config the daemon wiring passes down.
vi.mock('../server/session-export.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../server/session-export.js')>();
  exportSessionTranscriptSpy.mockImplementation(actual.exportSessionTranscript);
  return { ...actual, exportSessionTranscript: exportSessionTranscriptSpy };
});

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  const wrapped = ((...args: [fs.PathLike, fs.EncodingOption?]) =>
    mockWt.realpath && args[1] === undefined
      ? mockWt.realpath(String(args[0]))
      : Reflect.apply(
          original.realpathSync,
          original,
          args,
        )) as typeof original.realpathSync;
  wrapped.native = original.realpathSync.native;
  const wrappedAsync = ((
    target: fs.PathLike,
    optionsOrCb: unknown,
    maybeCb?: unknown,
  ) => {
    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
    const hasOptions = typeof optionsOrCb !== 'function';
    if (mockWt.realpath && !hasOptions && typeof callback === 'function') {
      try {
        const resolved = mockWt.realpath(String(target));
        queueMicrotask(() =>
          (callback as (err: NodeJS.ErrnoException | null, p?: string) => void)(
            null,
            resolved,
          ),
        );
      } catch (err) {
        queueMicrotask(() =>
          (callback as (err: NodeJS.ErrnoException | null) => void)(
            err as NodeJS.ErrnoException,
          ),
        );
      }
      return;
    }
    return Reflect.apply(original.realpath, original, [
      target,
      optionsOrCb,
      ...(maybeCb !== undefined ? [maybeCb] : []),
    ]);
  }) as typeof original.realpath;
  wrappedAsync.native = original.realpath.native;
  return {
    ...original,
    realpathSync: wrapped,
    realpath: wrappedAsync,
  };
});
// The worktree doubles live on the modules that define them; serve routes and
// session-restore both import these leaf subpaths directly.
vi.mock(
  '@qwen-code/qwen-code-core/services/gitWorktreeService.js',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/gitWorktreeService.js')
      >();
    return {
      ...original,
      createWorktreeSessionMarkerExclusive: (...args: unknown[]) =>
        mockWt.createMarker ? mockWt.createMarker(...args) : Promise.resolve(),
      readWorktreeSessionMarkerStrict: (...args: unknown[]) =>
        mockWt.readMarker
          ? mockWt.readMarker(...args)
          : Promise.resolve({ state: 'missing' }),
      readWorktreeSessionMarker: (...args: unknown[]) =>
        mockWt.readMarkerLenient
          ? mockWt.readMarkerLenient(...args)
          : (
              original.readWorktreeSessionMarker as (...a: unknown[]) => unknown
            )(...args),
      GitWorktreeService: class MockGitWorktreeService {
        static validateUserWorktreeSlug =
          original.GitWorktreeService.validateUserWorktreeSlug;
        static generateAutoSlug = original.GitWorktreeService.generateAutoSlug;
        constructor(cwd?: string) {
          if (mockWt.impl) {
            Object.assign(this, mockWt.impl(cwd));
          }
        }
      },
    };
  },
);
vi.mock(
  '@qwen-code/qwen-code-core/services/worktreeSessionService.js',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktreeSessionService.js')
      >();
    return {
      ...original,
      readWorktreeSession: (...args: unknown[]) =>
        mockWt.readSidecar
          ? mockWt.readSidecar(...args)
          : Promise.resolve(null),
      readWorktreeSessionStrict: async (...args: unknown[]) => {
        if (mockWt.readSidecarStrict) {
          return mockWt.readSidecarStrict(...args);
        }
        if (!mockWt.readSidecar) {
          return { state: 'missing' };
        }
        const session = await mockWt.readSidecar(...args);
        return session ? { state: 'valid', session } : { state: 'missing' };
      },
      writeWorktreeSession: (...args: unknown[]) =>
        mockWt.writeSidecar ? mockWt.writeSidecar(...args) : Promise.resolve(),
    };
  },
);
// ── Branch git-ops mock infrastructure ─────────────────────────────
// The branch creation route delegates git mutations to
// ../server/git-branch-ops.js. Mock the module so the git-mutation
// paths (exists, dirty, checkout -b, rollback) are testable without a
// real repository.
const mockBranchOps = vi.hoisted(() => ({
  branchExists: undefined as (() => Promise<boolean>) | undefined,
  isDirtyTree: undefined as (() => Promise<boolean>) | undefined,
  getHeadCommit: undefined as (() => Promise<string | undefined>) | undefined,
  createBranch: undefined as (() => Promise<void>) | undefined,
  checkoutRef: undefined as
    | ((cwd?: string, ref?: string) => Promise<void>)
    | undefined,
  deleteBranch: undefined as
    | ((cwd?: string, name?: string) => Promise<void>)
    | undefined,
}));
vi.mock('../server/git-branch-ops.js', () => ({
  branchExists: () =>
    mockBranchOps.branchExists
      ? mockBranchOps.branchExists()
      : Promise.resolve(false),
  isDirtyTree: () =>
    mockBranchOps.isDirtyTree
      ? mockBranchOps.isDirtyTree()
      : Promise.resolve(false),
  getHeadCommit: () =>
    mockBranchOps.getHeadCommit
      ? mockBranchOps.getHeadCommit()
      : Promise.resolve('a'.repeat(40)),
  createBranch: () =>
    mockBranchOps.createBranch
      ? mockBranchOps.createBranch()
      : Promise.resolve(),
  checkoutRef: (cwd: string, ref: string) =>
    mockBranchOps.checkoutRef
      ? mockBranchOps.checkoutRef(cwd, ref)
      : Promise.resolve(),
  deleteBranch: (cwd: string, name: string) =>
    mockBranchOps.deleteBranch
      ? mockBranchOps.deleteBranch(cwd, name)
      : Promise.resolve(),
}));

// Observe the prompt route's binding hand-off without running the real
// pipeline (which would query the platform). Only this export is replaced;
// the backfill route registration stays real via importOriginal.
const bindSessionPrsFromPromptCommandMock = vi.hoisted(() =>
  vi.fn(async () => {}),
);
vi.mock('../routes/session-pr-backfill.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../routes/session-pr-backfill.js')>();
  return {
    ...original,
    bindSessionPrsFromPromptCommand: bindSessionPrsFromPromptCommandMock,
  };
});

const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4170,
  mode: 'http-bridge',
};

// `createServeApp` does not own a socket, so a direct no-token embed may
// declare a non-loopback hostname. It never receives trusted-loopback
// authority and is the fail-closed fixture for strict-gate tests.
const nonTrustedEmbedOpts: ServeOptions = {
  ...baseOpts,
  hostname: '0.0.0.0',
};

const createdApps = new Map<
  express.Application,
  ReturnType<typeof listenOnLoopback> | undefined
>();

function listenForRequests(app: express.Application) {
  const server = createServer(app);
  getServeAppLifecycle(app).bindServer(server);
  const fixture = listenOnLoopback(server);
  createdApps.set(app, fixture);
  return fixture;
}

function request(target: Parameters<typeof supertest>[0]) {
  const app = target as express.Application;
  if (!createdApps.has(app)) return supertest(target);
  return requestOnLoopback(createdApps.get(app) ?? listenForRequests(app));
}

function createServeApp(...args: Parameters<typeof createServeAppImpl>) {
  expectFixtureIntervalsReleased();
  const deps = args[2];
  const app = createServeAppImpl(
    args[0],
    args[1],
    deps?.liveConversationWorkspace
      ? {
          ...deps,
          checkLegacyConversationOwner:
            deps.checkLegacyConversationOwner ?? vi.fn(async () => undefined),
        }
      : deps,
  );
  createdApps.set(app, undefined);
  if (deps?.liveConversationWorkspace) listenForRequests(app);
  return app;
}

async function stopCreatedApps() {
  const errors: unknown[] = [];
  for (const app of createdApps.keys()) {
    try {
      await getServeAppLifecycle(app).close();
    } catch (error) {
      errors.push(error);
    }
  }
  createdApps.clear();
  if (errors.length > 0) {
    throw new AggregateError(errors, 'Failed to close direct serve test apps');
  }
}

// Observe real sweepers through the ordinary afterEach, so teardown failures
// name the route fixture that left a repeating timer behind. The guard is
// installed by every direct-app fixture, not only by tests that ask for it.
// Plain wrappers rather than vi spies keep the observation alive across a
// nested afterEach that restores mocks before this module-level hook runs.
let fixtureIntervalObserver:
  | {
      scheduled: Map<NodeJS.Timeout, number | undefined>;
      cleared: Set<NodeJS.Timeout>;
      restore: () => void;
    }
  | undefined;
function expectFixtureIntervalsReleased() {
  if (fixtureIntervalObserver) return;
  // A test that mocked the timer API owns interval observation; wrapping its
  // mock would hide the calls it asserts on.
  if (vi.isMockFunction(globalThis.setInterval)) return;
  const scheduled = new Map<NodeJS.Timeout, number | undefined>();
  const cleared = new Set<NodeJS.Timeout>();
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  globalThis.setInterval = ((
    ...args: Parameters<typeof originalSetInterval>
  ) => {
    const handle = originalSetInterval(...args);
    scheduled.set(handle, args[1]);
    return handle;
  }) as typeof originalSetInterval;
  globalThis.clearInterval = ((
    handle?: Parameters<typeof originalClearInterval>[0],
  ) => {
    cleared.add(handle as NodeJS.Timeout);
    return originalClearInterval(handle);
  }) as typeof originalClearInterval;
  fixtureIntervalObserver = {
    scheduled,
    cleared,
    restore: () => {
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    },
  };
}
function assertFixtureIntervalsReleased() {
  const observer = fixtureIntervalObserver;
  fixtureIntervalObserver = undefined;
  if (!observer) return;
  try {
    const leaked = [...observer.scheduled.keys()].filter(
      (handle) => !observer.cleared.has(handle),
    );
    const leakedSummary = leaked
      .map((handle) => `${observer.scheduled.get(handle)}ms`)
      .join(', ');
    expect(
      leakedSummary,
      `intervals surviving app teardown: ${leakedSummary}`,
    ).toBe('');
  } finally {
    observer.restore();
  }
}

afterEach(async () => {
  await stopCreatedApps();
  // Socket 'close' handlers run after the destroy returns; give the event
  // loop a few turns so their interval cleanup is observable.
  for (let turn = 0; turn < 5; turn++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assertFixtureIntervalsReleased();
});

/**
 * A completed release is a file-only access record; anything that leaves
 * something behind stays a WARN. Asserting the exact sink and options is
 * what makes dropping `{ accessLog: true }` red.
 */
function expectReleaseRecord(
  daemonLog: DaemonLogger,
  message: string,
  ctx: Record<string, unknown>,
  outcome: string,
): void {
  if (outcome === 'removed' || outcome === 'detached') {
    expect(daemonLog.info).toHaveBeenCalledWith(message, ctx, {
      accessLog: true,
    });
  } else {
    expect(daemonLog.warn).toHaveBeenCalledWith(message, ctx);
  }
}

function fakeDaemonLog(): DaemonLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    raw: vi.fn(),
    setPort: vi.fn(),
    getLogPath: () => '',
    getDaemonId: () => 'test-daemon',
    getStatus: () => ({
      runId: '00000000000000000000000000000000',
      mode: 'stderr-only',
      health: 'ok',
      issues: [],
      droppedRecords: 0,
      droppedBytes: 0,
    }),
    flush: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
}

const fakeStatusProvider: DaemonStatusProvider = {
  async getEnvStatus(boundWorkspace, acpChannelLive) {
    return {
      v: 1,
      workspaceCwd: boundWorkspace,
      initialized: true,
      acpChannelLive,
      cells: [],
    };
  },
  async getDaemonPreflightCells() {
    return [
      {
        kind: 'workspace_dir',
        status: 'ok',
        locality: 'daemon',
      },
    ];
  },
};

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

let serverTestEnvironmentRoot: string;
let previousServerTestQwenHome: string | undefined;
let previousServerTestRuntimeDir: string | undefined;

beforeAll(async () => {
  previousServerTestQwenHome = process.env['QWEN_HOME'];
  previousServerTestRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
  serverTestEnvironmentRoot = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'qwen-server-suite-'),
  );
  process.env['QWEN_HOME'] = path.join(serverTestEnvironmentRoot, 'home');
  process.env['QWEN_RUNTIME_DIR'] = path.join(
    serverTestEnvironmentRoot,
    'runtime',
  );
  resetHomeEnvBootstrapForTesting();
});

afterAll(async () => {
  restoreEnv('QWEN_HOME', previousServerTestQwenHome);
  restoreEnv('QWEN_RUNTIME_DIR', previousServerTestRuntimeDir);
  resetHomeEnvBootstrapForTesting();
  await fsp.rm(serverTestEnvironmentRoot, {
    recursive: true,
    force: true,
    maxRetries: 3,
  });
});

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Workspace fixtures must round-trip through `path.resolve` so the
// expected values match the canonicalized form the route produces on
// every platform. On Windows `path.resolve('/work/bound')` returns
// `D:\work\bound` (drive-relative absolute), so hardcoding `/work/bound`
// as a literal makes the test fail on Windows CI even though the code
// is correct. Mirror the pattern used by httpAcpBridge.test.ts (WS_A /
// WS_B).
const WS_BOUND = path.resolve(path.sep, 'work', 'bound');
const WS_DIFFERENT = path.resolve(path.sep, 'work', 'different');
const WORK_A = path.resolve(path.sep, 'work', 'a');
const EXPECTED_STAGE1_FEATURES = [
  'health',
  'daemon_status',
  'daemon_status_lightweight',
  'daemon_update',
  'capabilities',
  'session_create',
  'session_startup_config',
  'session_id_override',
  'session_scope_override',
  'session_load',
  'session_resume',
  'unstable_session_resume',
  'session_list',
  'session_last_user_prompt_sort',
  'session_recency_sort',
  'session_parent_activity_sort',
  'session_created_at_sort',
  'session_archived_at_sort',
  'session_catalog_batch',
  'session_info',
  'session_source_metadata',
  'session_side_task',
  'session_sub_session_send',
  'session_sub_session_send_daemon',
  'session_prompt',
  'session_references',
  'session_turn_status',
  'session_turn_feedback',
  'session_attachments',
  'session_attachment_chunk_upload',
  'session_attachment_list',
  'session_mid_turn_message_mutation',
  'session_mid_turn_message_query',
  'session_mid_turn_send_now',
  'session_mid_turn_reorder',
  'session_async_user_questions',
  'session_cancel',
  'session_events',
  'session_events_multiplex',
  'session_artifacts',
  'slow_client_warning',
  'typed_event_schema',
  'session_set_model',
  'client_identity',
  'client_heartbeat',
  'session_permission_vote',
  'permission_vote',
  'workspace_mcp',
  'workspace_skills',
  'workspace_providers',
  'workspace_acp_preheat',
  'workspace_acp_status',
  'auth_provider_install',
  'workspace_memory',
  'memory_import_v1',
  'workspace_memory_remember',
  'workspace_memory_remember_project_scope',
  'workspace_memory_remember_user_scope',
  'workspace_memory_forget',
  'workspace_memory_forget_scope',
  'workspace_memory_dream',
  'workspace_agents',
  'workspace_agent_generate',
  'workspace_env',
  'workspace_preflight',
  'session_context',
  'session_context_usage',
  'session_supported_commands',
  'session_tasks',
  'session_agents',
  'session_agent_trace',
  'scheduled_task_owner_selection',
  'scheduled_task_gate',
  'autofix_pr_watches',
  'autofix_pr_watches_batch',
  'session_monitor_tool_correlation',
  'session_stats',
  'session_lsp',
  'session_resources',
  'session_status',
  'session_close',
  'session_archive',
  'session_archive_idle_guard',
  'session_delete_idle_guard',
  'session_delete_include_children',
  'session_storage_conflict_repair',
  'session_metadata',
  'session_organization',
  'session_export',
  'session_transcript',
  'session_transcript_pagination',
  'session_turn_navigation',
  // Issue #4175 PR 14. Always-on. Daemon supports the MCP client
  // guardrail surface (`--mcp-client-budget`, `clientCount` /
  // `budgets[]` on `/workspace/mcp`, `disabledReason: 'budget'` on
  // refused per-server cells).
  'mcp_guardrails',
  'workspace_mcp_manage',
  // Issue #4175 PR 14b. Always-on. Daemon emits typed push events for
  // MCP budget state crossings (`mcp_budget_warning` with hysteresis,
  // `mcp_child_refused_batch` coalesced per pass).
  'mcp_guardrail_events',
  // T2.8 (#4514). Always-on. Daemon supports runtime MCP server
  // mutation (add / remove) via POST/DELETE /workspace/mcp/servers.
  'mcp_server_runtime_mutation',
  // Issue #4175 PR 19. Always-on. Daemon exposes the read-only file
  // surface: `GET /file`, `GET /list`, `GET /glob`, `GET /stat`.
  'workspace_file_read',
  // Issue #4175 PR 20. Always-on. Daemon exposes raw byte windows and
  // hash-aware text mutation routes behind the strict mutation gate.
  'workspace_file_bytes',
  'workspace_file_read_cursor',
  'workspace_file_write',
  // Binary file upload (never overwrites; auto-numbers occupied names).
  'workspace_file_upload',
  'session_transcript_compact',
  'workspace_file_delete',
  'workspace_directory_create',
  'workspace_directory_delete',
  // Mutation control routes (approval mode, workspace tool/skill toggles,
  // init scaffold, and MCP server restart).
  'session_approval_mode_control',
  'workspace_tool_toggle',
  'workspace_skill_settings_toggle',
  'workspace_skill_settings_batch_toggle',
  'workspace_session_refresh',
  'extension_batch_activation_v2',
  'extension_activation_explicit_refresh',
  'workspace_skill_manage',
  'web_shell_brand',
  'workspace_permissions',
  'workspace_trust',
  'workspace_init',
  'workspace_github_setup',
  'workspace_github_prs',
  'workspace_github_prs_refresh',
  'workspace_github_pr_files',
  'workspace_github_pr_discussion_summary',
  'workspace_github_pr_resolve',
  'workspace_github_pr_decision',
  'workspace_github_pr_actions',
  'workspace_github_pr_retarget',
  'workspace_github_pr_discussion',
  'workspace_github_pr_discussion_actions',
  'workspace_github_pr_file_diff',
  'workspace_github_pr_viewed_files',
  'workspace_git_log_exclude_refs',
  'workspace_git_worktrees',
  'workspace_git_check_ignore',
  'workspace_input_history',
  'workspace_input_history_metadata',
  'workspace_mcp_restart',
  // #4175 follow-up. Daemon hosts `POST /session/:id/recap` (wraps
  // core's `SessionRecapGenerator` for one-sentence session summaries).
  'session_recap',
  'session_recap_cached',
  'session_title_suggestion',
  // `POST /session/:id/mod-row` asks the session's Mods for a row.
  'session_mod_rows',
  // Side question (/btw) against the session's conversation context.
  'session_btw',
  // Issue #4175 PR 21 — auth device-flow surface advertised unconditionally.
  // Registry order on origin/main has PR 21 appended last, so the
  // baseline assertion below mirrors that even though PR 21 landed
  // before PR 17 chronologically.
  'auth_device_flow',
  // #4175 F3 Commit 6. Daemon advertises which permission mediation
  // policies it can run (`modes: [first-responder, designated, consensus,
  // local-only]`) so SDK clients can pre-flight before relying on
  // `permission_partial_vote` / `permission_forbidden` SSE events. Always-
  // on; runtime-active policy is at `/capabilities` body `policy.permission`.
  'permission_mediation',
  'non_blocking_prompt',
  'caller_prompt_id',
  'session_language',
  'session_message_deletion',
  'session_rewind',
  'workspace_hooks',
  'session_hooks',
  'workspace_extensions',
  'session_branch',
  'session_branch_worktree',
  'workspace_model_reload',
  'channel_delivery',
  'scheduled_task_multi_delivery',
  'workspace_channel_observed_contacts',
  'workspace_display_name',
  'workspace_qualified_rest_core',
  'extension_management_v2',
  'extension_list_details',
  'extension_state',
  'extension_git_credentials',
  'extension_local_path_install',
  'local_extension_atomic_update_v1',
  'versioned_workspace_extensions',
  'workspace_persisted_transcript',
  'workspace_session_export',
  'workspace_session_bundle_export_v1',
  'workspace_session_bundle_export_files_v1',
  'workspace_session_import_v1',
  'workspace_session_import_files_v1',
  'workspace_session_transfer_v1',
  'workspace_archived_session_export',
  'workspace_session_live_state',
  'workspace_session_live_state_batch',
  'restart_recovery',
  'restart_recovery_dismiss',
  'workspace_session_metadata',
  'session_pr_actions',
  'session_pr_merge',
  'session_pr_retarget',
  'session_pr_unbind',
  'session_worktree_persistence_v1',
  'session_worktree_reset_v1',
  'session_worktree_restore_v1',
  'session_worktree_branch_v1',
  'session_worktree_handoff_v1',
  'session_move_v1',
  'session_move_worktree_v1',
  // Baseline (always advertised) — presence means the `/voice/stream`
  // endpoint exists; the WS errors if no voice model is configured.
  'voice_transcribe',
  'session_search_stream',
  'session_automatic_memory_opt_out',
  'session_external_records',
  'scheduled_task_webhooks',
] as const;

// Issue #4175 PR 15. `require_auth` is registered but conditionally
// advertised (only when `--require-auth` is set), so the registry list
// is a strict superset of the always-on list. The registry's source-of-
// truth ORDER puts `require_auth` between PR 11 (`session_metadata`)
// and PR 21 (`auth_device_flow`); reflect that here so the assertion
// matches the real ordering.
//
// Conditional tags registered in capabilities.ts registry order.
const EXPECTED_REGISTERED_FEATURES = [
  // Same order as `SERVE_CAPABILITY_REGISTRY` declaration:
  // ...always-on PR16/17/19/20/21 features, then F2's conditional
  // pair (mcp_workspace_pool + mcp_pool_restart inserted after
  // workspace_mcp_restart), then conditional `require_auth`, then
  // `auth_device_flow`, then F3 `permission_mediation` (latest).
  // All four conditional tags filtered from the stage1 baseline so
  // they appear here in their registry-declaration order, not the
  // stage1 order.
  ...EXPECTED_STAGE1_FEATURES.flatMap((feature) => {
    if (feature === 'session_context_usage') {
      return [
        feature,
        'session_context_usage_content',
        'session_context_usage_messages',
      ];
    }
    if (feature === 'session_sub_session_send_daemon') {
      return [feature, 'session_sub_session_send_managed'];
    }
    if (feature === 'workspace_skill_settings_batch_toggle') {
      return [feature, 'user_skill_activation'];
    }
    if (feature === 'session_create') {
      return [
        feature,
        'hosted_harness_private_v1',
        'managed_session_journal_delta_v1',
      ];
    }
    if (feature === 'workspace_file_upload') {
      return [
        feature,
        'turn_extension_lease_only',
        'turn_extension_store_lease',
        'session_retire_if_idle',
      ];
    }
    if (feature === 'workspace_skills') {
      return [feature, 'workspace_skills_config_runtime'];
    }
    if (feature === 'workspace_skill_manage') {
      return [
        feature,
        'skill_archive_install',
        'skill_zip_file_source',
        'workspace_skill_files',
      ];
    }
    if (feature === 'session_artifacts') {
      return [
        feature,
        'session_artifacts_persistence',
        'session_artifact_library',
        'workspace_artifact_library',
        'workspace_artifact_library_stream',
        'session_sources',
        'session_source_sessions',
        'generated_ui_state',
      ];
    }
    if (feature === 'mcp_guardrail_events') {
      return [feature, 'external_tool_guard'];
    }
    if (feature === 'session_agent_trace') {
      return [feature, 'scheduled_task_session_reuse'];
    }
    // Conditional, so it is absent from the stage1 baseline above but present
    // in the registry, declared immediately after `workspace_agent_generate`.
    if (feature === 'workspace_agent_generate') {
      return [feature, 'agent_collaboration_v1'];
    }
    if (feature === 'session_export') {
      return [
        feature,
        'standalone_sessions_v1',
        'standalone_session_options_v1',
      ];
    }
    return [feature];
  }).filter(
    (f) =>
      f !== 'workspace_init' &&
      f !== 'workspace_github_setup' &&
      f !== 'workspace_github_prs' &&
      f !== 'workspace_github_prs_refresh' &&
      f !== 'workspace_github_pr_files' &&
      f !== 'workspace_github_pr_discussion_summary' &&
      f !== 'workspace_github_pr_resolve' &&
      f !== 'workspace_github_pr_decision' &&
      f !== 'workspace_github_pr_actions' &&
      f !== 'workspace_github_pr_retarget' &&
      f !== 'workspace_github_pr_discussion' &&
      f !== 'workspace_github_pr_discussion_actions' &&
      f !== 'workspace_github_pr_file_diff' &&
      f !== 'workspace_github_pr_viewed_files' &&
      f !== 'workspace_github_pr_review_guide' &&
      f !== 'workspace_git_log_exclude_refs' &&
      f !== 'workspace_git_worktrees' &&
      f !== 'workspace_git_check_ignore' &&
      f !== 'workspace_input_history' &&
      f !== 'workspace_input_history_metadata' &&
      f !== 'workspace_permissions' &&
      f !== 'workspace_trust' &&
      f !== 'workspace_mcp_restart' &&
      f !== 'session_recap' &&
      f !== 'session_recap_cached' &&
      f !== 'session_title_suggestion' &&
      f !== 'session_mod_rows' &&
      f !== 'session_generation' &&
      f !== 'workspace_generation' &&
      f !== 'workspace_generation_options' &&
      f !== 'session_btw' &&
      f !== 'session_btw_stream' &&
      f !== 'auth_device_flow' &&
      f !== 'permission_mediation' &&
      f !== 'non_blocking_prompt' &&
      f !== 'caller_prompt_id' &&
      f !== 'session_language' &&
      f !== 'session_message_deletion' &&
      f !== 'session_pr_actions' &&
      f !== 'session_pr_merge' &&
      f !== 'session_pr_retarget' &&
      f !== 'session_pr_unbind' &&
      f !== 'session_rewind' &&
      f !== 'workspace_hooks' &&
      f !== 'session_hooks' &&
      f !== 'workspace_extensions' &&
      f !== 'session_branch' &&
      f !== 'session_branch_worktree' &&
      f !== 'workspace_model_reload' &&
      f !== 'channel_delivery' &&
      f !== 'scheduled_task_multi_delivery' &&
      f !== 'workspace_channel_observed_contacts' &&
      f !== 'workspace_display_name' &&
      f !== 'workspace_qualified_rest_core' &&
      f !== 'extension_management_v2' &&
      f !== 'extension_list_details' &&
      f !== 'extension_state' &&
      f !== 'extension_git_credentials' &&
      f !== 'extension_local_path_install' &&
      f !== 'local_extension_atomic_update_v1' &&
      f !== 'versioned_workspace_extensions' &&
      f !== 'workspace_persisted_transcript' &&
      f !== 'workspace_session_export' &&
      f !== 'workspace_session_bundle_export_v1' &&
      f !== 'workspace_session_bundle_export_files_v1' &&
      f !== 'workspace_session_import_v1' &&
      f !== 'workspace_session_import_files_v1' &&
      f !== 'workspace_session_transfer_v1' &&
      f !== 'workspace_archived_session_export' &&
      f !== 'workspace_session_live_state' &&
      f !== 'workspace_session_live_state_batch' &&
      f !== 'restart_recovery' &&
      f !== 'restart_recovery_dismiss' &&
      f !== 'workspace_session_metadata' &&
      f !== 'session_worktree_persistence_v1' &&
      f !== 'session_worktree_reset_v1' &&
      f !== 'session_worktree_restore_v1' &&
      f !== 'session_worktree_branch_v1' &&
      f !== 'session_worktree_handoff_v1' &&
      f !== 'session_move_v1' &&
      f !== 'session_move_worktree_v1' &&
      f !== 'voice_transcribe' &&
      f !== 'realtime_voice' &&
      f !== 'realtime_voice_web' &&
      f !== 'session_search_stream' &&
      f !== 'session_automatic_memory_opt_out' &&
      f !== 'session_external_records' &&
      f !== 'scheduled_task_webhooks',
  ),
  'workspace_settings',
  'workspace_model_preferences',
  'workspace_permissions',
  'workspace_voice',
  'workspace_voice_transcription',
  'workspace_trust',
  'workspace_trust_grant',
  'workspace_trust_hot_reload',
  'workspace_init',
  'workspace_github_setup',
  'workspace_github_prs',
  'workspace_github_prs_refresh',
  'workspace_github_pr_files',
  'workspace_github_pr_discussion_summary',
  'workspace_github_pr_resolve',
  'workspace_github_pr_decision',
  'workspace_github_pr_actions',
  'workspace_github_pr_retarget',
  'workspace_github_pr_discussion',
  'workspace_github_pr_discussion_actions',
  'workspace_github_pr_file_diff',
  'workspace_github_pr_viewed_files',
  'workspace_github_pr_review_guide',
  'workspace_git_log_exclude_refs',
  'workspace_git_worktrees',
  'workspace_git_worktree_artifact_release',
  'workspace_git_check_ignore',
  'workspace_input_history',
  'workspace_input_history_metadata',
  'workspace_mcp_restart',
  'session_recap',
  'session_recap_cached',
  'session_title_suggestion',
  'session_mod_rows',
  'session_generation',
  'workspace_generation',
  'workspace_generation_options',
  'session_btw',
  'session_btw_stream',
  'session_shell_command',
  'mcp_workspace_pool',
  'mcp_pool_restart',
  'require_auth',
  'allow_origin',
  'auth_device_flow',
  'permission_mediation',
  'prompt_absolute_deadline',
  'writer_idle_timeout',
  'non_blocking_prompt',
  'caller_prompt_id',
  'session_language',
  'user_language_sync',
  'session_message_deletion',
  'session_rewind',
  'workspace_hooks',
  'session_hooks',
  'workspace_extensions',
  'session_branch',
  'session_branch_worktree',
  'rate_limit',
  'workspace_reload',
  'workspace_model_reload',
  'channel_delivery',
  'scheduled_task_multi_delivery',
  'channel_reload',
  'channel_control',
  'channel_management',
  'channel_delete_config_loss_convergence',
  'workspace_channel_observed_contacts',
  'multi_workspace_sessions',
  'multi_workspace_session_rewind',
  'multi_workspace_session_shell',
  'dynamic_workspace_registration',
  'persistent_workspace_registration',
  'workspace_order',
  'workspace_display_name',
  'scratch_workspace_registration',
  'git_workspace_clone',
  'workspace_runtime_removal',
  'native_directory_picker',
  'workspace_runtime',
  'workspace_runtime_stop',
  'workspace_directories',
  'workspace_local_open',
  'workspace_local_file_open',
  'workspace_local_terminal',
  'workspace_qualified_rest_core',
  'workspace_qualified_voice',
  'workspace_qualified_memory',
  'extension_management_v2',
  'extension_list_details',
  'extension_state',
  'extension_git_credentials',
  'extension_local_path_install',
  'local_extension_atomic_update_v1',
  'versioned_workspace_extensions',
  'workspace_persisted_transcript',
  'workspace_session_export',
  'workspace_session_bundle_export_v1',
  'workspace_session_bundle_export_files_v1',
  'workspace_session_import_v1',
  'workspace_session_import_files_v1',
  'workspace_session_transfer_v1',
  'workspace_archived_session_export',
  'workspace_session_live_state',
  'workspace_session_live_state_batch',
  'restart_recovery',
  'restart_recovery_dismiss',
  'workspace_session_metadata',
  'session_pr_refresh',
  'session_pr_actions',
  'session_pr_merge',
  'session_pr_retarget',
  'session_pr_unbind',
  'session_worktree_persistence_v1',
  'session_worktree_reset_v1',
  'session_worktree_restore_v1',
  'session_worktree_branch_v1',
  'session_worktree_handoff_v1',
  'session_move_v1',
  'session_move_worktree_v1',
  'workspace_qualified_acp',
  'client_mcp_over_ws',
  'cdp_tunnel_over_ws',
  'browser_automation_mcp',
  'voice_transcribe',
  'realtime_voice',
  'realtime_voice_web',
  'web_terminal',
  'session_search_stream',
  'session_automatic_memory_opt_out',
  'session_external_records',
  'scheduled_task_webhooks',
] as const;

interface FakeBridgeOpts {
  /**
   * #4282 fold-in 1 (gpt-5.5 C2): tests that exercise workspace
   * mutation routes with `X-Qwen-Client-Id` set need the fakeBridge
   * to advertise those ids as "known", or the new client-id
   * validator returns 400. Defaults to an empty set.
   */
  knownClientIds?: Iterable<string>;
  /**
   * Drives the `POST /session/:id/mid-turn-message` route. Default accepts.
   * Throw (e.g. `SessionNotFoundError`) to exercise the error branch.
   */
  enqueueMidTurnImpl?: (
    sessionId: string,
    message: string,
    context?: BridgeClientRequestContext,
    messageId?: string,
    options?: Parameters<AcpSessionBridge['enqueueMidTurnMessage']>[4],
  ) => { accepted: boolean; messageId?: string };
  removeMidTurnImpl?: (
    sessionId: string,
    messageId: string,
    context?: BridgeClientRequestContext,
  ) => { removed: boolean };
  sendMidTurnNowImpl?: (sessionId: string) => { requested: boolean };
  /** Drives `GET /session/:id/mid-turn-messages`. Default: empty snapshot. */
  getMidTurnMessagesImpl?: (sessionId: string) => {
    messages: Array<{
      messageId: string;
      text: string;
    }>;
    settledMessageIds: string[];
    promotedMessageIds: string[];
  };
  getPendingPromptsImpl?: (sessionId: string) => ReadonlyArray<{
    promptId: string;
    text: string;
    queuedAt: number;
    state: 'queued' | 'running';
    originatorClientId?: string;
  }>;
  removePendingPromptImpl?: (
    sessionId: string,
    promptId: string,
  ) => { removed: boolean };
  getSessionTurnStatusImpl?: (
    sessionId: string,
    context: BridgeClientRequestContext | undefined,
    promptId: string | undefined,
  ) => Promise<BridgeTurnStatus | undefined>;
  spawnImpl?: (req: BridgeSpawnRequest) => Promise<BridgeSession>;
  changeSessionCwdImpl?: (
    sessionId: string,
    req: Parameters<AcpSessionBridge['changeSessionCwd']>[1],
  ) => Promise<{
    sessionId: string;
    previousCwd: string;
    newCwd: string;
    warnings: string[];
  }>;
  fireDeferredRestoreAskUserQuestionPromptImpl?: (
    sessionId: string,
    clientId: string | undefined,
  ) => boolean;
  discardDeferredRestoreAskUserQuestionPromptImpl?: (
    sessionId: string,
    clientId: string | undefined,
  ) => void;
  killImpl?: (
    sessionId: string,
    opts?: { requireZeroAttaches?: boolean },
  ) => Promise<boolean>;
  loadImpl?: (
    req: BridgeRestoreSessionRequest,
  ) => Promise<BridgeRestoredSession>;
  resumeImpl?: (
    req: BridgeRestoreSessionRequest,
  ) => Promise<BridgeRestoredSession>;
  promptImpl?: (
    sessionId: string,
    req: BridgePromptRequest,
    signal?: AbortSignal,
    context?: BridgeClientRequestContext,
  ) => Promise<PromptResponse> | PromptResponse;
  cancelImpl?: (
    sessionId: string,
    req?: CancelNotification,
    context?: BridgeClientRequestContext,
  ) => Promise<void>;
  getSessionLastEventIdImpl?: (sessionId: string) => number;
  getSessionEventEpochImpl?: (sessionId: string) => string;
  subscribeImpl?: (
    sessionId: string,
    opts?: SubscribeOptions,
  ) => AsyncIterable<BridgeEvent>;
  respondImpl?: (
    requestId: string,
    response: RequestPermissionResponse,
    context?: BridgeClientRequestContext,
  ) => boolean;
  sessionRespondImpl?: (
    sessionId: string,
    requestId: string,
    response: RequestPermissionResponse,
    context?: BridgeClientRequestContext,
  ) => boolean;
  listImpl?: (workspaceCwd: string) => BridgeSessionSummary[];
  summaryImpl?: (sessionId: string) => BridgeSessionSummary;
  getSessionArtifactsImpl?: AcpSessionBridge['getSessionArtifacts'];
  addSessionArtifactImpl?: AcpSessionBridge['addSessionArtifact'];
  removeSessionArtifactImpl?: AcpSessionBridge['removeSessionArtifact'];
  workspaceMcpImpl?: () => Promise<ServeWorkspaceMcpStatus>;
  workspaceMcpToolsImpl?: (
    serverName: string,
  ) => Promise<ServeWorkspaceMcpToolsStatus>;
  workspaceMcpResourcesImpl?: (
    serverName: string,
  ) => Promise<ServeWorkspaceMcpResourcesStatus>;
  initializeWorkspaceMcpImpl?: () => Promise<{ accepted: boolean }>;
  reloadWorkspaceMcpImpl?: () => Promise<{ accepted: boolean }>;
  workspaceSkillsImpl?: () => Promise<ServeWorkspaceSkillsStatus>;
  workspaceToolsImpl?: () => Promise<ServeWorkspaceToolsStatus>;
  workspaceProvidersImpl?: () => Promise<ServeWorkspaceProvidersStatus>;
  workspaceEnvImpl?: () => Promise<ServeWorkspaceEnvStatus>;
  workspacePreflightImpl?: () => Promise<ServeWorkspacePreflightStatus>;
  workspaceHooksImpl?: (options?: {
    includeHealth?: boolean;
  }) => Promise<ServeWorkspaceHooksStatus>;
  workspaceExtensionsImpl?: () => Promise<ServeWorkspaceExtensionsStatus>;
  sessionContextImpl?: (
    sessionId: string,
  ) => Promise<ServeSessionContextStatus>;
  sessionContextUsageImpl?: (
    sessionId: string,
    opts?: { detail?: boolean },
  ) => Promise<ServeSessionContextUsageStatus>;
  sessionSupportedCommandsImpl?: (
    sessionId: string,
  ) => Promise<ServeSessionSupportedCommandsStatus>;
  sessionStatsImpl?: (sessionId: string) => Promise<ServeSessionStatsStatus>;
  sessionTasksImpl?: (
    sessionId: string,
    opts?: { includeWorkflows?: boolean },
  ) => Promise<ServeSessionTasksStatus>;
  sessionAgentsImpl?: (sessionId: string) => Promise<ServeSessionAgentsStatus>;
  sessionAgentTraceImpl?: (
    sessionId: string,
    rootAgentId?: string,
  ) => Promise<ServeSessionAgentTrace>;
  sessionLspImpl?: (sessionId: string) => Promise<ServeSessionLspStatus>;
  sessionResourcesImpl?: (
    sessionId: string,
  ) => Promise<ServeSessionResourcesStatus>;
  sessionSavedWorkflowImpl?: AcpSessionBridge['getSessionSavedWorkflow'];
  sessionTranscriptImpl?: AcpSessionBridge['getSessionTranscriptPage'];
  flushSessionTranscriptImpl?: (sessionId: string) => Promise<void>;
  sessionTurnIndexImpl?: AcpSessionBridge['getSessionTurnIndexPage'];
  cancelSessionTaskImpl?: (
    sessionId: string,
    taskId: string,
    taskKind: Parameters<AcpSessionBridge['cancelSessionTask']>[2],
    context?: BridgeClientRequestContext,
    source?: Parameters<AcpSessionBridge['cancelSessionTask']>[4],
  ) => Promise<{ cancelled: boolean }>;
  controlSessionWorkflowTaskImpl?: (
    sessionId: string,
    taskId: string,
    action:
      | 'pause'
      | 'resume'
      | 'retry'
      | 'rerun'
      | 'delete-history'
      | 'run-saved'
      | 'run-saved-with-budget'
      | 'run-script',
    context?: BridgeClientRequestContext,
    input?: ServeWorkflowActionInput,
  ) => Promise<{ changed: boolean; status?: string; taskId?: string }>;
  clearSessionGoalImpl?: (
    sessionId: string,
  ) => Promise<{ cleared: boolean; condition?: string }>;
  controlSessionGoalImpl?: (
    sessionId: string,
    request: GoalControlRequest,
    context?: BridgeClientRequestContext,
  ) => Promise<{ snapshot: GoalSnapshotV2 }>;
  getSessionGoalImpl?: AcpSessionBridge['getSessionGoal'];
  continueSessionImpl?: (sessionId: string) => Promise<{
    accepted: boolean;
    interruption: 'none' | 'interrupted_prompt' | 'interrupted_turn';
    promptId?: string;
    lastEventId?: number;
    eventEpoch?: string;
  }>;
  sessionHooksImpl?: (sessionId: string) => Promise<ServeSessionHooksStatus>;
  setModelImpl?: (
    sessionId: string,
    req: SetSessionModelRequest,
    context?: BridgeClientRequestContext,
  ) => Promise<SetSessionModelResponse>;
  setConfigOptionImpl?: AcpSessionBridge['setSessionConfigOption'];
  setLanguageImpl?: (
    sessionId: string,
    params: { language: string; syncOutputLanguage: boolean },
    context?: BridgeClientRequestContext,
  ) => Promise<{
    language: string;
    outputLanguage: string | null;
    refreshed: boolean;
  }>;
  setApprovalModeImpl?: (
    sessionId: string,
    mode: ApprovalMode,
    opts: { persist: boolean },
    context?: BridgeClientRequestContext,
  ) => Promise<{
    sessionId: string;
    mode: ApprovalMode;
    previous: ApprovalMode;
    persisted: boolean;
  }>;
  generateSessionRecapImpl?: (
    sessionId: string,
    context?: BridgeClientRequestContext,
  ) => Promise<{ sessionId: string; recap: string | null }>;
  askSessionModRowImpl?: AcpSessionBridge['askSessionModRow'];
  generateSessionContentImpl?: NonNullable<
    AcpSessionBridge['generateSessionContent']
  >;
  generateSessionBtwImpl?: (
    sessionId: string,
    question: string,
    signal?: AbortSignal,
    context?: BridgeClientRequestContext,
  ) => Promise<{ sessionId: string; answer: string | null }>;
  launchSessionForkAgentImpl?: (
    sessionId: string,
    directive: string,
    context?: BridgeClientRequestContext,
  ) => Promise<{ sessionId: string; description: string; launched: boolean }>;
  setToolEnabledImpl?: (
    toolName: string,
    enabled: boolean,
    originatorClientId: string | undefined,
  ) => Promise<{ toolName: string; enabled: boolean }>;
  initWorkspaceImpl?: (
    initOpts: { force?: boolean },
    originatorClientId: string | undefined,
  ) => Promise<{ path: string; action: 'created' | 'overwrote' | 'noop' }>;
  restartMcpServerImpl?: (
    serverName: string,
    originatorClientId: string | undefined,
    opts?: { entryIndex?: number },
  ) => Promise<
    | { serverName: string; restarted: true; durationMs: number }
    | {
        serverName: string;
        restarted: false;
        skipped: true;
        reason:
          | 'in_flight'
          | 'disabled'
          | 'budget_would_exceed'
          | 'authentication_required';
      }
  >;
  addRuntimeMcpServerImpl?: (
    name: string,
    config: Record<string, unknown>,
    originatorClientId?: string,
  ) => Promise<
    | {
        name: string;
        transport: string;
        replaced: boolean;
        shadowedSettings: boolean;
        toolCount: number;
        originatorClientId: string;
      }
    | {
        name: string;
        skipped: true;
        reason: 'budget_warning_only' | 'runtime_name_conflict';
      }
  >;
  removeRuntimeMcpServerImpl?: (
    name: string,
    originatorClientId?: string,
  ) => Promise<
    | {
        name: string;
        removed: true;
        wasShadowingSettings: boolean;
        originatorClientId: string;
      }
    | { name: string; skipped: true; reason: 'not_present' }
  >;
  closeImpl?: (
    sessionId: string,
    context?: BridgeClientRequestContext,
    closeOpts?: FakeCloseSessionOpts,
  ) => Promise<void>;
  updateMetadataImpl?: (
    sessionId: string,
    metadata: SessionMetadataUpdate,
    context?: BridgeClientRequestContext,
  ) => SessionMetadataUpdate;
  heartbeatImpl?: (
    sessionId: string,
    context?: BridgeClientRequestContext,
  ) => BridgeHeartbeatResult;
  heartbeatStateImpl?: (sessionId: string) => BridgeHeartbeatState | undefined;
  shellImpl?: (
    sessionId: string,
    command: string,
    signal?: AbortSignal,
    context?: BridgeClientRequestContext,
  ) => Promise<{
    exitCode: number | null;
    output: string;
    aborted: boolean;
    timedOut: boolean;
  }>;
  workspaceMemoryRememberImpl?: (request: {
    content: string;
    contextMode: 'workspace' | 'clean';
  }) => Promise<{
    summary?: string;
    filesTouched: string[];
    touchedScopes: Array<'user' | 'project'>;
  }>;
  workspaceMemoryForgetImpl?: (request: { query: string }) => Promise<{
    summary?: string;
    removedEntries: Array<{
      topic: 'user' | 'feedback' | 'project' | 'reference';
      summary: string;
      filePath: string;
    }>;
    touchedTopics: Array<'user' | 'feedback' | 'project' | 'reference'>;
    touchedScopes: Array<'user' | 'project'>;
  }>;
  workspaceMemoryDreamImpl?: () => Promise<{
    summary?: string;
    touchedTopics: Array<'user' | 'feedback' | 'project' | 'reference'>;
    dedupedEntries: number;
  }>;
  daemonStatusSnapshotImpl?: () => BridgeDaemonStatusSnapshot;
}

interface FakeCloseSessionOpts {
  reason?: string;
  requireAgentClose?: boolean;
  forDeletion?: boolean;
  requireIdle?: boolean;
}

interface FakeBridge extends AcpSessionBridge {
  readonly liveScreenContextHandler: Parameters<
    NonNullable<AcpSessionBridge['setLiveScreenContextCaptureHandler']>
  >[0];
  readonly liveTaskToolRequestHandler: Parameters<
    NonNullable<AcpSessionBridge['setLiveTaskToolRequestHandler']>
  >[0];
  readonly liveSpeakToUserHandler: Parameters<
    NonNullable<AcpSessionBridge['setLiveSpeakToUserHandler']>
  >[0];
  calls: BridgeSpawnRequest[];
  getSessionTurnStatusCalls: Array<{ sessionId: string; promptId?: string }>;
  loadCalls: BridgeRestoreSessionRequest[];
  resumeCalls: BridgeRestoreSessionRequest[];
  promptCalls: Array<{
    sessionId: string;
    req: BridgePromptRequest;
    signal?: AbortSignal;
    context?: BridgeClientRequestContext;
  }>;
  cancelCalls: Array<{
    sessionId: string;
    req?: CancelNotification;
    context?: BridgeClientRequestContext;
  }>;
  killCalls: Array<{
    sessionId: string;
    opts?: { requireZeroAttaches?: boolean };
  }>;
  detachCalls: Array<{ sessionId: string; clientId?: string }>;
  changeSessionCwdCalls: Array<{
    sessionId: string;
    path: string;
    allowedRoots?: string[];
  }>;
  setSessionWorktreeCalls: Array<{
    sessionId: string;
    worktree: { slug: string; path: string; branch: string };
  }>;
  fireDeferredRestoreAskUserQuestionPromptCalls: Array<{
    sessionId: string;
    clientId: string | undefined;
  }>;
  discardDeferredRestoreAskUserQuestionPromptCalls: Array<{
    sessionId: string;
    clientId: string | undefined;
  }>;
  enqueueMidTurnCalls: Array<{
    sessionId: string;
    message: string;
    context?: BridgeClientRequestContext;
    messageId?: string;
    options?: Parameters<AcpSessionBridge['enqueueMidTurnMessage']>[4];
  }>;
  removeMidTurnCalls: Array<{
    sessionId: string;
    messageId: string;
    context?: BridgeClientRequestContext;
  }>;
  sendMidTurnNowCalls: Array<{
    sessionId: string;
    context?: BridgeClientRequestContext;
  }>;
  getMidTurnMessagesCalls: Array<{
    sessionId: string;
    context?: BridgeClientRequestContext;
  }>;
  permissionVotes: Array<{
    requestId: string;
    response: RequestPermissionResponse;
    context?: BridgeClientRequestContext;
  }>;
  sessionPermissionVotes: Array<{
    sessionId: string;
    requestId: string;
    response: RequestPermissionResponse;
    context?: BridgeClientRequestContext;
  }>;
  listCalls: string[];
  summaryCalls: string[];
  sessionArtifactsCalls: Array<{
    sessionId: string;
    context?: BridgeClientRequestContext;
  }>;
  sessionAttachmentListCalls: string[];
  addSessionArtifactCalls: Array<{
    sessionId: string;
    artifact: Parameters<AcpSessionBridge['addSessionArtifact']>[1];
    context?: BridgeClientRequestContext;
  }>;
  removeSessionArtifactCalls: Array<{
    sessionId: string;
    artifactId: string;
    context?: BridgeClientRequestContext;
  }>;
  workspaceMcpCalls: number;
  workspaceMcpToolsCalls: string[];
  workspaceMcpResourcesCalls: string[];
  workspaceMcpInitializeCalls: number;
  workspaceMcpReloadCalls: number;
  workspaceMcpReloadOptions: Array<
    | {
        forceReconnectAll?: boolean;
        forceReconnectWhich?: string[];
      }
    | undefined
  >;
  workspaceSkillsCalls: number;
  workspaceToolsCalls: number;
  workspaceProvidersCalls: number;
  workspaceEnvCalls: number;
  workspacePreflightCalls: number;
  workspaceHooksCalls: number;
  workspaceExtensionsCalls: number;
  extensionEvents: Array<{
    refreshed: number;
    failed: number;
    status?:
      | 'installed'
      | 'enabled'
      | 'disabled'
      | 'updated'
      | 'uninstalled'
      | 'failed';
    source?: string;
    name?: string;
    version?: string;
    error?: string;
  }>;
  sessionContextCalls: string[];
  sessionContextUsageCalls: string[];
  sessionSupportedCommandsCalls: string[];
  sessionStatsCalls: string[];
  sessionTasksCalls: string[];
  sessionAgentsCalls: string[];
  sessionAgentTraceCalls: Array<{
    sessionId: string;
    rootAgentId?: string;
  }>;
  sessionTasksOptions: Array<{ includeWorkflows?: boolean } | undefined>;
  sessionLspCalls: string[];
  sessionResourcesCalls: string[];
  sessionSavedWorkflowCalls: Array<{ sessionId: string; name: string }>;
  sessionTranscriptCalls: Array<
    Parameters<AcpSessionBridge['getSessionTranscriptPage']>[0]
  >;
  flushSessionTranscriptCalls: string[];
  sessionTurnIndexCalls: Array<
    Parameters<AcpSessionBridge['getSessionTurnIndexPage']>[0]
  >;
  cancelSessionTaskCalls: Array<{
    sessionId: string;
    taskId: string;
    taskKind: Parameters<AcpSessionBridge['cancelSessionTask']>[2];
    context?: BridgeClientRequestContext;
    source?: Parameters<AcpSessionBridge['cancelSessionTask']>[4];
  }>;
  controlSessionWorkflowTaskCalls: Array<{
    sessionId: string;
    taskId: string;
    action:
      | 'pause'
      | 'resume'
      | 'retry'
      | 'rerun'
      | 'delete-history'
      | 'run-saved'
      | 'run-saved-with-budget'
      | 'run-script';
    context?: BridgeClientRequestContext;
    input?: ServeWorkflowActionInput;
  }>;
  clearSessionGoalCalls: string[];
  controlSessionGoalCalls: Array<{
    sessionId: string;
    request: GoalControlRequest;
    context?: BridgeClientRequestContext;
  }>;
  continueSessionCalls: string[];
  continueSessionContexts: Array<BridgeClientRequestContext | undefined>;
  sessionHooksCalls: string[];
  setModelCalls: Array<{
    sessionId: string;
    req: SetSessionModelRequest;
    context?: BridgeClientRequestContext;
  }>;
  feedbackCalls: Array<{
    sessionId: string;
    req: Parameters<AcpSessionBridge['rateSessionTurn']>[1];
    context?: BridgeClientRequestContext;
  }>;
  setConfigOptionCalls: Array<{
    sessionId: string;
    req: Parameters<AcpSessionBridge['setSessionConfigOption']>[1];
    context?: BridgeClientRequestContext;
  }>;
  setLanguageCalls: Array<{
    sessionId: string;
    params: { language: string; syncOutputLanguage: boolean };
    context?: BridgeClientRequestContext;
  }>;
  setApprovalModeCalls: Array<{
    sessionId: string;
    mode: ApprovalMode;
    opts: { persist: boolean };
    context?: BridgeClientRequestContext;
  }>;
  shellCalls: Array<{
    sessionId: string;
    command: string;
    signal?: AbortSignal;
    context?: BridgeClientRequestContext;
  }>;
  generateSessionRecapCalls: Array<{
    sessionId: string;
    context?: BridgeClientRequestContext;
  }>;
  askSessionModRowCalls: Array<{
    sessionId: string;
    row: { component: string; props: Record<string, unknown> };
    context?: BridgeClientRequestContext;
  }>;
  generateSessionContentCalls: Array<{
    sessionId: string;
    prompt: string;
    context?: BridgeClientRequestContext;
  }>;
  generateSessionBtwCalls: Array<{
    sessionId: string;
    question: string;
    signal?: AbortSignal;
    context?: BridgeClientRequestContext;
  }>;
  forkCalls: Array<{
    sessionId: string;
    directive: string;
    context?: BridgeClientRequestContext;
  }>;
  workspaceMemoryRememberCalls: Array<{
    content: string;
    contextMode: 'workspace' | 'clean';
  }>;
  workspaceMemoryForgetCalls: Array<{ query: string }>;
  workspaceMemoryDreamCalls: number;
  setToolEnabledCalls: Array<{
    toolName: string;
    enabled: boolean;
    originatorClientId?: string;
  }>;
  initWorkspaceCalls: Array<{
    initOpts: { force?: boolean };
    originatorClientId?: string;
  }>;
  restartMcpServerCalls: Array<{
    serverName: string;
    originatorClientId?: string;
    opts?: { entryIndex?: number };
  }>;
  addRuntimeMcpServerCalls: Array<{
    name: string;
    config: Record<string, unknown>;
    originatorClientId: string | undefined;
  }>;
  removeRuntimeMcpServerCalls: Array<{
    name: string;
    originatorClientId: string | undefined;
  }>;
  closeCalls: Array<{
    sessionId: string;
    context?: BridgeClientRequestContext;
    closeOpts?: FakeCloseSessionOpts;
  }>;
  updateMetadataCalls: Array<{
    sessionId: string;
    metadata: SessionMetadataUpdate;
    context?: BridgeClientRequestContext;
  }>;
  seedSessionPrsCalls: Array<{
    sessionId: string;
    prs: Array<{ number: number; url: string }>;
  }>;
  setSessionPrsCalls: Array<{
    sessionId: string;
    prs: Array<{ number: number; url: string }>;
  }>;
  heartbeatCalls: Array<{
    sessionId: string;
    context?: BridgeClientRequestContext;
  }>;
  heartbeatStateCalls: string[];
  shutdownCalls: number;
}

function fakeBridge(opts: FakeBridgeOpts = {}): FakeBridge {
  const calls: BridgeSpawnRequest[] = [];
  const loadCalls: BridgeRestoreSessionRequest[] = [];
  const resumeCalls: BridgeRestoreSessionRequest[] = [];
  const promptCalls: FakeBridge['promptCalls'] = [];
  const cancelCalls: FakeBridge['cancelCalls'] = [];
  const killCalls: Array<{
    sessionId: string;
    opts?: { requireZeroAttaches?: boolean };
  }> = [];
  const detachCalls: FakeBridge['detachCalls'] = [];
  let catalogRevision = 0;
  const catalogGeneration = `server-fake-catalog-gen-${Math.random()
    .toString(36)
    .slice(2)}`;
  const changeSessionCwdCalls: FakeBridge['changeSessionCwdCalls'] = [];
  const sessionCwds = new Map<string, string>();
  const setSessionWorktreeCalls: Array<{
    sessionId: string;
    worktree: { slug: string; path: string; branch: string };
  }> = [];
  const fireDeferredRestoreAskUserQuestionPromptCalls: Array<{
    sessionId: string;
    clientId: string | undefined;
  }> = [];
  const discardDeferredRestoreAskUserQuestionPromptCalls: Array<{
    sessionId: string;
    clientId: string | undefined;
  }> = [];
  const enqueueMidTurnCalls: FakeBridge['enqueueMidTurnCalls'] = [];
  const sessionAttachments = new Map<
    string,
    { data: Buffer; mimeType: string }
  >();
  const enqueueMidTurnImpl =
    opts.enqueueMidTurnImpl ??
    (() => ({ accepted: true, messageId: 'mid-default' }));
  const removeMidTurnCalls: FakeBridge['removeMidTurnCalls'] = [];
  const removeMidTurnImpl =
    opts.removeMidTurnImpl ?? (() => ({ removed: true }));
  const sendMidTurnNowCalls: FakeBridge['sendMidTurnNowCalls'] = [];
  const sendMidTurnNowImpl =
    opts.sendMidTurnNowImpl ?? (() => ({ requested: true }));
  const getMidTurnMessagesCalls: FakeBridge['getMidTurnMessagesCalls'] = [];
  const getMidTurnMessagesImpl =
    opts.getMidTurnMessagesImpl ??
    (() => ({
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: [],
    }));
  const getPendingPromptsCalls: string[] = [];
  const getPendingPromptsImpl = opts.getPendingPromptsImpl ?? (() => []);
  const removePendingPromptCalls: Array<{
    sessionId: string;
    promptId: string;
  }> = [];
  const removePendingPromptImpl =
    opts.removePendingPromptImpl ?? (() => ({ removed: true }));
  const getSessionTurnStatusCalls: Array<{
    sessionId: string;
    promptId?: string;
  }> = [];
  const getSessionTurnStatusImpl =
    opts.getSessionTurnStatusImpl ?? (async () => undefined);
  const permissionVotes: FakeBridge['permissionVotes'] = [];
  const sessionPermissionVotes: FakeBridge['sessionPermissionVotes'] = [];
  const listCalls: string[] = [];
  const summaryCalls: string[] = [];
  const sessionArtifactsCalls: FakeBridge['sessionArtifactsCalls'] = [];
  const sessionAttachmentListCalls: string[] = [];
  const addSessionArtifactCalls: FakeBridge['addSessionArtifactCalls'] = [];
  const removeSessionArtifactCalls: FakeBridge['removeSessionArtifactCalls'] =
    [];
  let workspaceMcpCalls = 0;
  const workspaceMcpToolsCalls: string[] = [];
  const workspaceMcpResourcesCalls: string[] = [];
  let workspaceMcpInitializeCalls = 0;
  let workspaceMcpReloadCalls = 0;
  const workspaceMcpReloadOptions: FakeBridge['workspaceMcpReloadOptions'] = [];
  let workspaceSkillsCalls = 0;
  let workspaceToolsCalls = 0;
  let workspaceProvidersCalls = 0;
  let workspaceEnvCalls = 0;
  let workspacePreflightCalls = 0;
  let workspaceHooksCalls = 0;
  let workspaceExtensionsCalls = 0;
  const extensionEvents: FakeBridge['extensionEvents'] = [];
  const sessionContextCalls: string[] = [];
  const sessionSupportedCommandsCalls: string[] = [];
  const sessionStatsCalls: string[] = [];
  const sessionTasksCalls: string[] = [];
  const sessionAgentsCalls: string[] = [];
  const sessionAgentTraceCalls: Array<{
    sessionId: string;
    rootAgentId?: string;
  }> = [];
  const sessionTasksOptions: Array<{ includeWorkflows?: boolean } | undefined> =
    [];
  const sessionLspCalls: string[] = [];
  const sessionResourcesCalls: string[] = [];
  const sessionSavedWorkflowCalls: FakeBridge['sessionSavedWorkflowCalls'] = [];
  const sessionTranscriptCalls: FakeBridge['sessionTranscriptCalls'] = [];
  const flushSessionTranscriptCalls: string[] = [];
  const sessionTurnIndexCalls: FakeBridge['sessionTurnIndexCalls'] = [];
  const cancelSessionTaskCalls: FakeBridge['cancelSessionTaskCalls'] = [];
  const controlSessionWorkflowTaskCalls: FakeBridge['controlSessionWorkflowTaskCalls'] =
    [];
  const clearSessionGoalCalls: string[] = [];
  const controlSessionGoalCalls: FakeBridge['controlSessionGoalCalls'] = [];
  const continueSessionCalls: string[] = [];
  const continueSessionContexts: Array<BridgeClientRequestContext | undefined> =
    [];
  const sessionHooksCalls: string[] = [];
  const setModelCalls: FakeBridge['setModelCalls'] = [];
  const feedbackCalls: FakeBridge['feedbackCalls'] = [];
  const setConfigOptionCalls: FakeBridge['setConfigOptionCalls'] = [];
  const workspaceMemoryRememberCalls: FakeBridge['workspaceMemoryRememberCalls'] =
    [];
  const workspaceMemoryForgetCalls: FakeBridge['workspaceMemoryForgetCalls'] =
    [];
  let workspaceMemoryDreamCalls = 0;
  const closeCalls: FakeBridge['closeCalls'] = [];
  const updateMetadataCalls: FakeBridge['updateMetadataCalls'] = [];
  const seedSessionPrsCalls: FakeBridge['seedSessionPrsCalls'] = [];
  const setSessionPrsCalls: FakeBridge['setSessionPrsCalls'] = [];
  const heartbeatCalls: FakeBridge['heartbeatCalls'] = [];
  const heartbeatStateCalls: string[] = [];
  let shutdownCalls = 0;
  let liveScreenContextHandler: Parameters<
    NonNullable<AcpSessionBridge['setLiveScreenContextCaptureHandler']>
  >[0];
  let liveTaskToolRequestHandler: Parameters<
    NonNullable<AcpSessionBridge['setLiveTaskToolRequestHandler']>
  >[0];
  let liveSpeakToUserHandler: Parameters<
    NonNullable<AcpSessionBridge['setLiveSpeakToUserHandler']>
  >[0];
  const spawnImpl =
    opts.spawnImpl ??
    (async (req) => ({
      sessionId: req.sessionId ?? `fake-${calls.length}`,
      workspaceCwd: req.workspaceCwd,
      attached: false,
      clientId: `client-${calls.length}`,
      ...(req.worktree ? { worktree: req.worktree } : {}),
    }));
  const loadImpl =
    opts.loadImpl ??
    (async (req) => ({
      sessionId: req.sessionId,
      workspaceCwd: req.workspaceCwd,
      attached: false,
      clientId: req.clientId ?? 'client-load',
      state: {},
      hasActivePrompt: false,
    }));
  const resumeImpl =
    opts.resumeImpl ??
    (async (req) => ({
      sessionId: req.sessionId,
      workspaceCwd: req.workspaceCwd,
      attached: false,
      clientId: req.clientId ?? 'client-resume',
      state: {},
      hasActivePrompt: false,
    }));
  const promptImpl =
    opts.promptImpl ?? (async () => ({ stopReason: 'end_turn' }));
  const workspaceMemoryRememberImpl =
    opts.workspaceMemoryRememberImpl ??
    (async () => ({
      summary: 'remembered',
      filesTouched: [],
      touchedScopes: [],
    }));
  const workspaceMemoryForgetImpl =
    opts.workspaceMemoryForgetImpl ??
    (async () => ({
      summary: 'forgot',
      removedEntries: [],
      touchedTopics: [],
      touchedScopes: [],
    }));
  const workspaceMemoryDreamImpl =
    opts.workspaceMemoryDreamImpl ??
    (async () => ({
      summary: 'dreamed',
      touchedTopics: [],
      dedupedEntries: 0,
    }));
  const cancelImpl = opts.cancelImpl ?? (async () => {});
  const respondImpl = opts.respondImpl ?? (() => true);
  const sessionRespondImpl = opts.sessionRespondImpl ?? (() => true);
  const listImpl = opts.listImpl ?? (() => []);
  const summaryImpl =
    opts.summaryImpl ??
    ((sessionId: string): BridgeSessionSummary => {
      throw new SessionNotFoundError(sessionId);
    });
  const getSessionArtifactsImpl =
    opts.getSessionArtifactsImpl ??
    (async (sessionId: string) => ({
      v: 1 as const,
      sessionId,
      artifacts: [],
      generatedAt: '2026-01-01T00:00:00.000Z',
      limits: { maxArtifacts: 200 },
    }));
  const addSessionArtifactImpl =
    opts.addSessionArtifactImpl ??
    (async (sessionId, artifact, context) => ({
      v: 1 as const,
      sessionId,
      changes: [
        {
          action: 'created' as const,
          artifactId: 'artifact-1',
          artifact: {
            id: 'artifact-1',
            kind: artifact.kind ?? 'link',
            storage: artifact.workspacePath ? 'workspace' : 'external_url',
            source: 'client' as const,
            status: 'available' as const,
            title: artifact.title,
            ...(artifact.url ? { url: artifact.url } : {}),
            ...(artifact.workspacePath
              ? { workspacePath: artifact.workspacePath }
              : {}),
            retention: artifact.retention ?? 'ephemeral',
            clientRetained: true,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            ...(context?.clientId ? { clientId: context.clientId } : {}),
          },
        },
      ],
    }));
  const removeSessionArtifactImpl =
    opts.removeSessionArtifactImpl ??
    ((sessionId, artifactId) => ({
      v: 1 as const,
      sessionId,
      changes:
        artifactId === 'missing'
          ? []
          : [
              {
                action: 'removed' as const,
                artifactId,
                reason: 'explicit' as const,
              },
            ],
    }));
  const workspaceMcpImpl =
    opts.workspaceMcpImpl ??
    (async () => ({
      v: 1 as const,
      workspaceCwd: WS_BOUND,
      initialized: false,
      discoveryState: 'not_started' as const,
      servers: [],
    }));
  const workspaceSkillsImpl =
    opts.workspaceSkillsImpl ??
    (async () => ({
      v: 1 as const,
      workspaceCwd: WS_BOUND,
      initialized: false,
      skills: [],
    }));
  const workspaceToolsImpl =
    opts.workspaceToolsImpl ??
    (async () => ({
      v: 1 as const,
      workspaceCwd: WS_BOUND,
      initialized: true,
      acpChannelLive: false,
      tools: [],
    }));
  const workspaceMcpToolsImpl =
    opts.workspaceMcpToolsImpl ??
    (async (serverName: string) => ({
      v: 1 as const,
      workspaceCwd: WS_BOUND,
      serverName,
      initialized: true,
      acpChannelLive: false,
      tools: [],
    }));
  const workspaceMcpResourcesImpl =
    opts.workspaceMcpResourcesImpl ??
    (async (serverName: string) => ({
      v: 1 as const,
      workspaceCwd: WS_BOUND,
      serverName,
      initialized: true,
      acpChannelLive: false,
      resources: [],
    }));
  const initializeWorkspaceMcpImpl =
    opts.initializeWorkspaceMcpImpl ?? (async () => ({ accepted: true }));
  const reloadWorkspaceMcpImpl =
    opts.reloadWorkspaceMcpImpl ?? (async () => ({ accepted: true }));
  const workspaceProvidersImpl =
    opts.workspaceProvidersImpl ??
    (async () => ({
      v: 1 as const,
      workspaceCwd: WS_BOUND,
      initialized: false,
      providers: [],
    }));
  const workspaceEnvImpl =
    opts.workspaceEnvImpl ??
    (async () => ({
      v: 1 as const,
      workspaceCwd: WS_BOUND,
      initialized: true as const,
      acpChannelLive: false,
      cells: [],
    }));
  const workspacePreflightImpl =
    opts.workspacePreflightImpl ??
    (async () => ({
      v: 1 as const,
      workspaceCwd: WS_BOUND,
      initialized: true as const,
      acpChannelLive: false,
      cells: [],
    }));
  const workspaceHooksImpl =
    opts.workspaceHooksImpl ??
    (async () => ({
      v: 1 as const,
      workspaceCwd: WS_BOUND,
      initialized: true,
      disabled: false,
      hooks: [],
      events: {},
    }));
  const workspaceExtensionsImpl =
    opts.workspaceExtensionsImpl ??
    (async () => ({
      v: 1 as const,
      workspaceCwd: WS_BOUND,
      initialized: true,
      extensions: [],
    }));
  const sessionContextImpl =
    opts.sessionContextImpl ??
    (async (sessionId) => ({
      v: 1 as const,
      sessionId,
      workspaceCwd: WS_BOUND,
      state: {},
    }));
  const sessionContextUsageImpl =
    opts.sessionContextUsageImpl ??
    (async (sessionId) => ({
      v: 1 as const,
      sessionId,
      workspaceCwd: WS_BOUND,
      usage: {
        modelName: 'test-model',
        totalTokens: 1000,
        contextWindowSize: 200000,
        breakdown: {
          systemPrompt: 500,
          builtinTools: 100,
          mcpTools: 50,
          memoryFiles: 50,
          skills: 100,
          messages: 150,
          freeSpace: 199000,
          autocompactBuffer: 50,
        },
        builtinTools: [],
        mcpTools: [],
        memoryFiles: [],
        skills: [],
      },
      formattedText: 'Context usage: 1000/200000 tokens',
    }));
  const sessionContextUsageCalls: string[] = [];
  const sessionSupportedCommandsImpl =
    opts.sessionSupportedCommandsImpl ??
    (async (sessionId) => ({
      v: 1 as const,
      sessionId,
      availableCommands: [],
      availableSkills: [],
    }));
  const sessionStatsImpl =
    opts.sessionStatsImpl ??
    (async (sessionId) => ({
      v: 1 as const,
      sessionId,
      workspaceCwd: WS_BOUND,
      sessionStartTimeMs: 1_700_000_000_000,
      durationMs: 0,
      promptCount: 0,
      models: {},
      sources: [],
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        byName: {},
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
      skills: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        byName: {},
      },
    }));
  const sessionTasksImpl =
    opts.sessionTasksImpl ??
    (async (sessionId) => ({
      v: 1 as const,
      sessionId,
      now: 1_700_000_000_000,
      tasks: [],
    }));
  const sessionAgentsImpl =
    opts.sessionAgentsImpl ??
    (async (sessionId) => ({
      v: 1 as const,
      sessionId,
      now: 1_700_000_000_000,
      tasks: [],
    }));
  const sessionAgentTraceImpl =
    opts.sessionAgentTraceImpl ??
    (async (sessionId) => ({
      v: 1 as const,
      sessionId,
      nodes: [],
      rootAgentIds: [],
      warnings: [],
    }));
  const sessionSavedWorkflowImpl: AcpSessionBridge['getSessionSavedWorkflow'] =
    opts.sessionSavedWorkflowImpl ??
    (async (sessionId, name) => ({
      v: 1 as const,
      sessionId,
      name,
      workflow: {
        v: 1 as const,
        sessionId,
        name,
        source: 'project' as const,
        scriptPath: `${WS_BOUND}/.qwen/workflows/${name}.js`,
        script: `export const meta = { name: '${name}', description: 'd' }`,
        meta: { name, description: 'd' },
      },
    }));
  const sessionLspImpl =
    opts.sessionLspImpl ??
    (async (sessionId) => ({
      v: 1 as const,
      sessionId,
      workspaceCwd: WS_BOUND,
      enabled: false,
      configuredServers: 0,
      readyServers: 0,
      failedServers: 0,
      inProgressServers: 0,
      notStartedServers: 0,
      servers: [],
    }));
  const sessionResourcesImpl =
    opts.sessionResourcesImpl ??
    (async (sessionId) => ({
      v: 1 as const,
      sessionId,
      workspaceCwd: WS_BOUND,
      skills: {
        v: 1 as const,
        workspaceCwd: WS_BOUND,
        initialized: true,
        skills: [],
      },
      mcp: {
        v: 1 as const,
        workspaceCwd: WS_BOUND,
        initialized: true,
        discoveryState: 'completed' as const,
        servers: [],
      },
    }));
  const sessionTranscriptImpl =
    opts.sessionTranscriptImpl ??
    (async (req) => ({
      v: 1 as const,
      sessionId: req.sessionId,
      events: [],
      hasMore: false,
    }));
  const flushSessionTranscriptImpl =
    opts.flushSessionTranscriptImpl ?? (async () => {});
  const sessionTurnIndexImpl =
    opts.sessionTurnIndexImpl ??
    (async (req) => ({
      v: 1 as const,
      sessionId: req.sessionId,
      snapshot: 'snapshot-default',
      totalTurns: 0,
      start: 0,
      turns: [],
    }));
  const cancelSessionTaskImpl =
    opts.cancelSessionTaskImpl ?? (async () => ({ cancelled: true }));
  const controlSessionWorkflowTaskImpl =
    opts.controlSessionWorkflowTaskImpl ??
    (async () => ({ changed: true, status: 'pausing' }));
  const clearSessionGoalImpl =
    opts.clearSessionGoalImpl ?? (async () => ({ cleared: true }));
  const controlSessionGoalImpl =
    opts.controlSessionGoalImpl ??
    (async (_sessionId, request) => ({
      snapshot: {
        v: 2 as const,
        activity: 'idle' as const,
        goal:
          request.action === 'create'
            ? null
            : {
                goalId: request.expectedGoalId,
                revision: request.expectedRevision,
                objective: 'ship it',
                status: 'active' as const,
                evidenceCursor: { recordId: null },
                turnCount: 0,
                activeTimeMs: 0,
                createdAt: 1,
                updatedAt: 1,
              },
      },
    }));
  const getSessionGoalImpl =
    opts.getSessionGoalImpl ??
    (async () => ({
      snapshot: { v: 2 as const, activity: 'idle' as const, goal: null },
      active: null,
    }));
  const continueSessionImpl =
    opts.continueSessionImpl ??
    (async () => ({ accepted: false, interruption: 'none' as const }));
  const sessionHooksImpl =
    opts.sessionHooksImpl ??
    (async (sessionId: string) => ({
      v: 1 as const,
      sessionId,
      workspaceCwd: WS_BOUND,
      disabled: false,
      hooks: [],
    }));
  const setModelImpl = opts.setModelImpl ?? (async () => ({}));
  const setConfigOptionImpl =
    opts.setConfigOptionImpl ?? (async () => ({ configOptions: [] }));
  const setLanguageCalls: FakeBridge['setLanguageCalls'] = [];
  const setLanguageImpl =
    opts.setLanguageImpl ??
    (async (
      _sessionId: string,
      params: { language: string; syncOutputLanguage: boolean },
    ) => ({
      language: params.language,
      outputLanguage: params.syncOutputLanguage ? 'Chinese' : null,
      refreshed: params.syncOutputLanguage,
    }));
  const setApprovalModeCalls: FakeBridge['setApprovalModeCalls'] = [];
  const shellCalls: FakeBridge['shellCalls'] = [];
  const setApprovalModeImpl =
    opts.setApprovalModeImpl ??
    (async (
      sessionId: string,
      mode: ApprovalMode,
      o: { persist: boolean },
    ) => ({
      sessionId,
      mode,
      previous: ApprovalMode.DEFAULT,
      persisted: o.persist,
    }));
  const generateSessionRecapCalls: FakeBridge['generateSessionRecapCalls'] = [];
  const generateSessionRecapImpl =
    opts.generateSessionRecapImpl ??
    (async (sessionId: string) => ({
      sessionId,
      recap: 'Default fake recap.',
    }));
  const askSessionModRowCalls: FakeBridge['askSessionModRowCalls'] = [];
  const askSessionModRowImpl: AcpSessionBridge['askSessionModRow'] =
    opts.askSessionModRowImpl ?? (async () => ({ status: 'unhooked' }));
  const generateSessionContentCalls: FakeBridge['generateSessionContentCalls'] =
    [];
  const generateSessionContentImpl =
    opts.generateSessionContentImpl ??
    async function* () {
      yield {
        type: 'started' as const,
        requestId: 'fake-request',
        model: 'fake-fast-model',
        modelSource: 'fast' as const,
      };
      yield {
        type: 'thinking' as const,
        requestId: 'fake-request',
      };
      yield {
        type: 'delta' as const,
        requestId: 'fake-request',
        seq: 0,
        text: 'generated',
      };
      yield {
        type: 'done' as const,
        requestId: 'fake-request',
        model: 'fake-fast-model',
        modelSource: 'fast' as const,
      };
    };
  const generateSessionBtwCalls: FakeBridge['generateSessionBtwCalls'] = [];
  const generateSessionBtwImpl =
    opts.generateSessionBtwImpl ??
    (async (sessionId: string) => ({
      sessionId,
      answer: 'mock btw answer',
    }));
  const forkCalls: FakeBridge['forkCalls'] = [];
  const launchSessionForkAgentImpl =
    opts.launchSessionForkAgentImpl ??
    (async (sessionId: string, directive: string) => ({
      sessionId,
      description: directive.slice(0, 60),
      launched: true,
    }));
  const setToolEnabledCalls: FakeBridge['setToolEnabledCalls'] = [];
  const setToolEnabledImpl =
    opts.setToolEnabledImpl ??
    (async (toolName: string, enabled: boolean) => ({
      toolName,
      enabled,
    }));
  const initWorkspaceCalls: FakeBridge['initWorkspaceCalls'] = [];
  const initWorkspaceImpl =
    opts.initWorkspaceImpl ??
    (async () => ({
      path: path.resolve(WS_BOUND, 'QWEN.md'),
      action: 'created' as const,
    }));
  const restartMcpServerCalls: FakeBridge['restartMcpServerCalls'] = [];
  const restartMcpServerImpl =
    opts.restartMcpServerImpl ??
    (async (serverName: string) => ({
      serverName,
      restarted: true as const,
      durationMs: 42,
    }));
  const addRuntimeMcpServerCalls: FakeBridge['addRuntimeMcpServerCalls'] = [];
  const addRuntimeMcpServerImpl =
    opts.addRuntimeMcpServerImpl ??
    (async (
      name: string,
      _config: Record<string, unknown>,
      originatorClientId?: string,
    ) => ({
      name,
      transport: 'stdio' as const,
      replaced: false,
      shadowedSettings: false,
      toolCount: 3,
      originatorClientId,
    }));
  const removeRuntimeMcpServerCalls: FakeBridge['removeRuntimeMcpServerCalls'] =
    [];
  const removeRuntimeMcpServerImpl =
    opts.removeRuntimeMcpServerImpl ??
    (async (name: string, originatorClientId?: string) => ({
      name,
      removed: true as const,
      wasShadowingSettings: false,
      originatorClientId,
    }));
  const closeImpl = opts.closeImpl ?? (async () => {});
  const updateMetadataImpl =
    opts.updateMetadataImpl ??
    ((_sid: string, m: SessionMetadataUpdate) => ({
      displayName: m.displayName,
      ...(m.pr ? { prs: [m.pr] } : {}),
    }));
  const heartbeatImpl =
    opts.heartbeatImpl ??
    ((sessionId, context) => ({
      sessionId,
      ...(context?.clientId !== undefined
        ? { clientId: context.clientId }
        : {}),
      lastSeenAt: 1_700_000_000_000,
    }));
  const heartbeatStateImpl =
    opts.heartbeatStateImpl ??
    (() => ({
      sessionLastSeenAt: 1_700_000_000_000,
      clientLastSeenAt: new Map<string, number>(),
    }));
  const shellImpl =
    opts.shellImpl ??
    (async (_sessionId: string, command: string) => ({
      exitCode: 0,
      output: `$ ${command}`,
      aborted: false,
      timedOut: false,
    }));
  const daemonStatusSnapshotImpl =
    opts.daemonStatusSnapshotImpl ??
    (() => ({
      limits: {
        maxSessions: 20,
        maxPendingPromptsPerSession: 5,
        eventRingSize: 8000,
        eventRingMaxBytes: 8 * 1024 * 1024,
        compactedReplayMaxBytes: 4 * 1024 * 1024,
        maxJournalEvents: 10_000,
        maxJournalBytes: 8 * 1024 * 1024,
        journalGrowth: null,
        channelIdleTimeoutMs: 0,
        sessionIdleTimeoutMs: 1_800_000,
      },
      sessionCount: 0,
      pendingPermissionCount: 0,
      channelLive: false,
      permissionPolicy: 'first-responder' as const,
      sessions: [],
    }));
  // The serve tests implement only the bridge methods exercised by their routes.
  return {
    // The fake stands in for production bridges built through
    // `createSpawnChannelFactory`, which carry the forwarding attestation
    // the Conversations runtime publication gate requires.
    mandatoryLeaseAttested: true,
    // F3 Commit 6 — `AcpSessionBridge.permissionPolicy` is required so
    // `/capabilities` can expose `policy.permission`. Tests don't
    // exercise mediation; pin to the pre-F3 default ('first-responder')
    // so existing assertions stay shape-compatible.
    permissionPolicy: 'first-responder' as const,
    get liveScreenContextHandler() {
      return liveScreenContextHandler;
    },
    setLiveScreenContextCaptureHandler(handler) {
      liveScreenContextHandler = handler;
    },
    get liveTaskToolRequestHandler() {
      return liveTaskToolRequestHandler;
    },
    setLiveTaskToolRequestHandler(handler) {
      liveTaskToolRequestHandler = handler;
    },
    get liveSpeakToUserHandler() {
      return liveSpeakToUserHandler;
    },
    setLiveSpeakToUserHandler(handler) {
      liveSpeakToUserHandler = handler;
    },
    calls,
    getSessionTurnStatusCalls,
    loadCalls,
    resumeCalls,
    promptCalls,
    cancelCalls,
    killCalls,
    detachCalls,
    changeSessionCwdCalls,
    setSessionWorktreeCalls,
    fireDeferredRestoreAskUserQuestionPromptCalls,
    discardDeferredRestoreAskUserQuestionPromptCalls,
    enqueueMidTurnCalls,
    removeMidTurnCalls,
    sendMidTurnNowCalls,
    getMidTurnMessagesCalls,
    permissionVotes,
    sessionPermissionVotes,
    listCalls,
    summaryCalls,
    sessionArtifactsCalls,
    sessionAttachmentListCalls,
    addSessionArtifactCalls,
    removeSessionArtifactCalls,
    workspaceMcpToolsCalls,
    workspaceMcpResourcesCalls,
    extensionEvents,
    sessionContextCalls,
    sessionContextUsageCalls,
    sessionSupportedCommandsCalls,
    sessionStatsCalls,
    sessionTasksCalls,
    sessionAgentsCalls,
    sessionAgentTraceCalls,
    sessionTasksOptions,
    sessionLspCalls,
    sessionResourcesCalls,
    sessionSavedWorkflowCalls,
    sessionTranscriptCalls,
    flushSessionTranscriptCalls,
    sessionTurnIndexCalls,
    cancelSessionTaskCalls,
    controlSessionWorkflowTaskCalls,
    clearSessionGoalCalls,
    controlSessionGoalCalls,
    continueSessionCalls,
    continueSessionContexts,
    sessionHooksCalls,
    setModelCalls,
    feedbackCalls,
    setConfigOptionCalls,
    setLanguageCalls,
    setApprovalModeCalls,
    shellCalls,
    generateSessionRecapCalls,
    askSessionModRowCalls,
    generateSessionContentCalls,
    generateSessionBtwCalls,
    forkCalls,
    workspaceMemoryRememberCalls,
    workspaceMemoryForgetCalls,
    setToolEnabledCalls,
    initWorkspaceCalls,
    restartMcpServerCalls,
    addRuntimeMcpServerCalls,
    removeRuntimeMcpServerCalls,
    closeCalls,
    updateMetadataCalls,
    seedSessionPrsCalls,
    setSessionPrsCalls,
    heartbeatCalls,
    heartbeatStateCalls,
    get shutdownCalls() {
      return shutdownCalls;
    },
    get workspaceMcpCalls() {
      return workspaceMcpCalls;
    },
    get workspaceMcpInitializeCalls() {
      return workspaceMcpInitializeCalls;
    },
    get workspaceMcpReloadCalls() {
      return workspaceMcpReloadCalls;
    },
    get workspaceMcpReloadOptions() {
      return workspaceMcpReloadOptions;
    },
    get workspaceMemoryDreamCalls() {
      return workspaceMemoryDreamCalls;
    },
    get workspaceSkillsCalls() {
      return workspaceSkillsCalls;
    },
    get workspaceToolsCalls() {
      return workspaceToolsCalls;
    },
    get workspaceProvidersCalls() {
      return workspaceProvidersCalls;
    },
    get workspaceEnvCalls() {
      return workspaceEnvCalls;
    },
    get workspacePreflightCalls() {
      return workspacePreflightCalls;
    },
    get workspaceHooksCalls() {
      return workspaceHooksCalls;
    },
    get workspaceExtensionsCalls() {
      return workspaceExtensionsCalls;
    },
    get sessionCount() {
      return calls.length;
    },
    get activePromptCount() {
      return 0;
    },
    get activeWork() {
      return false;
    },
    get activeWorkCoverage() {
      return {
        total: 0,
        covered: 0,
        onNegotiatedChannel: 0,
        oldestCoveredReportAt: null,
      };
    },
    get lastActivityAt() {
      return null;
    },
    get idleSinceMs() {
      return null;
    },
    get pendingPermissionCount() {
      return 0;
    },
    getDaemonStatusSnapshot() {
      return daemonStatusSnapshotImpl();
    },
    async spawnOrAttach(req) {
      const result = await spawnImpl(req);
      calls.push(req);
      return result;
    },
    async loadSession(req) {
      const result = await loadImpl(req);
      loadCalls.push(req);
      return result;
    },
    async resumeSession(req) {
      const result = await resumeImpl(req);
      resumeCalls.push(req);
      return result;
    },
    async restoreStandaloneSession(action, req) {
      const restoreRequest = { ...req, sourceType: 'standalone' };
      if (action === 'load') {
        const result = await loadImpl(restoreRequest);
        loadCalls.push(restoreRequest);
        return { ...result, sourceType: 'standalone' };
      }
      const result = await resumeImpl(restoreRequest);
      resumeCalls.push(restoreRequest);
      return { ...result, sourceType: 'standalone' };
    },
    // Keep non-async so prompt admission failures can throw synchronously.
    sendPrompt(sessionId, req, signal, context) {
      promptCalls.push({
        sessionId,
        req,
        signal,
        ...(context ? { context } : {}),
      });
      return Promise.resolve(promptImpl(sessionId, req, signal, context));
    },
    async cancelSession(sessionId, req, context) {
      cancelCalls.push({ sessionId, req, ...(context ? { context } : {}) });
      return cancelImpl(sessionId, req, context);
    },
    async skipRetryDelay() {
      return { skipped: false };
    },
    subscribeEvents(sessionId, subOpts) {
      if (opts.subscribeImpl) return opts.subscribeImpl(sessionId, subOpts);
      // Default: empty stream
      return (async function* () {
        // empty
      })();
    },
    getSessionLastEventId(sessionId) {
      if (opts.getSessionLastEventIdImpl) {
        return opts.getSessionLastEventIdImpl(sessionId);
      }
      return 0;
    },
    getSessionEventEpoch(sessionId) {
      if (opts.getSessionEventEpochImpl) {
        return opts.getSessionEventEpochImpl(sessionId);
      }
      return 'fake-epoch';
    },
    respondToPermission(requestId, response, context) {
      const accepted = respondImpl(requestId, response, context);
      permissionVotes.push({
        requestId,
        response,
        ...(context ? { context } : {}),
      });
      return accepted;
    },
    respondToSessionPermission(sessionId, requestId, response, context) {
      const accepted = sessionRespondImpl(
        sessionId,
        requestId,
        response,
        context,
      );
      sessionPermissionVotes.push({
        sessionId,
        requestId,
        response,
        ...(context ? { context } : {}),
      });
      return accepted;
    },
    listWorkspaceSessions(workspaceCwd) {
      listCalls.push(workspaceCwd);
      return listImpl(workspaceCwd);
    },
    getSessionCatalogVersion() {
      return { generation: catalogGeneration, revision: catalogRevision };
    },
    markSessionCatalogChanged() {
      catalogRevision += 1;
    },
    getSessionSummary(sessionId) {
      summaryCalls.push(sessionId);
      return summaryImpl(sessionId);
    },
    getSessionExecutionSnapshot() {
      return { workspaceCwd: WS_BOUND, effectiveCwd: WS_BOUND };
    },
    async getSessionSources() {
      return { revision: 0, sources: [] };
    },
    async callMcpAppTool() {
      return { content: [] };
    },
    async getGeneratedUiState(_sessionId, cardId) {
      return { cardId, revision: 0, value: null };
    },
    async setGeneratedUiState(_sessionId, cardId, write) {
      return { outcome: 'saved', cardId, revision: write.baseRevision + 1 };
    },
    async upsertSessionSource(_sessionId, input) {
      return {
        revision: 1,
        source: {
          ...input,
          id: 'source-1',
          kind:
            input.locator.type === 'url'
              ? 'link'
              : input.locator.type === 'session'
                ? 'session'
                : 'file',
          createdAt: '2026-09-07T00:00:00.000Z',
          updatedAt: '2026-09-07T00:00:00.000Z',
        },
        change: 'created',
      };
    },
    async removeSessionSource() {
      return { revision: 1, removed: false };
    },
    async getSessionArtifacts(sessionId, context) {
      sessionArtifactsCalls.push({
        sessionId,
        ...(context ? { context } : {}),
      });
      return getSessionArtifactsImpl(sessionId, context);
    },
    async addSessionArtifact(sessionId, artifact, context) {
      addSessionArtifactCalls.push({
        sessionId,
        artifact,
        ...(context ? { context } : {}),
      });
      return addSessionArtifactImpl(sessionId, artifact, context);
    },
    async removeSessionArtifact(sessionId, artifactId, context) {
      removeSessionArtifactCalls.push({
        sessionId,
        artifactId,
        ...(context ? { context } : {}),
      });
      return removeSessionArtifactImpl(sessionId, artifactId, context);
    },
    async getWorkspaceMcpStatus() {
      workspaceMcpCalls += 1;
      return workspaceMcpImpl();
    },
    async getWorkspaceMcpToolsStatus(serverName) {
      workspaceMcpToolsCalls.push(serverName);
      return workspaceMcpToolsImpl(serverName);
    },
    async getWorkspaceMcpResourcesStatus(serverName) {
      workspaceMcpResourcesCalls.push(serverName);
      return workspaceMcpResourcesImpl(serverName);
    },
    async initializeWorkspaceMcp() {
      workspaceMcpInitializeCalls += 1;
      return initializeWorkspaceMcpImpl();
    },
    async reloadWorkspaceMcp(options) {
      workspaceMcpReloadCalls += 1;
      workspaceMcpReloadOptions.push(options);
      return reloadWorkspaceMcpImpl();
    },
    async getWorkspaceSkillsStatus() {
      workspaceSkillsCalls += 1;
      return workspaceSkillsImpl();
    },
    async getWorkspaceToolsStatus() {
      workspaceToolsCalls += 1;
      return workspaceToolsImpl();
    },
    async getWorkspaceProvidersStatus() {
      workspaceProvidersCalls += 1;
      return workspaceProvidersImpl();
    },
    async getWorkspaceEnvStatus() {
      workspaceEnvCalls += 1;
      return workspaceEnvImpl();
    },
    async getWorkspacePreflightStatus() {
      workspacePreflightCalls += 1;
      return workspacePreflightImpl();
    },
    async getWorkspaceHooksStatus(options?: { includeHealth?: boolean }) {
      workspaceHooksCalls += 1;
      return workspaceHooksImpl(options);
    },
    async getWorkspaceExtensionsStatus() {
      workspaceExtensionsCalls += 1;
      return workspaceExtensionsImpl();
    },
    async refreshExtensionsForAllSessions(data) {
      extensionEvents.push({ ...data, refreshed: 1, failed: 0 });
      return { refreshed: 1, failed: 0 };
    },
    broadcastExtensionsChanged(data) {
      extensionEvents.push(data);
    },
    async getSessionContextStatus(sessionId) {
      sessionContextCalls.push(sessionId);
      return sessionContextImpl(sessionId);
    },
    async getSessionContextUsageItem() {
      throw new Error('Unexpected context item read');
    },
    async getSessionContextUsageMessages() {
      throw new Error('Unexpected context messages read');
    },
    async getSessionContextUsageStatus(sessionId, opts) {
      sessionContextUsageCalls.push(sessionId);
      return sessionContextUsageImpl(sessionId, opts);
    },
    async getSessionSupportedCommandsStatus(sessionId) {
      sessionSupportedCommandsCalls.push(sessionId);
      return sessionSupportedCommandsImpl(sessionId);
    },
    async getSessionStatsStatus(sessionId) {
      sessionStatsCalls.push(sessionId);
      return sessionStatsImpl(sessionId);
    },
    async getSessionTasksStatus(sessionId, opts) {
      sessionTasksCalls.push(sessionId);
      sessionTasksOptions.push(opts);
      return sessionTasksImpl(sessionId, opts);
    },
    async getSessionTaskRuntime(sessionId, taskId) {
      return { v: 1, sessionId, taskId, runtime: { outputTail: 'ready' } };
    },
    async getSessionAgentsStatus(sessionId) {
      sessionAgentsCalls.push(sessionId);
      return sessionAgentsImpl(sessionId);
    },
    async getSessionAgentTrace(sessionId, rootAgentId) {
      sessionAgentTraceCalls.push({
        sessionId,
        ...(rootAgentId ? { rootAgentId } : {}),
      });
      return sessionAgentTraceImpl(sessionId, rootAgentId);
    },
    async getSessionLspStatus(sessionId) {
      sessionLspCalls.push(sessionId);
      return sessionLspImpl(sessionId);
    },
    async getSessionResourcesStatus(sessionId) {
      sessionResourcesCalls.push(sessionId);
      return sessionResourcesImpl(sessionId);
    },
    async getSessionSavedWorkflow(sessionId, name) {
      sessionSavedWorkflowCalls.push({ sessionId, name });
      return sessionSavedWorkflowImpl(sessionId, name);
    },
    async getSessionTranscriptPage(req) {
      sessionTranscriptCalls.push(req);
      return sessionTranscriptImpl(req);
    },
    async flushSessionTranscript(sessionId) {
      flushSessionTranscriptCalls.push(sessionId);
      await flushSessionTranscriptImpl(sessionId);
    },
    async getSessionTurnIndexPage(req) {
      sessionTurnIndexCalls.push(req);
      return sessionTurnIndexImpl(req);
    },
    async cancelSessionTask(sessionId, taskId, taskKind, context, source) {
      cancelSessionTaskCalls.push({
        sessionId,
        taskId,
        taskKind,
        ...(context ? { context } : {}),
        ...(source ? { source } : {}),
      });
      return cancelSessionTaskImpl(
        sessionId,
        taskId,
        taskKind,
        context,
        source,
      );
    },
    async controlSessionWorkflowTask(
      sessionId,
      taskId,
      action,
      context,
      input,
    ) {
      controlSessionWorkflowTaskCalls.push({
        sessionId,
        taskId,
        action,
        ...(context ? { context } : {}),
        ...(input ? { input } : {}),
      });
      return controlSessionWorkflowTaskImpl(
        sessionId,
        taskId,
        action,
        context,
        input,
      );
    },
    async clearSessionGoal(sessionId) {
      clearSessionGoalCalls.push(sessionId);
      return clearSessionGoalImpl(sessionId);
    },
    async controlSessionGoal(sessionId, request, context) {
      controlSessionGoalCalls.push({
        sessionId,
        request,
        ...(context ? { context } : {}),
      });
      return controlSessionGoalImpl(sessionId, request, context);
    },
    async getSessionGoal(sessionId) {
      return getSessionGoalImpl(sessionId);
    },
    async continueSession(sessionId, context) {
      continueSessionCalls.push(sessionId);
      continueSessionContexts.push(context);
      return continueSessionImpl(sessionId);
    },
    async getSessionHooksStatus(sessionId) {
      sessionHooksCalls.push(sessionId);
      return sessionHooksImpl(sessionId);
    },
    async setSessionModel(sessionId, req, context) {
      setModelCalls.push({ sessionId, req, ...(context ? { context } : {}) });
      return setModelImpl(sessionId, req, context);
    },
    async rateSessionTurn(sessionId, req, context) {
      feedbackCalls.push({ sessionId, req, ...(context ? { context } : {}) });
      return { recorded: true };
    },
    async setSessionConfigOption(sessionId, req, context) {
      setConfigOptionCalls.push({
        sessionId,
        req,
        ...(context ? { context } : {}),
      });
      return setConfigOptionImpl(sessionId, req, context);
    },
    async setSessionLanguage(sessionId, params, context) {
      setLanguageCalls.push({
        sessionId,
        params,
        ...(context ? { context } : {}),
      });
      return setLanguageImpl(sessionId, params, context);
    },
    async setSessionApprovalMode(sessionId, mode, o, context) {
      setApprovalModeCalls.push({
        sessionId,
        mode,
        opts: o,
        ...(context ? { context } : {}),
      });
      return setApprovalModeImpl(sessionId, mode, o, context);
    },
    async generateSessionRecap(sessionId, context) {
      generateSessionRecapCalls.push({
        sessionId,
        ...(context ? { context } : {}),
      });
      return generateSessionRecapImpl(sessionId, context);
    },
    async askSessionModRow(sessionId, row, context) {
      askSessionModRowCalls.push({
        sessionId,
        row,
        ...(context ? { context } : {}),
      });
      return askSessionModRowImpl(sessionId, row, context);
    },
    generateSessionContent(sessionId, prompt, signal, context) {
      generateSessionContentCalls.push({
        sessionId,
        prompt,
        ...(context ? { context } : {}),
      });
      return generateSessionContentImpl(sessionId, prompt, signal, context);
    },
    async generateSessionBtw(sessionId, question, signal, context) {
      generateSessionBtwCalls.push({
        sessionId,
        question,
        ...(signal ? { signal } : {}),
        ...(context ? { context } : {}),
      });
      return generateSessionBtwImpl(sessionId, question, signal, context);
    },
    async launchSessionForkAgent(sessionId, directive, context) {
      forkCalls.push({
        sessionId,
        directive,
        ...(context ? { context } : {}),
      });
      return launchSessionForkAgentImpl(sessionId, directive, context);
    },
    async runWorkspaceMemoryRemember(request) {
      workspaceMemoryRememberCalls.push(request);
      return workspaceMemoryRememberImpl(request);
    },
    async runWorkspaceMemoryForget(request) {
      workspaceMemoryForgetCalls.push(request);
      return workspaceMemoryForgetImpl(request);
    },
    async runWorkspaceMemoryDream() {
      workspaceMemoryDreamCalls++;
      return workspaceMemoryDreamImpl();
    },
    async isWorkspaceMemoryRememberAvailable() {
      return true;
    },
    createSessionAttachmentUpload: vi.fn(() => {
      throw new Error('Unexpected upload create');
    }),
    appendSessionAttachmentUpload: vi.fn(() => {
      throw new Error('Unexpected upload append');
    }),
    completeSessionAttachmentUpload: vi.fn(async () => {
      throw new Error('Unexpected upload complete');
    }),
    cancelSessionAttachmentUpload: vi.fn(),
    async storeSessionAttachment(_sessionId, data, mimeType, _context, name) {
      const attachmentId = name ?? `image-${sessionAttachments.size + 1}.png`;
      sessionAttachments.set(attachmentId, {
        data: Buffer.from(data),
        mimeType,
      });
      return {
        type: [
          'image/bmp',
          'image/gif',
          'image/jpeg',
          'image/png',
          'image/webp',
        ].includes(mimeType)
          ? 'image'
          : 'resource',
        attachmentId,
        mimeType,
        size: data.byteLength,
      };
    },
    async readSessionAttachment(_sessionId, attachmentId) {
      return sessionAttachments.get(attachmentId);
    },
    async listSessionAttachments(sessionId) {
      sessionAttachmentListCalls.push(sessionId);
      return Array.from(sessionAttachments.entries()).map(
        ([attachmentId, { data, mimeType }]) => ({
          type: [
            'image/bmp',
            'image/gif',
            'image/jpeg',
            'image/png',
            'image/webp',
          ].includes(mimeType)
            ? 'image'
            : 'resource',
          attachmentId,
          mimeType,
          size: data.byteLength,
        }),
      );
    },
    async hasSessionAttachments() {
      return sessionAttachments.size > 0;
    },
    async removeSessionAttachment(_sessionId, attachmentId) {
      return sessionAttachments.delete(attachmentId);
    },
    async deleteSessionAttachments() {
      sessionAttachments.clear();
    },
    enqueueMidTurnMessage(sessionId, message, context, messageId, options) {
      enqueueMidTurnCalls.push({
        sessionId,
        message,
        ...(context ? { context } : {}),
        ...(messageId ? { messageId } : {}),
        ...(options ? { options } : {}),
      });
      return enqueueMidTurnImpl(
        sessionId,
        message,
        context,
        messageId,
        options,
      );
    },
    removeMidTurnMessage(sessionId, messageId, context) {
      removeMidTurnCalls.push({
        sessionId,
        messageId,
        ...(context ? { context } : {}),
      });
      return removeMidTurnImpl(sessionId, messageId, context);
    },
    reorderMidTurnMessages: vi.fn(() => ({ reordered: true })),
    sendMidTurnMessagesNow(sessionId, context) {
      sendMidTurnNowCalls.push({
        sessionId,
        ...(context ? { context } : {}),
      });
      return sendMidTurnNowImpl(sessionId);
    },
    getMidTurnMessages(sessionId, context) {
      getMidTurnMessagesCalls.push({
        sessionId,
        ...(context ? { context } : {}),
      });
      return getMidTurnMessagesImpl(sessionId);
    },
    getPendingPrompts(sessionId) {
      getPendingPromptsCalls.push(sessionId);
      return getPendingPromptsImpl(sessionId);
    },
    removePendingPrompt(sessionId, promptId) {
      removePendingPromptCalls.push({ sessionId, promptId });
      return removePendingPromptImpl(sessionId, promptId);
    },
    async getSessionTurnStatus(sessionId, context, promptId) {
      getSessionTurnStatusCalls.push({
        sessionId,
        ...(promptId !== undefined ? { promptId } : {}),
      });
      return getSessionTurnStatusImpl(sessionId, context, promptId);
    },
    async executeShellCommand(sessionId, command, signal, context) {
      shellCalls.push({
        sessionId,
        command,
        ...(signal ? { signal } : {}),
        ...(context ? { context } : {}),
      });
      return shellImpl(sessionId, command, signal, context);
    },
    async setWorkspaceToolEnabled(
      toolName: string,
      enabled: boolean,
      originatorClientId?: string,
    ) {
      setToolEnabledCalls.push({
        toolName,
        enabled,
        ...(originatorClientId !== undefined ? { originatorClientId } : {}),
      });
      return setToolEnabledImpl(toolName, enabled, originatorClientId);
    },
    async initWorkspace(
      initOpts: { force?: boolean },
      originatorClientId?: string,
    ) {
      initWorkspaceCalls.push({
        initOpts,
        ...(originatorClientId !== undefined ? { originatorClientId } : {}),
      });
      return initWorkspaceImpl(initOpts, originatorClientId);
    },
    async restartMcpServer(
      serverName: string,
      originatorClientId?: string,
      restartOpts?: { entryIndex?: number },
    ) {
      restartMcpServerCalls.push({
        serverName,
        ...(originatorClientId !== undefined ? { originatorClientId } : {}),
        ...(restartOpts !== undefined ? { opts: restartOpts } : {}),
      });
      return restartMcpServerImpl(serverName, originatorClientId, restartOpts);
    },
    async addRuntimeMcpServer(name, config, originatorClientId) {
      addRuntimeMcpServerCalls.push({ name, config, originatorClientId });
      return addRuntimeMcpServerImpl(name, config, originatorClientId);
    },
    async removeRuntimeMcpServer(name, originatorClientId) {
      removeRuntimeMcpServerCalls.push({ name, originatorClientId });
      return removeRuntimeMcpServerImpl(name, originatorClientId);
    },
    async closeSession(sessionId, context, closeOpts) {
      closeCalls.push({
        sessionId,
        ...(context ? { context } : {}),
        ...(closeOpts ? { closeOpts } : {}),
      });
      return closeImpl(sessionId, context, closeOpts);
    },
    updateSessionMetadata(sessionId, metadata, context) {
      updateMetadataCalls.push({
        sessionId,
        metadata,
        ...(context ? { context } : {}),
      });
      return updateMetadataImpl(sessionId, metadata, context);
    },
    seedSessionPrs(sessionId, prs) {
      seedSessionPrsCalls.push({ sessionId, prs });
    },
    setSessionPrs(sessionId, prs) {
      setSessionPrsCalls.push({ sessionId, prs });
    },
    recordHeartbeat(sessionId, context) {
      heartbeatCalls.push({
        sessionId,
        ...(context ? { context } : {}),
      });
      return heartbeatImpl(sessionId, context);
    },
    getHeartbeatState(sessionId) {
      heartbeatStateCalls.push(sessionId);
      return heartbeatStateImpl(sessionId);
    },
    publishWorkspaceEvent(_event) {
      // Issue #4175 PR 16 — fakeBridge default is a no-op. Tests that
      // assert on workspace fan-out override this through the dedicated
      // route-level test files (workspace-memory.test.ts /
      // workspace-agents.test.ts) where the real fan-out behavior is
      // exercised against a live bridge.
    },
    knownClientIds() {
      // Default empty set; tests pass `{knownClientIds: ['client-1']}`
      // to opt into validation success on workspace mutation routes.
      return new Set<string>(opts.knownClientIds ?? []);
    },
    async killSession(sessionId, killOptions) {
      killCalls.push({ sessionId, opts: killOptions });
      return opts.killImpl ? opts.killImpl(sessionId, killOptions) : true;
    },
    async detachClient(sessionId, clientId) {
      detachCalls.push({
        sessionId,
        ...(clientId !== undefined ? { clientId } : {}),
      });
    },
    async changeSessionCwd(sessionId, req) {
      changeSessionCwdCalls.push({
        sessionId,
        path: req.path,
        ...(req.allowedRoots ? { allowedRoots: [...req.allowedRoots] } : {}),
      });
      if (opts.changeSessionCwdImpl) {
        const result = await opts.changeSessionCwdImpl(sessionId, req);
        sessionCwds.set(sessionId, result.newCwd);
        return result;
      }
      sessionCwds.set(sessionId, req.path);
      return {
        sessionId,
        previousCwd: '/fake/previous',
        newCwd: req.path,
        warnings: [],
      };
    },
    getSessionCurrentCwd(sessionId) {
      return sessionCwds.get(sessionId) ?? '/fake/current';
    },
    async commitManagedConversationBinding() {},
    async releaseManagedConversationBinding() {},
    setSessionWorktree(sessionId, worktree) {
      setSessionWorktreeCalls.push({ sessionId, worktree });
    },
    setSessionResetPending: () => true,
    clearSessionResetPending: () => {},
    fireDeferredRestoreAskUserQuestionPrompt(sessionId, clientId) {
      fireDeferredRestoreAskUserQuestionPromptCalls.push({
        sessionId,
        clientId,
      });
      return (
        opts.fireDeferredRestoreAskUserQuestionPromptImpl?.(
          sessionId,
          clientId,
        ) ?? false
      );
    },
    discardDeferredRestoreAskUserQuestionPrompt(sessionId, clientId) {
      discardDeferredRestoreAskUserQuestionPromptCalls.push({
        sessionId,
        clientId,
      });
      opts.discardDeferredRestoreAskUserQuestionPromptImpl?.(
        sessionId,
        clientId,
      );
    },
    isChannelLive() {
      return false;
    },
    async queryWorkspaceStatus<T>(
      method: string,
      idle: () => T,
      params?: Record<string, unknown>,
    ): Promise<T> {
      // Dispatch based on method to mirror ACP child routing.
      if (method === 'qwen/status/workspace/mcp') {
        workspaceMcpCalls += 1;
        return workspaceMcpImpl() as Promise<T>;
      }
      if (method === 'qwen/status/workspace/skills') {
        workspaceSkillsCalls += 1;
        return workspaceSkillsImpl() as Promise<T>;
      }
      if (method === 'qwen/status/workspace/providers') {
        workspaceProvidersCalls += 1;
        return workspaceProvidersImpl() as Promise<T>;
      }
      if (method === 'qwen/status/workspace/preflight') {
        workspacePreflightCalls += 1;
        return workspacePreflightImpl() as Promise<T>;
      }
      if (method === 'qwen/status/workspace/hooks') {
        workspaceHooksCalls += 1;
        return workspaceHooksImpl(
          params as { includeHealth?: boolean } | undefined,
        ) as Promise<T>;
      }
      if (method === 'qwen/status/workspace/extensions') {
        workspaceExtensionsCalls += 1;
        return workspaceExtensionsImpl() as Promise<T>;
      }
      return idle();
    },
    async invokeWorkspaceCommand<T>(
      method: string,
      params?: Record<string, unknown>,
      _opts?: { timeoutMs?: number },
    ): Promise<T> {
      if (method === 'qwen/control/workspace/mcp/restart') {
        const serverName = (params?.['serverName'] as string) ?? '';
        const entryIndex = params?.['entryIndex'] as number | undefined;
        restartMcpServerCalls.push({
          serverName,
          ...(entryIndex !== undefined ? { opts: { entryIndex } } : {}),
        });
        return restartMcpServerImpl(
          serverName,
          undefined,
          entryIndex !== undefined ? { entryIndex } : undefined,
        ) as Promise<T>;
      }
      return {} as T;
    },
    async shutdown() {
      shutdownCalls += 1;
    },
    killAllSync() {
      shutdownCalls += 1;
    },
    async preheat() {},
  } as Partial<FakeBridge> as FakeBridge;
}

function makeWorkspaceRuntimeForTest(input: {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
  bridge: AcpSessionBridge;
  sessionRuntimeBaseDir?: string;
  trusted?: boolean;
  generationGuard?: WorkspaceGenerationGuard;
  workspaceService?: DaemonWorkspaceService;
}): WorkspaceRuntime {
  return {
    workspaceId: input.workspaceId,
    workspaceCwd: input.workspaceCwd,
    sessionRuntimeBaseDir:
      input.sessionRuntimeBaseDir ?? Storage.getRuntimeBaseDir(),
    primary: input.primary,
    trusted: input.trusted ?? true,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: input.bridge,
    workspaceService: input.workspaceService ?? ({} as DaemonWorkspaceService),
    routeFileSystemFactory: {} as WorkspaceFileSystemFactory,
    clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
    ...(input.generationGuard
      ? { generationGuard: input.generationGuard }
      : {}),
  };
}

export {
  request,
  createServeApp,
  stopCreatedApps,
  expectFixtureIntervalsReleased,
  assertFixtureIntervalsReleased,
  expectReleaseRecord,
  fakeDaemonLog,
  restoreEnv,
  deferred,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  execFileAsync,
  mockWt,
  mockTmpdir,
  exportSessionTranscriptSpy,
  mockBranchOps,
  bindSessionPrsFromPromptCommandMock,
  baseOpts,
  nonTrustedEmbedOpts,
  createdApps,
  fakeStatusProvider,
  serverTestEnvironmentRoot,
  WS_BOUND,
  WS_DIFFERENT,
  WORK_A,
  EXPECTED_STAGE1_FEATURES,
  EXPECTED_REGISTERED_FEATURES,
  type FakeBridgeOpts,
  type FakeBridge,
};
