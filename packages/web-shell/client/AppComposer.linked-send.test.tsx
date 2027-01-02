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
import {
  mountReplyQuoteHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from './test/composerHarness';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebShellComposerTag } from './customization';
import { buildComposerPrompt } from './utils/composerTag';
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
    '/send --session-id --workspace managed:docs review',
    '/send --session-id a --session-id b --workspace managed:docs review',
    '/send --session-id= --workspace managed:docs review',
    '/send --session-id\n--workspace managed:docs review',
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

  it('refuses a Managed send before hiddenSlashCommands forwarding', async () => {
    mockConnection.capabilities.features = [];
    const draft = '/send --workspace managed:docs hidden must stay';
    const { container } = renderApp({ hiddenSlashCommands: ['send'] });
    await flush();
    testState.prompt = draft;
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
    expect(testState.prompt).toBe(draft);
  });

  it('refuses a tagged Managed draft using real top-tag serialization', async () => {
    mockConnection.capabilities.features = [];
    const draft = '/send --workspace managed:docs tagged must stay';
    const tag: WebShellComposerTag = {
      id: 'g1',
      serialized: '<generated-ui-context />',
    };
    const serialized = buildComposerPrompt(draft, [tag]);
    renderApp();
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        serialized,
        undefined,
        undefined,
        editorCommit,
        { draftText: draft, draftTags: [tag] } as never,
      );
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
  });

  it.each([
    '/send --session-id\nfoo --workspace managed:docs run',
    '/send --workspace\n"managed:docs" run',
  ])(
    'keeps newline-broken option drafts off the legacy model: %s',
    async (draft) => {
      mockConnection.capabilities.features = [];
      const { container } = renderApp();
      await flush();
      testState.prompt = draft;
      await clickSubmit(container);
      await flush();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(editorCommit).not.toHaveBeenCalled();
      expect(testState.prompt).toBe(draft);
    },
  );

  it('refuses an untrimmed Managed slash draft passed directly to onSubmit', async () => {
    mockConnection.capabilities.features = [];
    renderApp();
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        '\n/send --workspace managed:docs untrimmed',
        undefined,
        undefined,
        editorCommit,
      );
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
  });

  it.each([
    ['features:[]', []],
    ['features:send', ['session_sub_session_send']],
  ])(
    'keeps mixed-case malformed Managed send off model with %s',
    async (_label, features) => {
      mockConnection.capabilities.features = features as string[];
      const draft = '/SeNd --session-id\nfoo --workspace managed:docs run';
      const { container } = renderApp();
      await flush();
      testState.prompt = draft;
      await clickSubmit(container);
      await flush();
      expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
      expect(editorCommit).not.toHaveBeenCalled();
    },
  );

  it('keeps uppercase newline-quoted Managed send off model on legacy server', async () => {
    mockConnection.capabilities.features = [];
    const { container } = renderApp();
    await flush();
    testState.prompt = '/SEND --workspace\n"managed:docs" run';
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
  });

  it('keeps newline-broken Managed send off hidden-command forwarding', async () => {
    mockConnection.capabilities.features = [];
    const { container } = renderApp({ hiddenSlashCommands: ['send'] });
    await flush();
    testState.prompt = '/send --workspace\n"managed:docs" run';
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
  });

  it('keeps untrimmed newline-broken Managed send off model', async () => {
    mockConnection.capabilities.features = [];
    renderApp();
    await flush();
    await act(async () => {
      testState.latestChatEditorProps?.onSubmit(
        '\n/send --session-id\nfoo --workspace managed:docs run',
        undefined,
        undefined,
        editorCommit,
      );
    });
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(editorCommit).not.toHaveBeenCalled();
  });

  it('keeps legacy linked sends on runSendCommand refusal when linked support is missing', async () => {
    mockConnection.capabilities.features = [];
    const draft = '/send --daemon peer --workspace shared hello';
    const { container } = renderApp();
    await flush();
    testState.prompt = draft;
    await clickSubmit(container);
    await flush();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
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
    'target disappeared',
    'workspace check failed',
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
    const onToast = (_tone: string, message: string) => toasts.push(message);
    const { container, rerender } = renderApp({
      managedAgentProvider: provider,
      lockedWorkspaceCwd: mode === 'locked' ? '/tmp/project' : undefined,
      onToast,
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
      if (mode === 'accepted after switch') {
        expect(toasts).toEqual([]);
      } else {
        expect(toasts).toEqual([expect.stringContaining('connection lost')]);
      }
      expect(sessionCatalogController.sessionCreated).not.toHaveBeenCalled();
      return;
    }
    if (
      mode === 'provider switch' ||
      mode === 'caller switch' ||
      mode === 'target disappeared' ||
      mode === 'workspace check failed' ||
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
      const check = Promise.withResolvers<typeof page>();
      list.mockReturnValueOnce(check.promise);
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
        rerender({ managedAgentProvider: next, onToast });
      }
      await act(async () => {
        if (mode === 'workspace check failed')
          check.reject(new Error('workspace lookup failed'));
        else if (mode === 'target disappeared')
          check.resolve({
            ...page,
            data: page.data.map((row) => ({ ...row, canCreateSession: false })),
          });
        else check.resolve(page);
      });
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(send).toHaveBeenCalledTimes(mode === 'unknown outcome' ? 1 : 0);
      if (mode === 'unknown outcome')
        expect(toasts).toEqual(['connection lost']);
      else if (mode === 'workspace check failed')
        expect(toasts).toEqual(['workspace lookup failed']);
      else if (mode === 'target disappeared')
        expect(toasts).toEqual([
          expect.stringContaining('No Managed workspace can start a session.'),
        ]);
      else expect(toasts).toEqual([]);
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
    if (mode === 'managed home')
      expect(toasts).toEqual([expect.stringContaining('without --daemon')]);
    if (mode === 'uppercase selector')
      expect(toasts).toEqual([expect.stringContaining('lowercase managed:')]);
    expect(rawEnqueuePrompt).not.toHaveBeenCalled();
    expect(sessionCatalogController.sessionCreated).not.toHaveBeenCalled();
  });
  it('offers no Managed targets in a workspace-locked session', async () => {
    const provider = createJavaManagedAgentProvider({
      baseUrl: window.location.origin,
      productScope: 'local',
      agentId: 'qwen-code',
      enableWorkspaceBinding: true,
    });
    bindManagedBootProvider(provider, 'instance');
    Object.assign(mockConnection.capabilities, {
      features: [
        'session_sub_session_send',
        'session_sub_session_send_managed',
      ],
      managedSubSessionBinding: 'instance',
    });
    Object.assign(mockWorkspace.client, {
      supportsManagedSubSessionSend: true,
    });
    vi.spyOn(provider.workspaceBinding!, 'list').mockResolvedValue({
      supported: true,
      data: [
        {
          workspaceId: 'ws',
          displayName: 'Docs',
          canCreateSession: true,
          state: 'ACTIVE',
        },
      ],
    });
    renderApp({
      managedAgentProvider: provider,
      lockedWorkspaceCwd: '/tmp/project',
    });
    await flush();
    const prefix = '/send --workspace ';
    await act(async () =>
      testState.latestChatEditorProps?.onInputTextChange?.(prefix),
    );
    await flush();
    await flush();
    const items =
      testState.latestChatEditorProps?.slashArgumentCompleter?.(prefix)
        ?.items ?? [];
    expect(
      testState.latestChatEditorProps?.slashArgumentCompleter,
    ).toBeTruthy();
    expect(items.some((item) => item.apply.includes('managed:'))).toBe(false);
  });
  it('names the lowercase command requirement for a reserved uppercase send', async () => {
    Object.assign(mockConnection.capabilities, {
      features: ['session_sub_session_send', 'session_sub_session_send_daemon'],
    });
    const onToast = vi.fn();
    const send = mockWorkspace.client.sendToSubSession.mockReset();
    const { container } = renderApp({ onToast });
    await flush();
    testState.prompt = '/SEND --daemon peer --workspace shared hello';
    await clickSubmit(container);
    expect(send).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('error', 'Use lowercase /send.');
  });

  it('reports the workspace lock before the Managed binding', async () => {
    const provider = createJavaManagedAgentProvider({
      baseUrl: window.location.origin,
      productScope: 'local',
      agentId: 'qwen-code',
      enableWorkspaceBinding: true,
    });
    bindManagedBootProvider(provider, 'instance');
    Object.assign(mockConnection.capabilities, {
      features: [
        'session_sub_session_send',
        'session_sub_session_send_managed',
      ],
      managedSubSessionBinding: 'instance',
    });
    Object.assign(mockWorkspace.client, {
      supportsManagedSubSessionSend: true,
    });
    const send = mockWorkspace.client.sendToSubSession.mockReset();
    const onToast = vi.fn();
    window.history.replaceState(null, '', '/?managed=0');
    const { container } = renderApp({
      managedAgentProvider: provider,
      lockedWorkspaceCwd: '/tmp/project',
      onToast,
    });
    await flush();
    testState.prompt = '/send --workspace managed:ws hello';
    await clickSubmit(container);
    expect(send).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(
      'error',
      'This view can only send to and open sessions in its workspace.',
    );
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
    ['@reviewer look', 1, false],
    ['/send --daemon peer --workspace shared @reviewer look', 0, false],
    ['/send --workspace managed:docs @reviewer look', 0, true],
  ] as const)(
    'routes mentions in %s with a legacy daemon',
    async (prompt, calls, tagged) => {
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
        renderApp();
        await flush();
        const composer = await mountReplyQuoteHarness({
          sessionId: 'session-1',
          composerInput: {
            text: prompt,
            tags: tagged
              ? [{ id: 'g1', serialized: '<generated-ui-context />' }]
              : [],
            tagPlacement: 'top',
          },
          onSubmit: (...args) =>
            testState.latestChatEditorProps!.onSubmit(...args),
        });
        await act(async () => {
          composer.getLatest().submit();
        });
        await flush();
        expect(mentionApiSpy).toHaveBeenCalledTimes(calls);
        expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
        expect(mockWorkspace.client.sendToSubSession).not.toHaveBeenCalled();
        expect(rawEnqueuePrompt).not.toHaveBeenCalled();
        expect(composer.getLatest().getText()).toBe(calls ? '' : prompt);
      } finally {
        unmountComposerMount();
        restoreComposerPointerDevice();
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
