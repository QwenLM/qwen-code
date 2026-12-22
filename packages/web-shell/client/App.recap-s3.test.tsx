// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  qualifiedWorkspaceSettings,
  recapSetting,
  renderApp,
  testState,
} from './test/app-fixture';

const request = mockSessionActions.recapSession;
const answer = (text: string) => ({ kind: 'assistant', id: 'same', text });
const success = { sessionId: 'session-1', recap: 'New progress' };

async function setup(cached = true) {
  let now = 1;
  let hidden = false;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  mockConnection.capabilities.features = [
    'session_recap',
    ...(cached ? ['session_recap_cached'] : []),
  ];
  testState.settings = [
    { ...recapSetting(true), values: { effective: true, user: true } },
  ];
  mockWorkspace.capabilities = {
    workspaces: [
      { id: 'primary', cwd: '/tmp/project', primary: true },
      { id: 'secondary', cwd: '/other', primary: false },
    ],
  };
  testState.blocks = [answer('old')];
  const { container, rerender } = renderApp();
  await flush();
  function visibility(value: boolean) {
    hidden = value;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
  }
  function away(text: string, duration = 180000) {
    visibility(true);
    now += duration;
    testState.blocks = [answer(text)];
    visibility(false);
  }
  function select(id: string, text: string, cwd = '/tmp/project') {
    testState.ownerVersion++;
    mockConnection.sessionId = id;
    mockConnection.workspaceCwd = cwd;
    testState.blocks = [answer(text)];
    rerender();
  }
  return {
    away,
    visibility,
    select,
    rerender,
    advance: () => {
      now += 180000;
    },
    hint: () =>
      container.querySelector('[data-web-shell-automatic-recap]')?.textContent,
  };
}

describe('Daemon recap returns', () => {
  it('rejects short absences, replayed text, history prepends and non-answer traffic', async () => {
    const app = await setup();
    app.away('short', 179999);
    app.visibility(true);
    app.advance();
    testState.blocks = [
      answer('history'),
      { ...answer('short'), id: 'replayed' },
      { ...answer('nested'), parentToolCallId: 'child' },
      { ...answer('thinking'), kind: 'thought' },
      answer('   '),
    ];
    app.visibility(false);
    expect(request).not.toHaveBeenCalled();
    app.away('changed');
    expect(request).toHaveBeenCalledExactlyOnceWith({ trigger: 'automatic' });
  });

  it.each([
    [
      'background notification',
      { meta: { source: 'background_notification' } },
    ],
    [
      'compression notice',
      {
        meta: {
          source: 'slash_command',
          contextCompression: {
            phase: 'done',
            originalTokenCount: 2123,
            newTokenCount: 58,
          },
        },
      },
    ],
    [
      'insight protocol frame',
      { text: '{"insight_progress":{"stage":"scanning","progress":10}}' },
    ],
  ])(
    'ignores a trailing assistant %s when measuring progress',
    async (_label, overrides) => {
      const app = await setup();
      app.visibility(true);
      app.advance();
      testState.blocks = [
        answer('old'),
        { ...answer('notice'), id: 'notice', ...overrides },
      ];
      app.visibility(false);
      expect(request).not.toHaveBeenCalled();

      app.visibility(true);
      app.advance();
      testState.blocks = [
        answer('old'),
        answer('changed'),
        { ...answer('notice'), id: 'notice', ...overrides },
      ];
      app.visibility(false);
      expect(request).toHaveBeenCalledExactlyOnceWith({ trigger: 'automatic' });
    },
  );

  it.each([true, false])(
    'keeps a return through replay and busy only with cache support (%s)',
    async (cached) => {
      const app = await setup(cached);
      app.select('session-2', 'other');
      app.advance();
      mockConnection.loadingTranscript = true;
      app.select('session-1', 'partial');
      mockConnection.loadingTranscript = false;
      mockConnection.catchingUp = true;
      app.rerender();
      mockConnection.catchingUp = false;
      testState.streamingState = 'responding';
      app.rerender();
      expect(request).not.toHaveBeenCalled();
      testState.blocks = [answer('done')];
      testState.streamingState = 'idle';
      app.rerender();
      await flush();
      expect(request).toHaveBeenCalledTimes(cached ? 1 : 0);
    },
  );

  it('isolates the same session id across workspaces and rejects a late answer', async () => {
    const app = await setup();
    const pending = deferred<typeof success>();
    request.mockReturnValueOnce(pending.promise);
    app.select('session-1', 'other', '/other');
    app.advance();
    app.select('session-1', 'changed');
    expect(request).toHaveBeenCalledOnce();
    app.select('session-1', 'other', '/other');
    pending.resolve(success);
    await flush();
    expect(request).toHaveBeenCalledOnce();
    expect(app.hint()).toBeUndefined();
  });

  it.each([true, false])(
    'waits for the returning workspace preference (%s)',
    async (enabled) => {
      const app = await setup();
      mockWorkspace.capabilities = {
        features: ['workspace_qualified_rest_core', 'workspace_settings'],
        workspaces: [
          { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
          { id: 'secondary', cwd: '/other', primary: false, trusted: true },
        ],
      } as typeof mockWorkspace.capabilities;
      qualifiedWorkspaceSettings.mockResolvedValueOnce({
        v: 1,
        settings: [recapSetting(true)],
      });
      app.select('session-2', 'other', '/other');
      await flush();
      app.select('session-1', 'old');
      app.advance();
      const waiting = deferred<{
        v: number;
        settings: ReturnType<typeof recapSetting>[];
      }>();
      qualifiedWorkspaceSettings.mockReturnValueOnce(waiting.promise);
      app.select('session-2', 'changed', '/other');
      await flush();
      expect(qualifiedWorkspaceSettings).toHaveBeenCalledTimes(2);
      expect(request).not.toHaveBeenCalled();
      waiting.resolve({ v: 1, settings: [recapSetting(enabled)] });
      await flush();
      expect(request).toHaveBeenCalledTimes(enabled ? 1 : 0);
    },
  );

  it('does not accept a stale completion after editing', async () => {
    const app = await setup();
    const pending = deferred<typeof success>();
    request.mockReturnValueOnce(pending.promise);
    app.away('new');
    expect(request).toHaveBeenCalledOnce();
    act(() => testState.latestChatEditorProps?.onInputTextChange?.('editing'));
    pending.resolve(success);
    await flush();
    expect(app.hint()).toBeUndefined();
  });

  it('does not back off on a late failure from an edited request', async () => {
    const app = await setup();
    const pending = deferred<typeof success>();
    request.mockReturnValueOnce(pending.promise);
    app.away('first');
    expect(request).toHaveBeenCalledOnce();
    act(() => testState.latestChatEditorProps?.onInputTextChange?.('editing'));
    pending.reject(new Error('offline'));
    await flush();
    request.mockResolvedValueOnce(success);
    app.away('second');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(['empty', 'failure'])(
    'backs off after %s without advancing success',
    async (failure) => {
      const app = await setup();
      if (failure === 'empty')
        request.mockResolvedValueOnce({ ...success, recap: null });
      else request.mockRejectedValueOnce(new Error('offline'));
      request.mockResolvedValueOnce(success);
      app.away('new');
      await flush();
      app.away('new');
      expect(request).toHaveBeenCalledOnce();
      app.away('new');
      await flush();
      expect(app.hint()).toContain(success.recap);
      app.away('new');
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it('does not revive an old request or duplicate it across hide/show and typing', async () => {
    const app = await setup();
    const pending = deferred<typeof success>();
    request.mockReturnValueOnce(pending.promise);
    app.away('new');
    app.away('different');
    expect(request).toHaveBeenCalledOnce();
    act(() => testState.latestChatEditorProps?.onInputTextChange?.('draft'));
    pending.resolve(success);
    await flush();
    expect(app.hint()).toBeUndefined();
    expect(request).toHaveBeenCalledOnce();
  });

  it.each(['legacy', 'edit', 'stopped'])(
    'does not catch up after %s',
    async (mode) => {
      const app = await setup(mode !== 'legacy');
      testState.streamingState = 'responding';
      mockConnection.runtimeStopped = mode === 'stopped';
      app.rerender();
      app.away('new');
      expect(request).not.toHaveBeenCalled();
      if (mode === 'edit')
        act(() =>
          testState.latestChatEditorProps?.onInputTextChange?.('editing'),
        );
      testState.streamingState = 'idle';
      app.rerender();
      await flush();
      expect(request).not.toHaveBeenCalled();
      expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    },
  );
});
