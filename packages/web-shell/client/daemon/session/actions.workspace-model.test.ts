/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonTranscriptStore } from '@qwen-code/sdk/daemon';
import { createAndAttachSessionForPrompt } from '../../utils/sessionPreparation';
import { createAcceptedPermissionTracker } from './accepted-permissions';
import { createDaemonSessionActions } from './actions';
import type { DaemonConnectionState } from './types';

function createSession(sessionId: string) {
  return {
    sessionId,
    clientId: `client-${sessionId}`,
    workspaceCwd: '/workspace',
    detach: vi.fn(async () => undefined),
  };
}

function createWorkspaceModelHarness(
  opts: {
    createDetachedSession?: ReturnType<typeof vi.fn>;
    createDetachedStandaloneSession?: ReturnType<typeof vi.fn>;
  } = {},
) {
  let connection: DaemonConnectionState = {
    status: 'connected',
    sessionContext: { kind: 'workspace', cwd: '/workspace' },
  };
  const createDetachedSession = opts.createDetachedSession ?? vi.fn();
  const createDetachedStandaloneSession =
    opts.createDetachedStandaloneSession ?? vi.fn();
  const actions = createDaemonSessionActions({
    store: { reset: vi.fn() } as unknown as DaemonTranscriptStore,
    sessionRef: { current: undefined },
    activePromptsRef: { current: new Map() },
    settledPromptsRef: { current: new Map() },
    pendingSessionLoadRef: { current: undefined },
    pendingSessionLoadIdRef: { current: 0 },
    sessionConfigGeneration: new WeakMap(),
    sessionRecoveryGeneration: new WeakMap(),
    heartbeatSupportedRef: { current: false },
    manualSessionClearRef: { current: false },
    pendingStrictDetachRef: { current: undefined },
    skipNextCleanupDetachSessionRef: { current: undefined },
    passiveAssistantDoneTimerRef: { current: undefined },
    daemonActivePromptRef: { current: undefined },
    settleRestoredActivePrompt: vi.fn(),
    flushTranscript: vi.fn(),
    getCreateSessionRequest: () => ({ workspaceCwd: '/workspace' }),
    createDetachedSession,
    createDetachedStandaloneSession,
    restoreDetachedWorktreeSession: vi.fn(),
    loadDetachedSession: vi.fn(),
    getDefaultSessionContext: () => undefined,
    getConnection: () => connection,
    getPromptStatus: () => 'idle',
    getEventDetailMode: () => 'full',
    hasSessionActivePrompt: () => false,
    resetCurrentSessionActivePrompt: vi.fn(),
    abortEventStream: vi.fn(),
    restartEventStream: vi.fn(),
    isEventStreamLive: () => true,
    isPageHidden: () => false,
    detachSessionOnPageHide: vi.fn(),
    beginSessionCreate: vi.fn(() => vi.fn()),
    retainSessionForPageHide: vi.fn(),
    getCapabilities: () => undefined,
    acceptedPermissions: createAcceptedPermissionTracker(),
    addNotice: vi.fn(),
    setConnection: (updater) => {
      connection =
        typeof updater === 'function' ? updater(connection) : updater;
    },
    setPromptStatus: vi.fn(),
    setRestoreSessionId: vi.fn(),
    setRestoreSessionContext: vi.fn(),
    setRestoreMode: vi.fn(),
    setRestoreSessionNonce: vi.fn(),
    setAttachSessionNonce: vi.fn(),
    setNewSessionNonce: vi.fn(),
  });
  return { actions, getConnection: () => connection };
}

describe('workspace model at create', () => {
  it('forwards a per-call model for workspace creation', async () => {
    const nextSession = createSession('session-b');
    const createDetachedSession = vi.fn(async () => nextSession);
    const createDetachedStandaloneSession = vi.fn();
    const { actions } = createWorkspaceModelHarness({
      createDetachedSession,
      createDetachedStandaloneSession,
    });

    await expect(
      actions.createSession({ modelServiceId: 'qwen3.8-max(USE_OPENAI)' }),
    ).resolves.toBe(nextSession);
    expect(createDetachedSession).toHaveBeenCalledWith('/workspace', {
      modelServiceId: 'qwen3.8-max(USE_OPENAI)',
    });
    expect(createDetachedStandaloneSession).not.toHaveBeenCalled();
  });

  it('creates a workspace session from a model-only preparation through the real createSession guard', async () => {
    const nextSession = createSession('session-b');
    Object.assign(nextSession, { modelApplied: true });
    const createDetachedSession = vi.fn(async () => nextSession);
    const { actions, getConnection } = createWorkspaceModelHarness({
      createDetachedSession,
    });

    await createAndAttachSessionForPrompt({
      sessionActions: {
        ...actions,
        attachSession: vi.fn(async () => {}),
      },
      modelId: 'qwen4-max',
      supportsSessionStartupConfig: true,
      workspaceCwd: '/workspace',
      sessionContext: { kind: 'workspace', cwd: '/workspace' },
      getCurrentSessionId: () => getConnection().sessionId,
    });

    expect(createDetachedSession).toHaveBeenCalledWith(
      '/workspace',
      expect.objectContaining({ modelServiceId: 'qwen4-max' }),
    );
    expect(createDetachedSession).toHaveBeenCalledWith(
      '/workspace',
      expect.not.objectContaining({ startupConfig: expect.anything() }),
    );
  });
});
