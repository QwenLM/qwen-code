// @vitest-environment jsdom
import {
  clickSubmit,
  editorCommit,
  flush,
  mentionApiSpy,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  rawEnqueuePrompt,
  renderApp,
  sessionCatalogController,
  testState,
} from './test/app-fixture';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bindManagedBootProvider } from './daemon/managed-send-binding';
import { createJavaManagedAgentProvider } from './components/managed/java-managed-agent-provider';

describe('App /send managed:', () => {
  it.each(['managed:docs', 'Managed:docs', 'MANAGED:docs'])(
    'inserts the local workspace ID for a reserved label %s',
    async (displayName) => {
      mockConnection.capabilities.features = ['session_sub_session_send'];
      const workspaces = [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        {
          id: 'loc-1',
          cwd: '/work/local',
          displayName,
          primary: false,
          trusted: true,
        },
      ];
      mockWorkspace.capabilities = { workspaces };
      const send = mockWorkspace.client.sendToSubSession
        .mockReset()
        .mockResolvedValue({ sessionId: 'kid' });
      const { container } = renderApp();
      await flush();
      const item = testState.latestChatEditorProps
        ?.slashArgumentCompleter?.('/send --workspace ')
        ?.items.find((row) => row.label === displayName);
      expect(item?.apply).toBe('/send --workspace loc-1 ');
      testState.prompt = item!.apply + 'review';
      await clickSubmit(container);
      expect(send).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        { prompt: 'review', workspace: '/work/local' },
        'client-1',
      );
    },
  );

  it.each([
    '/SEND --workspace managed:docs review',
    '/send --workspace "managed:docs review',
    '/send --workspace local --workspace managed:docs review',
    '/send --workspace managed:../docs review',
    '/send --workspace MANAGED:docs review',
    '/send --workspace --daemon managed:docs review',
    '/SEND --workspace --daemon managed:docs review',
    '/SEND --workspace "" managed:docs review',
  ])('keeps reserved drafts on legacy servers: %s', async (draft) => {
    mockConnection.capabilities.features = [];
    mockWorkspace.client.sendToSubSession.mockReset();
    const { container } = renderApp();
    await flush();
    testState.prompt = draft;
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(mockWorkspace.client.sendToSubSession).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(testState.prompt).toBe(draft);
  });

  it('preserves legacy model routing for ordinary message text', async () => {
    mockConnection.capabilities.features = [];
    const { container } = renderApp();
    await flush();
    testState.prompt = '/send explain --workspace managed:docs';
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledOnce();
  });

  it.each([
    'bound',
    'external',
    'old daemon',
    'old SDK',
    'other instance',
    'managed home',
    'locked',
    'accepted after switch',
    'failed after switch',
    'uppercase',
    'uppercase selector',
    'uppercase malformed',
    'malformed managed',
    'continuation',
    'provider switch',
    'caller switch',
    'unknown outcome',
  ])('only dispatches through the matching boot binding: %s', async (mode) => {
    const provider = createJavaManagedAgentProvider({
      baseUrl: window.location.origin,
      productScope: 'local',
      agentId: 'qwen-code',
      enableWorkspaceBinding: true,
    });
    if (mode !== 'external') bindManagedBootProvider(provider, 'instance');
    Object.assign(mockConnection.capabilities, {
      features:
        mode === 'old daemon'
          ? []
          : ['session_sub_session_send', 'session_sub_session_send_managed'],
      managedSubSessionBinding:
        mode === 'other instance' ? 'other' : 'instance',
    });
    Object.assign(mockWorkspace.client, {
      supportsManagedSubSessionSend: mode !== 'old SDK',
    });
    const send = mockWorkspace.client.sendToSubSession
      .mockReset()
      .mockResolvedValue({ sessionId: 'kid', managedWorkspaceId: 'ws' });
    window.history.replaceState(
      null,
      '',
      mode === 'managed home' ? '/?managed=1' : '/?managed=0',
    );
    const toasts: string[] = [];
    const { container, rerender } = renderApp({
      managedAgentProvider: provider,
      lockedWorkspaceCwd: mode === 'locked' ? '/tmp/project' : undefined,
      onToast: (_, message) => toasts.push(message),
    });
    await flush();
    if (mode === 'locked') {
      const list = vi.spyOn(provider.workspaceBinding!, 'list');
      await act(async () =>
        testState.latestChatEditorProps?.onInputTextChange?.(
          '/send --workspace ',
        ),
      );
      expect(list).not.toHaveBeenCalled();
    }
    if (mode === 'accepted after switch' || mode === 'failed after switch') {
      const post = Promise.withResolvers<{ sessionId: string }>();
      send.mockReturnValueOnce(post.promise);
      testState.prompt = '/send --workspace managed:ws hello';
      await clickSubmit(container);
      expect(send).toHaveBeenCalledOnce();
      expect(editorCommit).not.toHaveBeenCalled();
      testState.ownerVersion++;
      mockConnection.sessionId = 'session-2';
      rerender();
      await act(async () => {
        if (mode === 'accepted after switch')
          post.resolve({ sessionId: 'kid' });
        else post.reject(new Error('connection lost'));
      });
      expect(editorCommit).toHaveBeenCalledTimes(
        mode === 'accepted after switch' ? 1 : 0,
      );
      expect(toasts).toEqual([]);
      expect(sessionCatalogController.sessionCreated).not.toHaveBeenCalled();
      return;
    }
    if (
      mode === 'provider switch' ||
      mode === 'caller switch' ||
      mode === 'unknown outcome'
    ) {
      const prefix = '/send --workspace ';
      const page = {
        supported: true,
        data: [
          {
            workspaceId: 'ws',
            displayName: 'Docs',
            canCreateSession: true,
            state: 'active',
          },
        ],
      };
      const list = vi
        .spyOn(provider.workspaceBinding!, 'list')
        .mockResolvedValue(page);
      await act(async () =>
        testState.latestChatEditorProps?.onInputTextChange?.(prefix),
      );
      const option = testState.latestChatEditorProps
        ?.slashArgumentCompleter?.(prefix)
        ?.items.find((item) => item.apply === `${prefix}managed:ws `);
      expect(option?.beforeApply?.()).toBe(true);
      testState.prompt = option!.apply + 'hello';
      await act(async () =>
        testState.latestChatEditorProps?.onInputTextChange?.(testState.prompt),
      );
      let finish!: () => void;
      list.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(page);
          }),
      );
      if (mode === 'unknown outcome')
        send.mockRejectedValueOnce(new Error('connection lost'));
      await clickSubmit(container);
      await clickSubmit(container);
      expect(send).not.toHaveBeenCalled();
      if (mode === 'caller switch') {
        testState.ownerVersion++;
        mockConnection.sessionId = 'session-2';
        rerender();
      } else if (mode === 'provider switch') {
        const next = { ...provider };
        bindManagedBootProvider(next, 'instance');
        rerender({ managedAgentProvider: next });
      }
      await act(async () => finish());
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(send).toHaveBeenCalledTimes(mode === 'unknown outcome' ? 1 : 0);
      expect(editorCommit).not.toHaveBeenCalled();
      expect(rawEnqueuePrompt).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(sessionCatalogController.sessionCreated).not.toHaveBeenCalled();
      return;
    }
    testState.prompt =
      mode === 'uppercase'
        ? '/SEND --workspace managed:ws hello'
        : mode === 'uppercase selector'
          ? '/send --workspace MANAGED:ws hello'
          : mode === 'uppercase malformed'
            ? '/SEND --workspace --daemon managed:ws hello'
            : mode === 'malformed managed'
              ? '/send --workspace --daemon managed:ws hello'
              : mode === 'continuation'
                ? '/send --workspace managed:ws --session-id kid hello'
                : '/send --workspace managed:ws hello';
    await clickSubmit(container);
    if (mode === 'bound') {
      expect(send).toHaveBeenCalledExactlyOnceWith(
        'session-1',
        {
          workspace: 'managed:ws',
          prompt: 'hello',
          managedSubSessionBinding: 'instance',
        },
        'client-1',
      );
      expect(editorCommit).toHaveBeenCalledOnce();
    } else {
      expect(send).not.toHaveBeenCalled();
      expect(editorCommit).not.toHaveBeenCalled();
    }
    if (mode === 'locked')
      expect(toasts).toEqual([
        expect.stringContaining(
          'only send to and open sessions in its workspace',
        ),
      ]);
    if (mode === 'uppercase')
      expect(toasts).toEqual([expect.stringContaining('lowercase /send')]);
    if (mode === 'continuation')
      expect(toasts).toEqual([expect.stringContaining('--session-id')]);
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(sessionCatalogController.sessionCreated).not.toHaveBeenCalled();
  });
});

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

  it('explains the command case for an uppercase linked send', async () => {
    const toasts: string[] = [];
    const { container } = renderApp({
      onToast: (_, message) => toasts.push(message),
    });
    await flush();
    testState.prompt = '/SEND --daemon peer --workspace shared hello';
    await clickSubmit(container);
    expect(toasts).toEqual([expect.stringContaining('lowercase /send')]);
    expect(mockWorkspace.client.sendToSubSession).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
  });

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
