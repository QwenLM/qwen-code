/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, vi } from 'vitest';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionExecutionSnapshot,
  BridgeSessionSummary,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { SessionStartupConfig } from '@qwen-code/acp-bridge/sessionStartupConfig';
import type { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';

export type FakeEvent = { v: 1; type: string; data: unknown };

export const chunk = (text: string): FakeEvent => ({
  v: 1,
  type: 'session_update',
  data: { update: { sessionUpdate: 'agent_message_chunk', content: { text } } },
});
export const turnComplete = (
  promptId: string,
  stopReason = 'end_turn',
): FakeEvent => ({
  v: 1,
  type: 'turn_complete',
  data: { sessionId: '', stopReason, promptId },
});
export const turnError = (promptId: string, message: string): FakeEvent => ({
  v: 1,
  type: 'turn_error',
  data: { sessionId: '', message, promptId },
});

/** A fake bridge whose `subscribeEvents` yields a scripted stream (built from
 * the captured promptId) and can optionally block until the abort signal fires
 * — used to exercise the timeout and concurrency-cap paths. */
export function makeFakeBridge(opts?: {
  events?: (promptId: string) => FakeEvent[];
  blockAfterEvents?: boolean;
  pendingPermissionIds?: readonly string[];
  sendPromptRejects?: string;
  modelApplied?: boolean;
  permissionPolicy?: AcpSessionBridge['permissionPolicy'];
  /** Simulate a persisted parent that the idle reaper removed before the
   * sent-mode worker completes. `resumeSession` makes it live again. */
  reapedParentSessionId?: string;
  reapedParentAttached?: boolean;
  reapedParentHasActivePrompt?: boolean;
  reapedParentCurrentCwd?: string;
  /** Make `resumeSession` throw for the reaped parent even though it exists,
   * exercising recovery failure after the directory was materialized. */
  resumeSessionRejects?: string;
  killSessionResult?: boolean;
  /** Return a different cwd for this session to exercise fail-closed
   * isolated-parent recovery. */
  rejectRelocationForSessionId?: string;
  /** How the orphan-cleanup `closeSession` fails, if at all. A real bridge can
   * throw synchronously (e.g. an unknown session id hits an assertion before
   * the first await), which must not clobber the launch error. */
  closeSessionFails?: 'sync' | 'async' | 'not-found';
  closeSessionHangs?: boolean;
  /** Mutable close-failure mode for the TTL tests: read at call time, so a
   * test can start failing and recover (retry-after-failure pinning). Takes
   * precedence over the static options above. */
  closeSessionState?: { fail?: 'sync' | 'async' };
  /** Hang `closeSession` for exactly these session ids until
   * `releaseCloseHang` fires — serializes the overlapping-sweep pinning. */
  closeSessionHangsOn?: string[];
  /** Model the real bridge for an unknown id: a `closeSession` for a
   * session that is not live throws `SessionNotFoundError` (the TTL
   * sweep's tolerance branch is the production path for idle-reaped
   * entries). */
  closeThrowsWhenNotLive?: boolean;
  /** A revival that bypasses the lifecycle lane re-creates the live entry
   * when `closeSession` succeeds for these ids — witnesses the TTL
   * pre-removal re-validation. */
  reviveAfterClose?: readonly string[];
  /** Fixed id the fake `spawnOrAttach` returns for the spawned sub-session
   * (default `sub-N`). A UUID-format id, so the persisted-row lifecycle
   * classifier (`getMaintainableSessionLocation`) can see the transcript. */
  spawnedSessionId?: string;
  /** One-shot `getSessionSummary` failures: the first call for each id throws
   * a plain Error, later calls behave normally (transient-error pinning). */
  summaryErrors?: Map<string, string>;
  /** Accepted acknowledgements returned by successive completion deliveries. */
  notificationAcks?: boolean[];
  beforeNotificationAck?: () => Promise<void>;
  canAcceptBackgroundNotifications?: boolean;
  /** Persisted parent lineage for callers restored after a daemon restart. */
  restoredCallerParents?: Readonly<Record<string, string>>;
  callerSourceTypes?: Readonly<Record<string, string>>;
  /** Effective approval modes reported by the live ACP session. */
  approvalModes?: Record<string, string>;
  defaultMode?: string;
  beforeModeChange?: () => Promise<void>;
  beforeQueuedDispatch?: () => Promise<void>;
  beforePromptDispatch?: () => void;
  sessionExecution?: Record<string, BridgeSessionExecutionSnapshot>;
  /** Sessions this bridge does not hold live (`getSessionSummary` throws). */
  notLive?: readonly string[];
  /** Sessions `resumeSession` restores (besides the reaped parent). */
  resumable?: readonly string[];
  /** Live `sourceId` by session. */
  sourceIds?: Readonly<Record<string, string>>;
  /** Gate before `resumeSession` returns the restored session. */
  beforeResumeSession?: () => Promise<void>;
  /** The id `resumeSession` reports for a requested spelling. */
  resumedAs?: Readonly<Record<string, string>>;
  /** Live `displayName` by session. */
  titles?: Readonly<Record<string, string>>;
  /** What spawning a child with a parent reports about the marker write. */
  parentSessionPersisted?: boolean;
  /** Extra fields merged into a live session summary (worktree/prs/branch). */
  sessionSummaries?: Readonly<Record<string, Partial<BridgeSessionSummary>>>;
  /** Per-session live summary overrides read by the completion TTL sweep:
   * `null` = the entry is gone (SessionNotFoundError), an object merges
   * `updatedAt`/`hasActivePrompt`/work-state fields into the default
   * summary. Read at call time, so tests can mutate it mid-flight
   * (revival, reaper). */
  liveSessionSummaries?: Map<
    string,
    {
      createdAt?: string;
      updatedAt?: string;
      hasActivePrompt?: boolean;
      hasRunningBackgroundTasks?: boolean;
      activeWorkState?: string;
      /** Attached clients. The production summary always reports at least
       * the launcher's own registration (1); a second client (a reader)
       * must keep a TTL-expired session live. */
      clientCount?: number;
    } | null
  >;
}) {
  const closedSessions = new Set<string>();
  const spawns: Array<{
    workspaceCwd: string;
    sessionScope?: string;
    startupConfig?: SessionStartupConfig;
    modelServiceId?: string;
    parentSessionId?: string;
    sourceType?: string;
    automaticMemory?: 'default' | 'off';
  }> = [];
  const prompts: Array<{
    sessionId: string;
    promptId?: string;
    text: string;
    expectedApprovalMode?: ApprovalMode;
    approvalModeBeforeStart?: ApprovalMode;
  }> = [];
  const promptMetas: unknown[] = [];
  const promptContexts: unknown[] = [];
  const externalRecords: Array<{ sessionId: string; request: unknown }> = [];
  const names: Array<{
    sessionId: string;
    displayName?: string;
    titleSource?: 'manual' | 'auto';
  }> = [];
  const closes: string[] = [];
  const relocations: Array<{
    sessionId: string;
    path: string;
    allowedRoots?: readonly string[];
    managedRelocation?: 'live-conversation';
  }> = [];
  const kills: string[] = [];
  const detaches: Array<{ sessionId: string; clientId?: string }> = [];
  const attachmentDeletions: string[] = [];
  const resumes: Array<{
    sessionId: string;
    workspaceCwd: string;
    parentSessionId?: string;
  }> = [];
  const operations: string[] = [];
  const notifications: Array<{
    sessionId: string;
    notification: {
      displayText: string;
      modelText: string;
      taskId: string;
      status: string;
      kind: string;
    };
  }> = [];
  const parentObserverClosures: string[] = [];
  const workspaceEvents: Array<{ type: string; data?: unknown }> = [];
  const modeChanges: Array<{ sessionId: string; mode: string }> = [];
  const subscriptions: Array<{
    sessionId: string;
    lastEventId?: number;
  }> = [];
  let subscribeCalls = 0;
  let capturedPromptId = '';
  let n = 0;
  let parentRestored = false;
  let notificationAttempt = 0;
  const approvalModes = new Map(Object.entries(opts?.approvalModes ?? {}));
  const approvalRevisions = new Map<string, number>();
  const changeApprovalMode = (id: string, mode: string) => {
    approvalModes.set(id, mode);
    approvalRevisions.set(id, (approvalRevisions.get(id) ?? 0) + 1);
  };
  let hangCloseRelease: (() => void) | undefined;

  const bridge = {
    permissionPolicy: opts?.permissionPolicy ?? 'first-responder',
    publishWorkspaceEvent: (event: { type: string; data?: unknown }) => {
      workspaceEvents.push(event);
    },
    getSessionContextStatus: vi.fn(async (sessionId: string) => ({
      state: {
        configOptions: [
          { id: 'model', currentValue: 'parent(openai)' },
          { id: 'reasoning_effort', currentValue: 'high' },
        ],
        modes: {
          currentModeId: approvalModes.get(sessionId) ?? opts?.defaultMode,
        },
      },
      canAcceptBackgroundNotifications:
        opts?.canAcceptBackgroundNotifications ?? true,
    })),
    captureSessionApprovalModeGuard: (sessionId: string) => {
      const revision = approvalRevisions.get(sessionId);
      return () => {
        if (approvalRevisions.get(sessionId) !== revision) {
          throw new Error(
            'The session approval mode changed during delegation',
          );
        }
      };
    },
    setSessionApprovalMode: async (
      sessionId: string,
      mode: string,
      o: { persist: boolean },
    ) => {
      expect(o.persist).toBe(false);
      await opts?.beforeModeChange?.();
      operations.push(`mode:${sessionId}`);
      modeChanges.push({ sessionId, mode });
      changeApprovalMode(sessionId, mode);
      return { sessionId, mode, previous: 'auto', persisted: false };
    },
    getSessionSummary: (sessionId: string) => {
      const pendingError = opts?.summaryErrors?.get(sessionId);
      if (pendingError !== undefined && opts?.summaryErrors) {
        opts.summaryErrors.delete(sessionId);
        throw new Error(pendingError);
      }
      const override = opts?.liveSessionSummaries?.get(sessionId);
      if (closedSessions.has(sessionId) || override === null)
        throw new SessionNotFoundError(sessionId);
      if (opts?.notLive?.includes(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      return {
        sessionId,
        parentSessionId: opts?.restoredCallerParents?.[sessionId],
        sourceType: opts?.callerSourceTypes?.[sessionId],
        sourceId: opts?.sourceIds?.[sessionId],
        displayName: opts?.titles?.[sessionId],
        ...(override ?? {}),
        ...opts?.sessionSummaries?.[sessionId],
      };
    },
    getSessionExecutionSnapshot: (sessionId: string) =>
      opts?.sessionExecution?.[sessionId] ?? {
        workspaceCwd: '/tmp/ws',
        effectiveCwd: '/tmp/ws',
      },
    appendExternalRecord: async (sessionId: string, request: unknown) => {
      externalRecords.push({ sessionId, request });
      return { sessionId, recordId: `record-${externalRecords.length}` };
    },
    hasSessionOrPendingRegistration: (sessionId: string) =>
      !closedSessions.has(sessionId),
    spawnOrAttach: async (req: {
      workspaceCwd: string;
      sessionScope?: 'single' | 'thread';
      startupConfig?: SessionStartupConfig;
      modelServiceId?: string;
      parentSessionId?: string;
      automaticMemory?: 'default' | 'off';
    }) => {
      spawns.push(req);
      return {
        sessionId: opts?.spawnedSessionId ?? `sub-${++n}`,
        startupConfigApplied: req.startupConfig,
        ...(req.modelServiceId !== undefined && opts?.modelApplied !== undefined
          ? { modelApplied: opts.modelApplied }
          : {}),
        ...(opts?.parentSessionPersisted !== undefined
          ? { parentSessionPersisted: opts.parentSessionPersisted }
          : {}),
      };
    },
    updateSessionMetadata: (
      sessionId: string,
      metadata: {
        displayName?: string;
        titleSource?: 'manual' | 'auto';
      },
    ) => {
      names.push({ sessionId, ...metadata });
      return metadata;
    },
    getSessionLastEventId: () => 0,
    getSessionPendingPermissionIds: () => opts?.pendingPermissionIds ?? [],
    getSessionEventEpoch: () => 'fake-epoch',
    resumeSession: async (req: {
      sessionId: string;
      workspaceCwd: string;
      parentSessionId?: string;
    }) => {
      operations.push(`resume:${req.sessionId}`);
      resumes.push(req);
      await opts?.beforeResumeSession?.();
      if (opts?.resumable?.includes(req.sessionId)) {
        return {
          sessionId: opts.resumedAs?.[req.sessionId] ?? req.sessionId,
          workspaceCwd: req.workspaceCwd,
          clientId: `follow-up-${resumes.length}`,
          attached: !opts.notLive?.includes(req.sessionId),
          state: {},
        };
      }
      if (req.sessionId !== opts?.reapedParentSessionId) {
        throw new SessionNotFoundError(req.sessionId);
      }
      if (opts?.resumeSessionRejects) {
        throw new Error(opts.resumeSessionRejects);
      }
      parentRestored = true;
      return {
        sessionId: req.sessionId,
        workspaceCwd: req.workspaceCwd,
        attached: opts?.reapedParentAttached ?? false,
        clientId: 'recovery-client',
        ...(opts?.reapedParentHasActivePrompt
          ? {
              hasActivePrompt: true,
              ...(opts.reapedParentCurrentCwd
                ? { currentCwd: opts.reapedParentCurrentCwd }
                : {}),
            }
          : {}),
        state: {},
      };
    },
    changeSessionCwd: async (
      sessionId: string,
      req: {
        path: string;
        allowedRoots?: readonly string[];
        managedRelocation?: 'live-conversation';
      },
    ) => {
      operations.push(`change:${sessionId}`);
      relocations.push({ sessionId, ...req });
      return {
        previousCwd: '/tmp/ws',
        newCwd:
          sessionId === opts?.rejectRelocationForSessionId
            ? `${req.path}-rejected`
            : req.path,
        warnings: [],
      };
    },
    killSession: async (sessionId: string) => {
      operations.push(`kill:${sessionId}`);
      kills.push(sessionId);
      const killed = opts?.killSessionResult ?? true;
      if (killed) closedSessions.add(sessionId);
      return killed;
    },
    // Present so a rollback mark cannot fail silently inside its swallowing
    // catch — the production bridge always implements it.
    markSessionCatalogChanged: vi.fn(),
    detachClient: async (sessionId: string, clientId?: string) => {
      operations.push(`detach:${sessionId}`);
      detaches.push({ sessionId, ...(clientId ? { clientId } : {}) });
    },
    sendPrompt: (
      sessionId: string,
      req: { prompt: Array<{ type: string; text?: string }>; _meta?: unknown },
      _signal: unknown,
      ctx?: {
        promptId?: string;
        onPromptAdmitted?: () => void;
        onPromptDispatched?: () => void;
        onPromptWriteStarted?: () => void;
        dispatchSignal?: AbortSignal;
        assertCanDispatch?: () => void;
        expectedApprovalMode?: ApprovalMode;
        approvalModeBeforeStart?: ApprovalMode;
        userPrompt?: true;
        promptSource?: unknown;
      },
    ) => {
      capturedPromptId = ctx?.promptId ?? '';
      const dispatch = () => {
        opts?.beforePromptDispatch?.();
        ctx?.dispatchSignal?.throwIfAborted();
        ctx?.assertCanDispatch?.();
        ctx?.onPromptWriteStarted?.();
        promptMetas.push(req._meta);
        promptContexts.push({
          userPrompt: ctx?.userPrompt,
          promptSource: ctx?.promptSource,
        });
        prompts.push({
          sessionId,
          promptId: ctx?.promptId ?? '',
          text: req.prompt.map((p) => p.text ?? '').join(''),
          ...(ctx?.expectedApprovalMode
            ? { expectedApprovalMode: ctx.expectedApprovalMode }
            : {}),
          ...(ctx?.approvalModeBeforeStart
            ? { approvalModeBeforeStart: ctx.approvalModeBeforeStart }
            : {}),
        });
        if (opts?.sendPromptRejects) {
          return Promise.reject(new Error(opts.sendPromptRejects));
        }
        ctx?.onPromptDispatched?.();
        // Never resolves — the first-turn result comes from the event stream.
        return new Promise(() => {});
      };
      if (!opts?.sendPromptRejects) ctx?.onPromptAdmitted?.();
      return opts?.beforeQueuedDispatch
        ? opts.beforeQueuedDispatch().then(dispatch)
        : dispatch();
    },
    closeSession: (
      sessionId: string,
      _context?: unknown,
      closeOpts?: { closeIfUnheld?: boolean },
    ) => {
      closes.push(sessionId);
      const state = opts?.closeSessionState;
      if (state?.fail === 'sync') throw new Error('closeSession exploded');
      if (state?.fail === 'async') {
        return Promise.reject(new Error('closeSession rejected'));
      }
      if (opts?.closeSessionHangs) return new Promise<void>(() => {});
      if (opts?.closeSessionHangsOn?.includes(sessionId)) {
        return new Promise<void>((resolve) => {
          hangCloseRelease = resolve;
        });
      }
      if (opts?.closeSessionFails === 'sync') {
        throw new Error('closeSession exploded');
      }
      if (opts?.closeSessionFails === 'async') {
        return Promise.reject(new Error('closeSession rejected'));
      }
      const override = opts?.liveSessionSummaries?.get(sessionId);
      const notLive =
        override === null ||
        closedSessions.has(sessionId) ||
        (opts?.notLive?.includes(sessionId) ?? false);
      if (notLive && opts?.closeThrowsWhenNotLive) {
        // The real bridge throws SessionNotFoundError for unknown ids —
        // the normal outcome for an idle-reaped entry.
        throw new SessionNotFoundError(sessionId);
      }
      // The launcher holds the first registration; a second attached
      // client makes a conditional close a silent no-close, modelled on
      // the real bridge's closeIfUnheld path.
      const clientCount =
        override !== null && override !== undefined
          ? (override.clientCount ?? 1)
          : 1;
      if (closeOpts?.closeIfUnheld === true && clientCount > 1) {
        return Promise.resolve();
      }
      closedSessions.add(sessionId);
      if (opts?.closeSessionFails === 'not-found') {
        throw new SessionNotFoundError(sessionId);
      }
      // A successful close tears the live entry down — model the real bridge
      // so the TTL pre-removal re-validation sees the session gone.
      if (opts?.liveSessionSummaries?.has(sessionId)) {
        opts.liveSessionSummaries.set(sessionId, null);
      }
      if (opts?.reviveAfterClose?.includes(sessionId)) {
        // A revival that bypasses the lifecycle lane re-created the live
        // entry between the close and the unlink. A fixed fresh stamp: the
        // revival's activity is newer than the armed clock, so a later sweep
        // restarts it. Literal timestamps — the TTL describe's `OLD`/`Date`
        // are out of scope in this module-level helper.
        closedSessions.delete(sessionId);
        opts?.liveSessionSummaries?.set(sessionId, {
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:01.000Z',
        });
      }
      return Promise.resolve();
    },
    // Present so a TTL attachment cleanup cannot fail silently inside its
    // swallowing catch — the production bridge always implements it.
    deleteSessionAttachments: (sessionId: string) => {
      attachmentDeletions.push(sessionId);
      return Promise.resolve();
    },
    enqueueBackgroundNotification: async (
      sessionId: string,
      notification: {
        displayText: string;
        modelText: string;
        taskId: string;
        status: string;
        kind: string;
      },
    ) => {
      operations.push(`notify:${sessionId}`);
      if (sessionId === opts?.reapedParentSessionId && !parentRestored) {
        throw new SessionNotFoundError(sessionId);
      }
      await opts?.beforeNotificationAck?.();
      const accepted = opts?.notificationAcks?.[notificationAttempt++] ?? true;
      if (accepted) notifications.push({ sessionId, notification });
      return { sessionId, accepted };
    },
    async *subscribeEvents(
      sessionId: string,
      o?: { signal?: AbortSignal; lastEventId?: number },
    ) {
      subscribeCalls++;
      subscriptions.push({
        sessionId,
        ...(o?.lastEventId !== undefined ? { lastEventId: o.lastEventId } : {}),
      });
      if (sessionId === opts?.reapedParentSessionId) {
        const delivered = notifications.find(
          (item) => item.sessionId === sessionId,
        );
        if (!delivered) return;
        try {
          yield {
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { text: delivered.notification.displayText },
                _meta: {
                  source: 'background_notification',
                  backgroundTask: { taskId: delivered.notification.taskId },
                },
              },
            },
          };
          yield {
            type: 'background_notification_turn_complete',
            data: { sessionId, reason: 'end_turn' },
          };
        } finally {
          parentObserverClosures.push(delivered.notification.taskId);
        }
        return;
      }
      const evs = opts?.events ? opts.events(capturedPromptId) : [];
      for (const e of evs) {
        if (o?.signal?.aborted) return;
        yield e;
      }
      if (opts?.blockAfterEvents) {
        await new Promise<void>((resolve) => {
          if (o?.signal) {
            o.signal.addEventListener('abort', () => resolve(), { once: true });
          }
        });
      }
    },
  };
  return {
    bridge: bridge as unknown as AcpSessionBridge,
    spawns,
    prompts,
    promptMetas,
    promptContexts,
    externalRecords,
    names,
    closes,
    relocations,
    kills,
    detaches,
    attachmentDeletions,
    resumes,
    operations,
    notifications,
    parentObserverClosures,
    workspaceEvents,
    subscriptions,
    modeChanges,
    changeApprovalMode,
    subscribeCalls: () => subscribeCalls,
    releaseCloseHang: () => {
      hangCloseRelease?.();
    },
  };
}
