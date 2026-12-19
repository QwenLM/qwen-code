// @vitest-environment jsdom
import { mockWorkspace, testState, renderApp, flush } from './test/app-fixture';
import { describe, expect, it } from 'vitest';
import { act } from 'react';

describe('cross-workspace turn calls tab', () => {
  it('persists and restores a turn calls tab with foreign session and workspace', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'other',
          cwd: '/tmp/other-workspace',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    mockWorkspace.client.getSessionToolCalls.mockResolvedValue({
      v: 1,
      sessionId: 'session-foreign',
      turnId: 'foreign-record',
      events: [
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'Foreign prompt' },
            _meta: { qwenTranscript: { sourceRecordIds: ['foreign-record'] } },
          },
        },
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'tool_call',
            toolCallId: 'foreign-call',
            title: 'run_shell_command',
            status: 'completed',
            rawInput: { command: 'printf foreign' },
            rawOutput: 'foreign',
            _meta: { toolName: 'run_shell_command' },
          },
        },
      ],
    });
    const first = renderApp({ showToolCalls: true });
    await flush();
    act(() =>
      testState.openTurnCalls?.(
        'foreign-user',
        'foreign-record',
        undefined,
        'Foreign prompt',
        {
          sessionId: 'session-foreign',
          workspaceCwd: '/tmp/other-workspace',
        },
      ),
    );
    await flush();
    await flush();
    const persistedTabs = () =>
      JSON.parse(
        window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
          '{}',
      )['/tmp/project\0session-1'].tabs;
    expect(persistedTabs()).toEqual([
      expect.objectContaining({
        kind: 'turn_calls',
        sessionId: 'session-foreign',
        workspaceCwd: '/tmp/other-workspace',
        recordId: 'foreign-record',
      }),
    ]);
    act(() => first.unmount());

    mockWorkspace.client.workspaceByCwd.mockClear();
    mockWorkspace.client.getSessionToolCalls.mockClear();
    const restored = renderApp({ showToolCalls: true });
    await flush();
    await flush();
    expect(
      restored.container.querySelector('button[title="Tool calls"]'),
    ).not.toBeNull();
    expect(mockWorkspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/tmp/other-workspace',
    );
    expect(
      mockWorkspace.client.getSessionToolCalls,
    ).toHaveBeenCalledExactlyOnceWith('session-foreign', 'foreign-record');
    expect(restored.container.textContent).toContain('printf foreign');
    expect(persistedTabs()).toEqual([
      expect.objectContaining({
        kind: 'turn_calls',
        sessionId: 'session-foreign',
        workspaceCwd: '/tmp/other-workspace',
        recordId: 'foreign-record',
      }),
    ]);
  });

  it('drops a restored turn calls tab whose persisted workspace is no longer advertised', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    window.localStorage.setItem(
      'qwen-code-web-shell-right-panel-state',
      JSON.stringify({
        '/tmp/project\0session-1': {
          open: true,
          activeTabId: 'turn_calls',
          tabs: [
            {
              id: 'turn_calls',
              kind: 'turn_calls',
              title: 'Turn calls',
              sessionId: 'session-gone',
              workspaceCwd: '/tmp/gone',
              turnId: 'user-1',
              recordId: 'gone-record',
            },
          ],
        },
      }),
    );
    mockWorkspace.client.workspaceByCwd.mockClear();
    mockWorkspace.client.getSessionToolCalls.mockClear();
    const { container } = renderApp({ showToolCalls: true });
    await flush();
    await flush();
    expect(container.querySelector('button[title="Tool calls"]')).toBeNull();
    expect(mockWorkspace.client.workspaceByCwd).not.toHaveBeenCalledWith(
      '/tmp/gone',
    );
    expect(mockWorkspace.client.getSessionToolCalls).not.toHaveBeenCalled();
  });

  it('does not backfill a foreign turn calls tab from a colliding block in the current session', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/project',
          primary: true,
          trusted: true,
        },
        {
          id: 'other',
          cwd: '/tmp/other',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    testState.blocks = [
      {
        id: 'user-0',
        kind: 'user',
        text: 'Current session prompt',
        sourceRecordIds: ['rec-a'],
        createdAt: 100,
        updatedAt: 100,
        clientReceivedAt: 100,
      },
    ];
    mockWorkspace.client.getSessionToolCalls.mockClear();
    renderApp({ showToolCalls: true });
    await flush();
    act(() =>
      testState.openTurnCalls?.('user-0', undefined, undefined, undefined, {
        sessionId: 'foreign',
        workspaceCwd: '/tmp/other',
      }),
    );
    await flush();
    await flush();
    expect(mockWorkspace.client.getSessionToolCalls).not.toHaveBeenCalledWith(
      expect.anything(),
      'rec-a',
    );
    expect(mockWorkspace.client.getSessionToolCalls).not.toHaveBeenCalled();
    const persistedTabs = JSON.parse(
      window.localStorage.getItem('qwen-code-web-shell-right-panel-state') ??
        '{}',
    )['/tmp/project\0session-1']?.tabs;
    expect(persistedTabs).toEqual([]);
  });
});
