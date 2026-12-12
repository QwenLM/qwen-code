// @vitest-environment jsdom
import {
  clickSubmit,
  editorCommit,
  flush,
  mentionApiSpy,
  mockConnection,
  mockWorkspace,
  rawEnqueuePrompt,
  renderApp,
  sessionCatalogController,
  testState,
} from './test/app-fixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('App /send --daemon', () => {
  const cwd = '/tmp/project';
  const localSend = 'session_sub_session_send';
  const linkedSend = 'session_sub_session_send_daemon';

  beforeEach(() => {
    mockConnection.capabilities.features = [localSend, linkedSend];
    mockWorkspace.capabilities = {
      workspaces: [{ id: 'shared', cwd, primary: true, trusted: true }],
    };
    Object.assign(mockWorkspace.client, { supportsLinkedSubSessionSend: true });
    mockWorkspace.client.sendToSubSession.mockReset().mockResolvedValue({
      sessionId: 'kid',
      daemonLink: 'peer',
      workspaceCwd: cwd,
      workspaceId: 'shared',
      workspaceGeneration: 'remote-generation',
    });
  });

  it.each([
    ['shared', ''],
    [cwd, ' --session-id kid'],
  ])(
    'sends %s unchanged and keeps it out of the local catalog',
    async (workspace, followUp) => {
      const { container } = renderApp();
      await flush();
      expect(
        testState.latestChatEditorProps?.slashArgumentCompleter?.('/send --d'),
      ).toMatchObject({ items: [{ apply: '/send --daemon ' }] });
      testState.prompt = `/send --daemon peer --workspace ${workspace}${followUp} hello`;
      await clickSubmit(container);
      expect(
        mockWorkspace.client.sendToSubSession,
      ).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        {
          daemon: 'peer',
          workspace,
          prompt: 'hello',
          ...(followUp ? { targetSessionId: 'kid' } : {}),
        },
        'client-1',
      );
      expect(editorCommit).toHaveBeenCalledOnce();
      expect(sessionCatalogController.sessionCreated).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['@reviewer look', 1],
    ['/send --daemon peer --workspace shared @reviewer look', 0],
  ] as const)(
    'routes mentions in %s with a legacy daemon',
    async (prompt, calls) => {
      mentionApiSpy.mockClear();
      mockConnection.capabilities.features = [];
      Object.assign(mockWorkspace.capabilities, {
        features: ['agent_collaboration_v1'],
      });
      vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
        Response.json(
          String(input).includes('/agent/agents')
            ? {
                agents: [
                  {
                    id: 'a1',
                    name: 'reviewer',
                    enabled: true,
                    status: 'idle',
                    waiting: 0,
                  },
                ],
              }
            : { squads: [] },
        ),
      );
      try {
        const { container } = renderApp();
        await flush();
        testState.prompt = prompt;
        await clickSubmit(container);
        await flush();
        expect(mentionApiSpy).toHaveBeenCalledTimes(calls);
        expect(mockWorkspace.client.sendToSubSession).not.toHaveBeenCalled();
        expect(rawEnqueuePrompt).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('refuses a peer SDK that would drop daemon despite server support', async () => {
    Reflect.deleteProperty(
      mockWorkspace.client,
      'supportsLinkedSubSessionSend',
    );
    const toasts: string[] = [];
    const { container } = renderApp({
      onToast: (_, message) => toasts.push(message),
    });
    await flush();
    testState.prompt = '/send --daemon peer --workspace shared hello';
    await clickSubmit(container);
    expect(toasts).toEqual([expect.stringContaining('SDK')]);
    expect(mockWorkspace.client.sendToSubSession).not.toHaveBeenCalled();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
  });

  it.each([
    { features: [], lockedWorkspaceCwd: undefined },
    { features: [localSend], lockedWorkspaceCwd: undefined },
    { features: [localSend, linkedSend], lockedWorkspaceCwd: cwd },
  ])(
    'keeps the draft and never sends locally when unavailable %o',
    async ({ features, lockedWorkspaceCwd }) => {
      mockConnection.capabilities.features = features;
      const { container } = renderApp({ lockedWorkspaceCwd });
      await flush();
      expect(
        testState.latestChatEditorProps?.slashArgumentCompleter?.('/send --d'),
      ).toBeFalsy();
      testState.prompt = `/send --daemon peer --workspace ${cwd} hello`;
      await clickSubmit(container);
      expect(mockWorkspace.client.sendToSubSession).not.toHaveBeenCalled();
      expect(rawEnqueuePrompt).not.toHaveBeenCalled();
      expect(editorCommit).not.toHaveBeenCalled();
    },
  );
});
