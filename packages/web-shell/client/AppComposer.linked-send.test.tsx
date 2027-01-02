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
  beforeEach(() => {
    mockConnection.capabilities.features = ['session_sub_session_send'];
    mockSessionActions.sendPrompt.mockClear();
    editorCommit.mockClear();
  });
  it.each([
    '/SEND --workspace managed:docs review',
    '/send --workspace "managed:docs review',
    '/send --workspace local --workspace managed:docs review',
    '/send --workspace managed:../docs review',
    '/send --session-id --workspace managed:docs review',
    '/send --session-id a --session-id b --workspace managed:docs review',
    '/send --session-id= --workspace managed:docs review',
    '/send --session-id\n--workspace managed:docs review',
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

  it.each(['bound', 'external', 'old daemon', 'old SDK', 'other instance'])(
    'only dispatches through the matching boot binding: %s',
    async (mode) => {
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
      const { container } = renderApp({ managedAgentProvider: provider });
      await flush();
      testState.prompt = '/send --workspace managed:ws hello';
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
      expect(rawEnqueuePrompt).not.toHaveBeenCalled();
      expect(sessionCatalogController.sessionCreated).not.toHaveBeenCalled();
    },
  );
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
