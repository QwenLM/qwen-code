// @vitest-environment jsdom
import {
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  overloadPauseStub,
  renderApp,
  testState,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

describe('leaving a standalone session for deletion', () => {
  it.each([false, true])(
    'requires the attached standalone session to detach before sidebar deletion (overload paused: %s)',
    async (paused) => {
      overloadPauseStub.paused = paused;
      mockConnection.sessionContext = { kind: 'standalone' };
      mockConnection.workspaceCwd = '';
      mockConnection.capabilities.features = ['standalone_sessions_v1'];
      mockWorkspace.capabilities = {
        features: ['standalone_sessions_v1'],
        workspaces: [],
      } as typeof mockWorkspace.capabilities;
      const onToast = vi.fn();
      renderApp({ onToast });
      await flush();

      const leave = testState.latestLeaveCurrentStandaloneForDelete;
      expect(leave).toBeTypeOf('function');
      mockConnection.loadingTranscript = true;
      expect(await leave?.('another-session')).toBe(false);
      mockConnection.loadingTranscript = false;
      expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
      expect(onToast).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('Deletion was cancelled'),
      );

      let left = false;
      await act(async () => {
        left = (await leave?.('session-1')) ?? false;
      });
      expect(left).toBe(true);
      expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
        requireDetachSessionId: 'session-1',
      });
      expect(mockSessionActions.createSession).not.toHaveBeenCalled();
    },
  );

  it('stops sidebar deletion when the required standalone detach fails', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['standalone_sessions_v1'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [],
    } as typeof mockWorkspace.capabilities;
    mockSessionActions.clearSession.mockRejectedValueOnce(
      new Error('detach failed'),
    );
    const onToast = vi.fn();
    renderApp({ onToast });
    await flush();

    let left = true;
    await act(async () => {
      left =
        (await testState.latestLeaveCurrentStandaloneForDelete?.(
          'session-1',
        )) ?? true;
    });
    expect(left).toBe(false);
    expect(onToast).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('Nothing was deleted'),
    );
  });

  it('does not leave a standalone chat that became active after its list loaded', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['standalone_sessions_v1'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [],
    } as typeof mockWorkspace.capabilities;
    const onToast = vi.fn();
    const { container, rerender } = renderApp({ onToast });
    await flush();
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-current-session-running'),
    ).toBe('false');

    act(() => {
      testState.streamingState = 'responding';
      rerender();
    });
    await flush();
    expect(
      container
        .querySelector('[data-testid="sidebar"]')
        ?.getAttribute('data-current-session-running'),
    ).toBe('true');

    let left = true;
    await act(async () => {
      left =
        (await testState.latestLeaveCurrentStandaloneForDelete?.(
          'session-1',
        )) ?? true;
    });
    expect(left).toBe(false);
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('warning', expect.any(String));
  });

  it('does not finish a standalone deletion after another session is opened', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['standalone_sessions_v1'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [],
    } as typeof mockWorkspace.capabilities;
    const clear = deferred<void>();
    mockSessionActions.clearSession.mockReturnValueOnce(clear.promise);
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();

    let leaving!: Promise<boolean>;
    act(() => {
      leaving = testState.latestLeaveCurrentStandaloneForDelete!('session-1');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
        requireDetachSessionId: 'session-1',
      });
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="load-standalone-session"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => clear.resolve());

    expect(await leaving).toBe(false);
    expect(onToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Deletion was cancelled'),
    );
  });

  it.each([undefined, 'replacement-session'])(
    'does not leave a settled attachment %s to delete a different session',
    async (sessionId) => {
      mockConnection.sessionId = sessionId;
      const onToast = vi.fn();
      renderApp({ onToast });
      await flush();
      expect(
        await testState.latestLeaveCurrentStandaloneForDelete?.('session-a'),
      ).toBe(true);
      expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
      expect(onToast).not.toHaveBeenCalled();
    },
  );

  it.each([
    { status: 'connecting' },
    { error: 'Unauthorized' },
    { loadingTranscript: true },
    { catchingUp: true },
    { sessionId: 'replacement-session', clientId: undefined },
  ])(
    'does not certify a missing deletion attachment during %j',
    async (state) => {
      mockConnection.sessionId = undefined;
      Object.assign(mockConnection, state);
      renderApp();
      await flush();
      expect(
        await testState.latestLeaveCurrentStandaloneForDelete?.('session-a'),
      ).toBe(false);
      expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
    },
  );

  it('allows a stable draft to retry deletion after a successful superseded detach', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.capabilities.features = ['standalone_sessions_v1'];
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [],
    } as typeof mockWorkspace.capabilities;
    const clear = deferred<void>();
    mockSessionActions.clearSession.mockReturnValueOnce(clear.promise);
    const onToast = vi.fn();
    const { container, rerender } = renderApp({ onToast });
    await flush();

    let leaving!: Promise<boolean>;
    act(() => {
      leaving = testState.latestLeaveCurrentStandaloneForDelete!('session-1');
    });
    await vi.waitFor(() => {
      expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
        requireDetachSessionId: 'session-1',
      });
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="load-standalone-session"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => clear.resolve());

    expect(await leaving).toBe(false);
    act(() => {
      mockConnection.sessionId = undefined;
      rerender();
    });
    await flush();
    let retry: boolean | undefined;
    await act(async () => {
      retry =
        await testState.latestLeaveCurrentStandaloneForDelete?.('session-1');
    });
    expect(retry).toBe(true);
    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(onToast).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('Deletion was cancelled'),
    );
  });
});
