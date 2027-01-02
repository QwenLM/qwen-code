/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, vi } from 'vitest';
import {
  InvalidSessionMetadataError,
  SessionNotFoundError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionExecutionSnapshot,
  BridgeSessionSummary,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { SessionStartupConfig } from '@qwen-code/acp-bridge/sessionStartupConfig';
import type { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { SESSION_TITLE_MAX_LENGTH } from '@qwen-code/qwen-code-core/services/sessionService.js';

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
  /** Canonical id `resumeSession` reports for a reaped parent. */
  reapedParentResumedAs?: string;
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
}) {
  const closedSessions = new Set<string>();
  const overrideTitles: Record<string, string> = {};
  const overrideSources: Record<string, 'manual' | 'auto'> = {};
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
      label?: string;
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
      if (closedSessions.has(sessionId))
        throw new SessionNotFoundError(sessionId);
      if (opts?.notLive?.includes(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      return {
        sessionId,
        parentSessionId: opts?.restoredCallerParents?.[sessionId],
        sourceType: opts?.callerSourceTypes?.[sessionId],
        sourceId: opts?.sourceIds?.[sessionId],
        displayName: overrideTitles[sessionId] ?? opts?.titles?.[sessionId],
        ...(overrideSources[sessionId] !== undefined
          ? { titleSource: overrideSources[sessionId] }
          : {}),
        ...opts?.sessionSummaries?.[sessionId],
      };
    },
    getSessionExecutionSnapshot: (sessionId: string) =>
      opts?.sessionExecution?.[sessionId] ?? {
        workspaceCwd: '/tmp/ws',
        effectiveCwd: '/tmp/ws',
      },
    registerSessionSource: vi.fn().mockResolvedValue(undefined),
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
      approvalMode?: string;
    }) => {
      spawns.push(req);
      const sessionId = `sub-${++n}`;
      // A real bridge boots the child on the mode the spawn asked for, and
      // reports it back through the context status. The launcher reads that
      // reported mode when it joins caller and target, so the fake must apply
      // the requested mode or a cross-workspace test cannot see what the
      // launcher forwarded.
      if (req.approvalMode !== undefined) {
        approvalModes.set(sessionId, req.approvalMode);
      }
      return {
        sessionId,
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
      if (metadata.displayName !== undefined) {
        if (
          metadata.displayName.trim() === '' ||
          metadata.displayName.length > SESSION_TITLE_MAX_LENGTH
        ) {
          throw new InvalidSessionMetadataError(
            'displayName',
            `must be 1-${SESSION_TITLE_MAX_LENGTH} characters`,
          );
        }
        const currentTitle =
          overrideTitles[sessionId] ?? opts?.titles?.[sessionId];
        if (metadata.displayName !== currentTitle) {
          overrideTitles[sessionId] = metadata.displayName;
          overrideSources[sessionId] = metadata.titleSource ?? 'manual';
        }
      }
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
      if (
        !opts?.reapedParentSessionId ||
        req.sessionId.toLowerCase() !== opts.reapedParentSessionId.toLowerCase()
      ) {
        throw new SessionNotFoundError(req.sessionId);
      }
      if (opts?.resumeSessionRejects) {
        throw new Error(opts.resumeSessionRejects);
      }
      parentRestored = true;
      return {
        sessionId: opts.reapedParentResumedAs ?? req.sessionId,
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
    closeSession: (sessionId: string) => {
      closes.push(sessionId);
      if (opts?.closeSessionHangs) return new Promise<void>(() => {});
      if (opts?.closeSessionFails === 'sync') {
        throw new Error('closeSession exploded');
      }
      if (opts?.closeSessionFails === 'async') {
        return Promise.reject(new Error('closeSession rejected'));
      }
      closedSessions.add(sessionId);
      if (opts?.closeSessionFails === 'not-found') {
        throw new SessionNotFoundError(sessionId);
      }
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
      if (
        opts?.reapedParentSessionId &&
        sessionId.toLowerCase() === opts.reapedParentSessionId.toLowerCase() &&
        !parentRestored
      ) {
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
    registerSessionSource: bridge.registerSessionSource,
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
    resumes,
    operations,
    notifications,
    parentObserverClosures,
    workspaceEvents,
    subscriptions,
    modeChanges,
    changeApprovalMode,
    subscribeCalls: () => subscribeCalls,
  };
}

export function expectLocalSource(
  parent: ReturnType<typeof makeFakeBridge>,
  workspaceCwd: string,
  sessionId: string,
) {
  expect(parent.registerSessionSource).toHaveBeenCalledExactlyOnceWith(
    'caller',
    expect.objectContaining({
      locator: { type: 'session', scope: 'local', workspaceCwd, sessionId },
      acceptedAt: expect.any(String),
    }),
  );
}
