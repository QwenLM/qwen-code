import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import type { DaemonConnectionState } from './types';
import {
  createActionsHarness,
  createDeferred,
  createMockSession,
  reasoningConfigOptions,
  workspaceProvidersStatus,
} from '../../test/daemon-session-actions';

describe('strict session clear', () => {
  it.each(['success', 'failure', 'replacement'] as const)(
    'invalidates generated UI only after an owned strict detach (%s)',
    async (outcome) => {
      const session = createMockSession('original');
      const detach = createDeferred<void>();
      session.detach.mockReturnValue(detach.promise);
      const onGeneratedUiInvalidated = vi.fn();
      const h = createActionsHarness({
        session,
        onGeneratedUiInvalidated,
        connection: {
          status: 'connected',
          sessionContext: { kind: 'standalone' },
          sessionId: session.sessionId,
          clientId: session.clientId,
        },
      });
      const result = h.actions
        .clearSession({ requireDetachSessionId: session.sessionId })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(session.detach).toHaveBeenCalledOnce();
      expect(onGeneratedUiInvalidated).not.toHaveBeenCalled();
      expect(h.sessionRef.current).toBe(session);
      expect(h.store.reset).not.toHaveBeenCalled();
      if (outcome === 'replacement') {
        h.sessionRef.current = createMockSession(
          'replacement',
        ) as unknown as DaemonSessionClient;
      }
      if (outcome === 'failure') detach.reject(new Error('detach refused'));
      else detach.resolve();
      if (outcome === 'success') {
        expect(await result).toBeUndefined();
        expect(onGeneratedUiInvalidated).toHaveBeenCalledExactlyOnceWith(
          session,
          'cleared',
        );
        expect(h.sessionRef.current).toBeUndefined();
        expect(h.store.reset).toHaveBeenCalledOnce();
      } else {
        expect(await result).toEqual(
          new Error(
            outcome === 'failure'
              ? 'detach refused'
              : 'Current session changed during detach',
          ),
        );
        expect(onGeneratedUiInvalidated).not.toHaveBeenCalled();
        expect(h.store.reset).not.toHaveBeenCalled();
        if (outcome === 'failure') expect(h.sessionRef.current).toBe(session);
        else expect(h.sessionRef.current?.sessionId).toBe('replacement');
      }
    },
  );

  it('waits for the specified session to detach before completing a strict clear', async () => {
    const session = createMockSession('session-a');
    const detach = createDeferred<void>();
    session.detach.mockReturnValueOnce(detach.promise);
    const manualSessionClearRef = { current: false };
    const { actions, getConnection, sessionRef, store } = createActionsHarness({
      connection: {
        status: 'connected',
        sessionId: session.sessionId,
        clientId: session.clientId,
      },
      session,
      manualSessionClearRef,
    });

    let completed = false;
    const clearing = actions
      .clearSession({ requireDetachSessionId: session.sessionId })
      .then(() => {
        completed = true;
      });
    await vi.waitFor(() => expect(session.detach).toHaveBeenCalledOnce());
    expect(completed).toBe(false);
    expect(manualSessionClearRef.current).toBeTruthy();
    expect(getConnection()).toMatchObject({
      sessionId: session.sessionId,
      clientId: session.clientId,
    });
    expect(sessionRef.current).toBe(session);
    expect(store.reset).not.toHaveBeenCalled();

    detach.resolve();
    await clearing;
    expect(completed).toBe(true);
    expect(getConnection().sessionId).toBeUndefined();
    expect(getConnection().clientId).toBeUndefined();
    expect(sessionRef.current).toBeUndefined();
    expect(session.detach).toHaveBeenCalledOnce();
    expect(store.reset).toHaveBeenCalledOnce();
  });

  it('rejects a strict clear when the target changed or detach failed', async () => {
    const session = createMockSession('session-a');
    const manualSessionClearRef = { current: false };
    const { actions, getConnection, sessionRef, store } = createActionsHarness({
      connection: {
        status: 'connected',
        sessionId: session.sessionId,
        clientId: session.clientId,
      },
      session,
      manualSessionClearRef,
    });

    await expect(
      actions.clearSession({ requireDetachSessionId: 'session-b' }),
    ).rejects.toThrow('Current session changed before detach');
    expect(session.detach).not.toHaveBeenCalled();
    expect(getConnection().sessionId).toBe('session-a');

    session.detach.mockRejectedValueOnce(new Error('detach failed'));
    await expect(
      actions.clearSession({ requireDetachSessionId: session.sessionId }),
    ).rejects.toThrow('detach failed');
    expect(getConnection().sessionId).toBe(session.sessionId);
    expect(getConnection().clientId).toBe(session.clientId);
    expect(sessionRef.current).toBe(session);
    expect(store.reset).not.toHaveBeenCalled();
    expect(manualSessionClearRef.current).toBe(false);

    await actions.clearSession({ requireDetachSessionId: session.sessionId });
    expect(session.detach).toHaveBeenCalledTimes(2);
    expect(getConnection().sessionId).toBeUndefined();
    expect(getConnection().clientId).toBeUndefined();
    expect(sessionRef.current).toBeUndefined();
    expect(store.reset).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'releases failed strict clear intent after recovery clears the handle (connection cleared: %s)',
    async (connectionCleared) => {
      const session = createMockSession('session-a');
      const detach = createDeferred<void>();
      session.detach.mockReturnValueOnce(detach.promise);
      const manualSessionClearRef = { current: false };
      const { actions, sessionRef, replaceConnection, store } =
        createActionsHarness({
          connection: {
            status: 'connected',
            sessionId: session.sessionId,
            clientId: session.clientId,
          },
          session,
          manualSessionClearRef,
        });
      const rejected = vi.fn();
      const clearing = actions
        .clearSession({
          requireDetachSessionId: session.sessionId,
        })
        .catch(rejected);
      sessionRef.current = undefined;
      if (connectionCleared) replaceConnection({ status: 'error' });
      detach.reject(new Error('detach failed'));
      await clearing;
      expect(rejected).toHaveBeenCalledExactlyOnceWith(
        new Error('detach failed'),
      );

      expect(manualSessionClearRef.current).toBe(false);
      expect(store.reset).not.toHaveBeenCalled();
    },
  );

  it('does not undo a newer clear when an older strict detach fails', async () => {
    const session = createMockSession('session-a');
    const detach = createDeferred<void>();
    session.detach.mockReturnValueOnce(detach.promise);
    const manualSessionClearRef = { current: false };
    const { actions, sessionRef, getConnection } = createActionsHarness({
      connection: {
        status: 'connected',
        sessionId: session.sessionId,
        clientId: session.clientId,
      },
      session,
      manualSessionClearRef,
    });
    const rejected = vi.fn();
    const clearing = actions
      .clearSession({
        requireDetachSessionId: session.sessionId,
      })
      .catch(rejected);
    sessionRef.current = undefined;
    await actions.clearSession();
    detach.reject(new Error('detach failed'));
    await clearing;
    expect(rejected).toHaveBeenCalledExactlyOnceWith(
      new Error('detach failed'),
    );

    expect(manualSessionClearRef.current).toBe(true);
    expect(getConnection().sessionId).toBeUndefined();
  });

  it('preserves the attachment when a strict detach times out', async () => {
    vi.useFakeTimers();
    const session = createMockSession('session-a');
    const detach = createDeferred<void>();
    session.detach.mockReturnValueOnce(detach.promise);
    const { actions, getConnection, sessionRef, store } = createActionsHarness({
      connection: {
        status: 'connected',
        sessionId: session.sessionId,
        clientId: session.clientId,
      },
      session,
    });
    try {
      const rejected = vi.fn();
      const clearing = actions
        .clearSession({ requireDetachSessionId: session.sessionId })
        .catch(rejected);
      await vi.advanceTimersByTimeAsync(30_000);
      await clearing;
      expect(rejected).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: 'Clear session timed out after 30000ms',
        }),
      );
      expect(getConnection()).toMatchObject({
        sessionId: session.sessionId,
        clientId: session.clientId,
      });
      expect(sessionRef.current).toBe(session);
      expect(store.reset).not.toHaveBeenCalled();
      detach.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(sessionRef.current).toBe(session);
      expect(store.reset).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      detach.resolve();
      vi.useRealTimers();
    }
  });

  it('does not clear a replacement attachment after strict detach completes', async () => {
    const session = createMockSession('session-a');
    const replacement = createMockSession('session-b');
    const manualSessionClearRef = { current: false };
    const detach = createDeferred<void>();
    session.detach.mockReturnValueOnce(detach.promise);
    const { actions, getConnection, replaceConnection, sessionRef, store } =
      createActionsHarness({
        connection: {
          status: 'connected',
          sessionId: session.sessionId,
          clientId: session.clientId,
        },
        session,
        manualSessionClearRef,
      });

    const rejected = vi.fn();
    const clearing = actions
      .clearSession({ requireDetachSessionId: session.sessionId })
      .catch(rejected);
    sessionRef.current = replacement as unknown as DaemonSessionClient;
    const replacementConnection: DaemonConnectionState = {
      status: 'connected',
      sessionId: replacement.sessionId,
      clientId: replacement.clientId,
    };
    replaceConnection(replacementConnection);
    detach.resolve();
    await clearing;

    expect(rejected).toHaveBeenCalledExactlyOnceWith(
      new Error('Current session changed during detach'),
    );
    expect(session.detach).toHaveBeenCalledOnce();
    expect(replacement.detach).not.toHaveBeenCalled();
    expect(sessionRef.current).toBe(replacement);
    expect(getConnection()).toBe(replacementConnection);
    expect(store.reset).not.toHaveBeenCalled();
    expect(manualSessionClearRef.current).toBe(false);
  });

  it('rejects a strict clear when the connection attachment changed', async () => {
    const session = createMockSession('session-a');
    const manualSessionClearRef = { current: false };
    const { actions, replaceConnection } = createActionsHarness({
      connection: {
        status: 'connected',
        sessionId: session.sessionId,
        clientId: session.clientId,
      },
      session,
      manualSessionClearRef,
    });

    replaceConnection({
      status: 'connected',
      sessionId: 'session-b',
      clientId: session.clientId,
    });
    await expect(
      actions.clearSession({ requireDetachSessionId: session.sessionId }),
    ).rejects.toThrow('Current session changed before detach');

    replaceConnection({
      status: 'connected',
      sessionId: session.sessionId,
      clientId: 'another-client',
    });
    await expect(
      actions.clearSession({ requireDetachSessionId: session.sessionId }),
    ).rejects.toThrow('Current session attachment is not ready for detach');
    expect(session.detach).not.toHaveBeenCalled();
    expect(manualSessionClearRef.current).toBe(false);
  });

  it('rejects a strict clear without a client id instead of accepting a no-op detach', async () => {
    const session = createMockSession('session-a');
    Object.assign(session, { clientId: undefined });
    const { actions, getConnection } = createActionsHarness({
      connection: { status: 'connected', sessionId: session.sessionId },
      session,
    });

    await expect(
      actions.clearSession({ requireDetachSessionId: session.sessionId }),
    ).rejects.toThrow('Current session attachment is not ready for detach');
    expect(session.detach).not.toHaveBeenCalled();
    expect(getConnection().sessionId).toBe(session.sessionId);
  });

  it('does not detach a replaced session after a strict clear waits for persistence', async () => {
    const session = createMockSession('session-a');
    const replacement = createMockSession('session-b');
    const persisted = createDeferred<{
      configOptions: ReturnType<typeof reasoningConfigOptions>;
      persisted: boolean;
    }>();
    session.setConfigOption.mockReturnValueOnce(persisted.promise);
    const manualSessionClearRef = { current: false };
    const { actions, getConnection, replaceConnection, sessionRef } =
      createActionsHarness({
        connection: {
          status: 'connected',
          sessionId: session.sessionId,
          clientId: session.clientId,
          currentModel: 'qwen3.8-max',
          providers: workspaceProvidersStatus('low'),
        },
        session,
        manualSessionClearRef,
      });

    const update = actions.setReasoningEffort('medium', { persist: true });
    const clearing = actions.clearSession({
      requireDetachSessionId: session.sessionId,
    });
    sessionRef.current = replacement as unknown as DaemonSessionClient;
    replaceConnection({
      status: 'connected',
      sessionId: replacement.sessionId,
      clientId: replacement.clientId,
    });
    persisted.resolve({
      configOptions: reasoningConfigOptions('medium'),
      persisted: true,
    });

    await update;
    await expect(clearing).rejects.toThrow(
      'Current session changed before detach',
    );
    expect(session.detach).not.toHaveBeenCalled();
    expect(replacement.detach).not.toHaveBeenCalled();
    expect(getConnection().sessionId).toBe(replacement.sessionId);
    expect(manualSessionClearRef.current).toBe(false);
  });
});
