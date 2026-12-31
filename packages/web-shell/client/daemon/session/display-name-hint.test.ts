/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionClient,
  DaemonTranscriptStore,
} from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogStore,
  rememberSessionDisplayName,
} from '../../session-catalog/session-catalog-store';
import { createAcceptedPermissionTracker } from './accepted-permissions';
import {
  createDaemonSessionActions,
  getConnectionAfterSessionClear,
} from './actions';
import {
  getActiveSessionDisplayName,
  getConnectedDisplayNameFields,
  getSessionDisplayName,
  updateConnectionFromDaemonEvent,
} from './mappers';
import type { DaemonConnectionState, PendingSessionLoad } from './types';

describe('displayName hydration and hint lifecycle', () => {
  it('reads displayName from ACP state first and falls back to restored session metadata', () => {
    expect(
      getSessionDisplayName(
        { displayName: 'From state' },
        { displayName: 'From session' },
      ),
    ).toBe('From state');
    expect(
      getSessionDisplayName({}, { displayName: 'Hydrated on /load' }),
    ).toBe('Hydrated on /load');
    expect(
      getSessionDisplayName({ displayName: '  ' }, { displayName: 'Trimmed' }),
    ).toBe('Trimmed');
    expect(
      getActiveSessionDisplayName({
        state: {},
        session: { displayName: 'Active session title' },
      }),
    ).toBe('Active session title');
  });

  it('retires displayNameHint when /load returns a displayName and preserves it for older daemons', () => {
    const base: DaemonConnectionState = {
      status: 'connecting',
      sessionId: 'session-b',
      displayNameHint: 'Clicked title',
      displayNameHintSessionId: 'session-b',
    };

    expect(
      getConnectedDisplayNameFields(base, {
        sessionId: 'session-b',
        state: {},
        session: { displayName: 'Authoritative title' },
      }),
    ).toEqual({
      displayName: 'Authoritative title',
      displayNameHint: undefined,
      displayNameHintSessionId: undefined,
    });

    // Older daemon omits displayName from /load: keep the matching click-time hint
    // until status/catalog sync settles.
    expect(
      getConnectedDisplayNameFields(base, {
        sessionId: 'session-b',
        state: {},
        session: {},
      }),
    ).toEqual({
      displayName: undefined,
      displayNameHint: 'Clicked title',
      displayNameHintSessionId: 'session-b',
    });

    // Mismatched sessionId must never leak the previous session's hint.
    expect(
      getConnectedDisplayNameFields(base, {
        sessionId: 'session-c',
        state: {},
        session: {},
      }),
    ).toEqual({
      displayName: undefined,
      displayNameHint: undefined,
      displayNameHintSessionId: undefined,
    });
  });

  it('clears displayNameHint on session clear and when session_metadata_updated delivers a title', () => {
    const cleared = getConnectionAfterSessionClear(
      {
        status: 'connected',
        sessionId: 'session-a',
        displayNameHint: 'Hint A',
        displayNameHintSessionId: 'session-a',
      },
      'session-a',
    );
    expect(cleared).not.toHaveProperty('displayNameHint');
    expect(cleared).not.toHaveProperty('displayNameHintSessionId');

    let state: DaemonConnectionState = {
      status: 'connected',
      sessionId: 'session-a',
      displayNameHint: 'Hint A',
      displayNameHintSessionId: 'session-a',
    };
    const setConnection = vi.fn(
      (updater: (prev: DaemonConnectionState) => DaemonConnectionState) => {
        state = updater(state);
      },
    );
    updateConnectionFromDaemonEvent(
      {
        seq: 1,
        type: 'session_metadata_updated',
        data: { sessionId: 'session-a', displayName: 'Live renamed' },
      } as never,
      setConnection,
    );
    expect(state.displayName).toBe('Live renamed');
    expect(state.displayNameHint).toBeUndefined();
    expect(state.displayNameHintSessionId).toBeUndefined();
  });

  it('resolves displayNameHint via remembered title memory for clients across workspaces and live sessions', () => {
    const client = {} as DaemonClient;
    rememberSessionDisplayName(client, 'live-9', 'Live session 9', '/ws');
    expect(
      getSessionCatalogStore(client).peekKnownSessionDisplayName(
        'live-9',
        undefined,
      ),
    ).toBe('Live session 9');
    getSessionCatalogStore(client).dispose();
  });

  it('commits explicit and catalog-remembered displayNameHint on loadSession and clears it on failure or miss', async () => {
    const client = {} as DaemonClient;
    rememberSessionDisplayName(
      client,
      'recent-1',
      'Recent list title',
      '/ws-a',
    );
    rememberSessionDisplayName(client, 'live-2', 'Live list title', '/live');

    let connection: DaemonConnectionState = {
      status: 'connected',
      sessionId: 'session-0',
      workspaceCwd: '/ws-a',
      displayNameHint: 'Old hint',
      displayNameHintSessionId: 'session-0',
    };
    const pendingSessionLoadRef: { current: PendingSessionLoad | null } = {
      current: null,
    };
    const pendingSessionLoadIdRef = { current: 0 };
    const sessionRef = {
      current: {
        sessionId: 'session-0',
        clientId: 'c-0',
        client,
        detach: vi.fn().mockResolvedValue(undefined),
      } as unknown as DaemonSessionClient,
    };
    const actions = createDaemonSessionActions({
      store: { reset: vi.fn() } as unknown as DaemonTranscriptStore,
      sessionRef,
      activePromptsRef: { current: new Map() },
      settledPromptsRef: { current: new Set() },
      pendingSessionLoadRef,
      pendingSessionLoadIdRef,
      sessionConfigGeneration: new WeakMap(),
      sessionRecoveryGeneration: new WeakMap(),
      heartbeatSupportedRef: { current: true },
      manualSessionClearRef: { current: false },
      pendingStrictDetachRef: { current: undefined },
      skipNextCleanupDetachSessionRef: { current: undefined },
      passiveAssistantDoneTimerRef: { current: undefined },
      daemonActivePromptRef: { current: undefined },
      settleRestoredActivePrompt: vi.fn(),
      flushTranscript: vi.fn(),
      getCreateSessionRequest: () => ({}),
      createDetachedSession: vi.fn(),
      createDetachedStandaloneSession: vi.fn(),
      restoreDetachedWorktreeSession: vi.fn(),
      loadDetachedSession: vi.fn(),
      getDefaultSessionContext: () => ({ kind: 'workspace', cwd: '/ws-a' }),
      getClient: () => client,
      getConnection: () => connection,
      getPromptStatus: () => 'idle',
      getEventDetailMode: () => 'compact',
      hasSessionActivePrompt: () => false,
      resetCurrentSessionActivePrompt: vi.fn(),
      abortEventStream: vi.fn(),
      restartEventStream: vi.fn(),
      isEventStreamLive: () => true,
      isPageHidden: () => false,
      detachSessionOnPageHide: vi.fn(),
      beginSessionCreate: vi.fn(),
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

    // 1. Explicit hint overrides memory.
    void actions
      .loadSession('explicit-1', {
        workspaceCwd: '/ws-a',
        displayNameHint: 'Explicit title',
      })
      .catch(() => undefined);
    expect(connection).toMatchObject({
      sessionId: 'explicit-1',
      loadingTranscript: true,
      displayNameHint: 'Explicit title',
      displayNameHintSessionId: 'explicit-1',
    });

    // 2. Omitted hint falls back to remembered workspace title (e.g. Recent/Search).
    void actions
      .loadSession('recent-1', { workspaceCwd: '/ws-a' })
      .catch(() => undefined);
    expect(connection).toMatchObject({
      sessionId: 'recent-1',
      displayNameHint: 'Recent list title',
      displayNameHintSessionId: 'recent-1',
    });

    // 3. Live session (workspaceCwd undefined) falls back to session-id title memory.
    void actions
      .loadSession('live-2', { sessionContext: { kind: 'live' } })
      .catch(() => undefined);
    expect(connection).toMatchObject({
      sessionId: 'live-2',
      workspaceCwd: undefined,
      displayNameHint: 'Live list title',
      displayNameHintSessionId: 'live-2',
    });

    // 4. Unknown target clears stale hint and load failure retires hint.
    void actions
      .loadSession('unknown-3', { workspaceCwd: '/ws-a' })
      .catch(() => undefined);
    expect(connection.displayNameHint).toBeUndefined();
    expect(connection.displayNameHintSessionId).toBeUndefined();

    const failing = actions.loadSession('failing-4', {
      workspaceCwd: '/ws-a',
      displayNameHint: 'Will fail',
    });
    expect(connection.displayNameHint).toBe('Will fail');
    pendingSessionLoadRef.current?.reject(new Error('load failed'));
    await expect(failing).rejects.toThrow('load failed');
    expect(connection.displayNameHint).toBeUndefined();
    expect(connection.displayNameHintSessionId).toBeUndefined();

    getSessionCatalogStore(client).dispose();
  });
});
