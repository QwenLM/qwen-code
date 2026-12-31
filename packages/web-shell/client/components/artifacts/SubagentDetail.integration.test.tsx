// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { ACPToolCall, Message } from '../../adapters/types';
import {
  DaemonUnavailableError,
  type DaemonAvailability,
} from '../../daemon/availability.js';
import { offlineDaemon } from '../../daemon/availability.test-fixtures.js';
import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import { I18nProvider } from '../../i18n';

const {
  animationFrameBlocks,
  connection,
  messagesFromBlocks,
  registrationActions,
  registrationOwnerGuard,
  sessionArtifactsState,
  workspaceActions,
  workspaceClient,
  latestMessageListProps,
  latestOpenSubagent,
  messages,
  previewTest,
  previewCapabilities,
} = vi.hoisted(() => ({
  previewTest: { enabled: false },
  previewCapabilities: {
    features: [] as string[],
    workspaceCwd: '/work/project',
    workspaces: [
      { id: 'primary', cwd: '/work/project', trusted: true, primary: true },
    ],
  },
  animationFrameBlocks: [{ id: 'frame-block' }],
  connection: {
    status: 'connected',
    sessionId: 'subagent-session',
    workspaceCwd: '/work/project',
    loadingTranscript: false,
    catchingUp: true,
    capabilities: undefined as { features: string[] } | undefined,
  },
  messagesFromBlocks: vi.fn(),
  registrationActions: {
    addArtifact: vi.fn(async () => ({})),
    getTasks: vi.fn(),
  },
  registrationOwnerGuard: {
    capture: () => ({ isCurrent: () => true }),
  },
  sessionArtifactsState: {
    artifacts: [] as unknown[],
    hydrated: false,
    refresh: async () => {},
  },
  workspaceActions: {
    readFile: vi.fn(),
    stat: vi.fn().mockResolvedValue({ type: 'file' }),
  },
  workspaceClient: {
    sessionStatus: vi.fn().mockResolvedValue({}),
    workspaceByCwd: vi.fn(),
    resolveSubagentSession: vi.fn(),
    cancelSubagentSession: vi.fn(),
  },
  latestMessageListProps: {
    current: undefined as Record<string, unknown> | undefined,
  },
  latestOpenSubagent: {
    current: undefined as
      | ((tool: ACPToolCall, parentSessionId?: string) => void)
      | undefined,
  },
  messages: [
    {
      id: 'tools-1',
      role: 'tool_group',
      tools: [
        {
          callId: 'agent-1',
          toolName: 'agent',
          title: 'agent: investigate',
          status: 'completed',
          kind: 'agent',
          args: { prompt: 'Investigate the failure' },
        },
      ],
    },
  ] as Message[],
}));

registrationActions.getTasks.mockImplementation(async () => ({
  sessionId: connection.sessionId,
  tasks: [],
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: ({
    children,
    clientId,
  }: {
    children: ReactNode;
    clientId: string;
  }) => <div data-client={clientId}>{children}</div>,
  useConnection: () => connection,
  useActions: () => registrationActions,
  useDaemonSessionOwnerGuard: () => registrationOwnerGuard,
  useWorkspace: () => ({
    client: workspaceClient,
    status: 'connected',
    capabilities: previewCapabilities,
  }),
  useWorkspaceActions: () => workspaceActions,
}));

vi.mock('../../hooks/useMessages', () => ({
  useMessagesFromBlocks: (translator: unknown, blocks: readonly unknown[]) => {
    messagesFromBlocks(translator, blocks);
    return messages;
  },
}));

vi.mock('../../hooks/useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: () => ({
    blocks: animationFrameBlocks,
  }),
}));

vi.mock('../../hooks/useSessionArtifacts', () => ({
  useSessionArtifacts: () => sessionArtifactsState,
}));

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return { CompactModeContext: createContext(false) };
});

vi.mock('../MessageList', async () => {
  const React = await import('react');
  const { ToolFilePreviewButton } = await import(
    '../messages/ToolFilePreviewButton'
  );
  const { WorkspaceRuntimeContext } = await import(
    '../../utils/workspace-context.js'
  );
  const { CompactModeContext } = await import('../../WebShellContexts');
  const { useSubagentDetails } = await import('../../subagentDetailsContext');
  return {
    MessageList: (props: Record<string, unknown>) => {
      latestMessageListProps.current = props;
      latestOpenSubagent.current = useSubagentDetails()?.onOpen;
      const compactMode = React.useContext(CompactModeContext);
      return React.createElement(
        'div',
        {
          'data-testid': 'subagent-transcript',
          'data-compact-mode': String(compactMode),
        },
        previewTest.enabled
          ? React.createElement(
              WorkspaceRuntimeContext.Provider,
              {
                value: {
                  client: workspaceClient,
                  status: 'connected',
                  capabilities: previewCapabilities,
                  actions: workspaceActions,
                } as never,
              },
              React.createElement(ToolFilePreviewButton, {
                tool: {
                  callId: 'read-1',
                  toolName: 'read_file',
                  status: 'completed',
                  args: { file_path: '/work/project/note.txt' },
                },
                workspaceCwd: props['workspaceCwd'] as string,
                onOpen: props['onTurnOutputOpen'] as Parameters<
                  typeof ToolFilePreviewButton
                >[0]['onOpen'],
              }),
            )
          : null,
      );
    },
  };
});

const { SubagentDetail } = await import('./SubagentDetail');
const { CompactModeContext } = await import('../../WebShellContexts');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  latestMessageListProps.current = undefined;
  latestOpenSubagent.current = undefined;
  messagesFromBlocks.mockClear();
  previewTest.enabled = false;
  connection.status = 'connected';
  connection.sessionId = 'subagent-session';
  workspaceActions.stat.mockReset().mockResolvedValue({ type: 'file' });
  workspaceClient.resolveSubagentSession.mockReset();
  workspaceClient.sessionStatus.mockReset().mockResolvedValue({});
  workspaceClient.workspaceByCwd.mockReset();
  previewCapabilities.features = [];
  messages.splice(1);
  connection.catchingUp = true;
  connection.capabilities = undefined;
  sessionArtifactsState.hydrated = false;
  animationFrameBlocks.splice(1);
  registrationActions.addArtifact.mockClear();
  vi.useRealTimers();
});

it.each([false, true])(
  'uses a virtual subagent real parent to classify worktree edits (recovery=%s)',
  async (recover) => {
    const virtual = `subagent.${btoa('parent-session').replace(/=+$/, '')}.YWdlbnQ`;
    connection.sessionId = virtual;
    const cwd = '/work/project/.qwen/worktrees/one';
    previewCapabilities.features = ['workspace_git_check_ignore'];
    workspaceClient.sessionStatus.mockImplementation(async (id: string) => {
      if (id !== 'parent-session')
        throw new Error('virtual session has no status');
      return { worktree: { path: cwd } };
    });
    if (recover)
      workspaceClient.sessionStatus.mockRejectedValueOnce(new Error('offline'));
    const ignored = vi.fn().mockResolvedValue({ v: 1, ignoredPaths: [] });
    workspaceClient.workspaceByCwd.mockReturnValue({
      workspaceGitIgnoredPaths: ignored,
    });
    workspaceClient.resolveSubagentSession.mockResolvedValue({
      sessionId: virtual,
      status: 'completed',
    });
    messages.push(
      { id: 'turn', role: 'user', content: 'edit' },
      {
        id: 'write',
        role: 'tool_group',
        tools: [
          {
            callId: 'write-file',
            toolName: 'write_file',
            status: 'completed',
            args: { file_path: `${cwd}/src/app.ts`, content: 'source' },
          },
        ],
      },
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderDetail = () =>
      root!.render(
        <I18nProvider language="en">
          <SubagentDetail
            sessionId="parent-session"
            rootToolCallId="agent-1"
            initialRootTool={
              (messages[0] as Extract<Message, { role: 'tool_group' }>).tools[0]
            }
            workspaceCwd="/work/project"
          />
        </I18nProvider>,
      );
    await act(async () => renderDetail());
    if (recover) {
      expect(ignored).not.toHaveBeenCalled();
      connection.status = 'disconnected';
      await act(async () => renderDetail());
      connection.status = 'connected';
      await act(async () => renderDetail());
    }
    expect(workspaceClient.sessionStatus).toHaveBeenCalledWith(
      'parent-session',
    );
    expect(ignored).toHaveBeenCalledWith(['src/app.ts'], cwd, 'parent-session');
    const changes = latestMessageListProps.current?.[
      'turnFileChanges'
    ] as ReadonlyMap<string, readonly { path: string }[]>;
    expect(changes.get('turn')?.[0].path).toBe(`${cwd}/src/app.ts`);
  },
);

async function mountRecoveringDetail(
  availability: DaemonAvailability,
  workspaceCwd?: string,
) {
  container = document.createElement('div');
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <DaemonAvailabilityContext.Provider value={availability}>
        <I18nProvider language="en">
          <SubagentDetail
            sessionId="parent-session"
            rootToolCallId="agent-1"
            initialRootTool={
              (messages[0] as Extract<Message, { role: 'tool_group' }>).tools[0]
            }
            workspaceCwd={workspaceCwd}
          />
        </I18nProvider>
      </DaemonAvailabilityContext.Provider>,
    );
  });
  return container;
}

it.each([
  ['codex', undefined, true],
  ['explore', undefined, false],
  ['reviewer', 'codex', true],
  ['codex', 'acp', false],
  ['codex', 'in-process', false],
] as const)(
  'refreshes only the Codex detail snapshot on completion: %s (%s)',
  async (name, executor, refreshes) => {
    vi.useFakeTimers();
    const { server, availability } = offlineDaemon();
    const tool = (messages[0] as Extract<Message, { role: 'tool_group' }>)
      .tools[0];
    const original = tool.args;
    tool.args = { ...original, subagent_type: name };
    const originalOutput = tool.rawOutput;
    tool.rawOutput = {
      type: 'task_execution',
      ...(executor !== undefined ? { executor } : {}),
    };
    const sessionId = 'subagent-session';
    workspaceClient.resolveSubagentSession
      .mockResolvedValueOnce({ sessionId, status: 'running' })
      .mockResolvedValueOnce({ sessionId, status: 'running' })
      .mockResolvedValue({ sessionId, status: 'completed' });
    try {
      const node = await mountRecoveringDetail(availability);
      server.healthy = true;
      await act(async () => {
        await availability.check(true);
        await availability.check(true);
      });
      const provider = node.querySelector('[data-client]');
      expect(provider).not.toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(node.querySelector('[data-client]')).toBe(provider);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(node.querySelector('[data-client]') === provider).toBe(!refreshes);
      expect(
        node.querySelector('[data-testid="subagent-transcript"]'),
      ).not.toBeNull();
    } finally {
      tool.args = original;
      tool.rawOutput = originalOutput;
      act(() => availability.dispose());
    }
  },
);

it('keeps the transcript while paused and refreshes after an in-flight request crosses recovery', async () => {
  vi.useFakeTimers();
  const { server, availability } = offlineDaemon();
  let rejectRequest!: (reason: unknown) => void;
  const pending = new Promise((_, reject) => {
    rejectRequest = reject;
  });
  workspaceClient.resolveSubagentSession
    .mockResolvedValueOnce({ sessionId: 'subagent-session', status: 'running' })
    .mockReturnValueOnce(pending)
    .mockResolvedValue({ sessionId: 'subagent-session', status: 'completed' });
  try {
    const container = await mountRecoveringDetail(
      availability,
      '/work/project',
    );
    server.healthy = true;
    await act(async () => {
      await availability.check(true);
      await availability.check(true);
    });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(1);
    server.healthy = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(2);
    await act(async () => {
      await availability.check(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-testid="subagent-transcript"]'),
    ).not.toBeNull();
    server.healthy = true;
    await act(async () => {
      await availability.check(true);
    });
    await act(async () => {
      rejectRequest(new DaemonUnavailableError());
    });
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(3);
    expect(container.textContent).not.toContain('Loading');
  } finally {
    act(() => availability.dispose());
  }
});

it('clears an exhausted initial load error after automatic recovery', async () => {
  vi.useFakeTimers();
  const { server, availability } = offlineDaemon();
  workspaceClient.resolveSubagentSession.mockRejectedValue(
    Object.assign(new Error('Not found'), { status: 404 }),
  );
  try {
    const container = await mountRecoveringDetail(availability);
    await act(async () => vi.advanceTimersByTimeAsync(9_000));
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(4);
    expect(container.textContent).toContain('Failed to load agent details');
    await act(async () => availability.check(true));
    workspaceClient.resolveSubagentSession.mockResolvedValue({
      sessionId: 'subagent-session',
      status: 'completed',
    });
    server.healthy = true;
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(5);
    expect(availability.getSnapshot()).toBe('available');
    expect(container.textContent).not.toContain('Failed to load agent details');
    expect(
      container.querySelector('[data-testid="subagent-transcript"]'),
    ).not.toBeNull();
  } finally {
    act(() => availability.dispose());
  }
});

it('opens subagent and fork transcript outputs in source-scoped panel tabs', async () => {
  workspaceClient.resolveSubagentSession.mockResolvedValue({
    sessionId: 'subagent-session',
    status: 'running',
  });
  const onRightPanelOpen = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SubagentDetail
          sessionId="parent-session"
          rootToolCallId="agent-1"
          initialRootTool={
            {
              ...(messages[0] as Extract<Message, { role: 'tool_group' }>)
                .tools[0],
              startTime: 40_000,
            } as ACPToolCall
          }
          workspaceCwd="/work/project"
          onRightPanelOpen={onRightPanelOpen}
        />
      </I18nProvider>,
    );
    await Promise.resolve();
  });

  expect(latestMessageListProps.current).toMatchObject({
    activeTurnStartedAt: 40_000,
    catchingUp: true,
    isChildSession: true,
    turnFileChanges: expect.any(Map),
    turnArtifacts: expect.any(Map),
  });
  // The subagent prompt renders as the transcript's own user bubble (like the
  // main agent), not as a separate overview block: the first user message is
  // not hidden and no standalone prompt panel is shown.
  expect(latestMessageListProps.current?.['hideFirstUserMessage']).toBe(
    undefined,
  );
  expect(container.querySelector('pre[class*="prompt"]')).toBeNull();
  expect(messagesFromBlocks).toHaveBeenCalledWith(
    expect.any(Function),
    animationFrameBlocks,
  );

  const openOutput = latestMessageListProps.current?.[
    'onTurnOutputOpen'
  ] as (request: {
    id: 'review';
    kind: 'review';
    title: string;
    turnId: string;
    changes: [];
    workspaceCwd: string;
    workspaceId: string;
  }) => void;
  act(() => {
    openOutput({
      id: 'review',
      kind: 'review',
      title: 'Review',
      turnId: 'turn-1',
      changes: [],
      workspaceCwd: '/work/project',
      workspaceId: 'project-id',
    });
  });

  expect(onRightPanelOpen).toHaveBeenCalledWith({
    id: 'review',
    kind: 'review',
    title: 'Review',
    turnId: 'turn-1',
    changes: [],
    unfilteredChanges: [],
    sourceSessionId: 'subagent-session',
    workspaceCwd: '/work/project',
    workspaceId: 'project-id',
  });
});

it('renders the subagent transcript with compact mode when the panel provides it', async () => {
  workspaceClient.resolveSubagentSession.mockResolvedValue({
    sessionId: 'subagent-session',
    status: 'running',
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <CompactModeContext.Provider value={true}>
          <SubagentDetail
            sessionId="parent-session"
            rootToolCallId="agent-1"
            initialRootTool={
              {
                ...(messages[0] as Extract<Message, { role: 'tool_group' }>)
                  .tools[0],
                startTime: 40_000,
              } as ACPToolCall
            }
            workspaceCwd="/work/project"
          />
        </CompactModeContext.Provider>
      </I18nProvider>,
    );
    await Promise.resolve();
  });

  const transcript = container.querySelector(
    '[data-testid="subagent-transcript"]',
  );
  expect(transcript?.getAttribute('data-compact-mode')).toBe('true');
});

it('opens a nested subagent within the parent session scope', async () => {
  workspaceClient.resolveSubagentSession.mockResolvedValue({
    sessionId: 'subagent-session',
    status: 'completed',
  });
  const onOpenSubagent = vi.fn();
  container = document.createElement('div');
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SubagentDetail
          sessionId="parent-session"
          rootToolCallId="agent-1"
          initialRootTool={
            (messages[0] as Extract<Message, { role: 'tool_group' }>).tools[0]
          }
          workspaceCwd="/work/project"
          onOpenSubagent={onOpenSubagent}
        />
      </I18nProvider>,
    );
    await Promise.resolve();
  });

  const nestedTool = {
    callId: 'nested-agent-1',
    toolName: 'agent',
    title: 'agent: nested',
    status: 'completed',
  } as ACPToolCall;
  act(() => latestOpenSubagent.current?.(nestedTool));
  expect(onOpenSubagent).toHaveBeenCalledWith(
    nestedTool,
    'parent-session',
    '/work/project',
  );
  act(() => latestOpenSubagent.current?.(nestedTool, 'original-chat-a'));
  expect(onOpenSubagent).toHaveBeenLastCalledWith(
    nestedTool,
    'original-chat-a',
    '/work/project',
  );
});

it('backs off polling after repeated failures following a running result', async () => {
  vi.useFakeTimers();
  workspaceClient.resolveSubagentSession
    .mockResolvedValueOnce({
      sessionId: 'subagent-session',
      status: 'running',
    })
    .mockRejectedValue(new Error('session unavailable'));
  container = document.createElement('div');
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SubagentDetail
          sessionId="parent-session"
          rootToolCallId="agent-1"
          initialRootTool={
            (messages[0] as Extract<Message, { role: 'tool_group' }>).tools[0]
          }
        />
      </I18nProvider>,
    );
    await Promise.resolve();
  });

  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(5);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(6);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(7);
});

it('resets the retry budget after a running poll recovers', async () => {
  vi.useFakeTimers();
  const running = { sessionId: 'subagent-session', status: 'running' as const };
  workspaceClient.resolveSubagentSession
    .mockResolvedValueOnce(running)
    .mockRejectedValueOnce(new Error('outage 1'))
    .mockRejectedValueOnce(new Error('outage 2'))
    .mockRejectedValueOnce(new Error('outage 3'))
    .mockRejectedValueOnce(new Error('outage 4'))
    .mockResolvedValueOnce(running)
    .mockRejectedValue(new Error('new outage'));
  container = document.createElement('div');
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SubagentDetail
          sessionId="parent-session"
          rootToolCallId="agent-1"
          initialRootTool={
            (messages[0] as Extract<Message, { role: 'tool_group' }>).tools[0]
          }
        />
      </I18nProvider>,
    );
    await Promise.resolve();
  });

  await act(async () => vi.advanceTimersByTimeAsync(12_000));
  expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(5);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(6);
  await act(async () => vi.advanceTimersByTimeAsync(6_000));
  expect(workspaceClient.resolveSubagentSession).toHaveBeenCalledTimes(8);
});

it.each([false, true])(
  'handles a pending file preview across a subagent rerender with session change=%s',
  async (changeSession) => {
    previewTest.enabled = true;
    workspaceClient.resolveSubagentSession.mockResolvedValue({
      sessionId: 'subagent-session',
      status: 'running',
    });
    const onRightPanelOpen = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const renderDetail = async () => {
      await act(async () => {
        root!.render(
          <I18nProvider language="en">
            <SubagentDetail
              sessionId="parent-session"
              rootToolCallId="agent-1"
              initialRootTool={
                (messages[0] as Extract<Message, { role: 'tool_group' }>)
                  .tools[0]
              }
              workspaceCwd="/work/project"
              onRightPanelOpen={onRightPanelOpen}
            />
          </I18nProvider>,
        );
      });
    };
    await renderDetail();
    const button = container.querySelector<HTMLButtonElement>(
      'button[title="View the current file"]',
    );
    expect(button).not.toBeNull();
    let resolveStat!: (value: { type: string }) => void;
    workspaceActions.stat.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStat = resolve;
      }),
    );
    await act(async () => button!.click());
    if (changeSession) connection.sessionId = 'another-subagent-session';
    await renderDetail();
    expect(workspaceActions.stat).toHaveBeenCalledTimes(2);
    await act(async () => resolveStat({ type: 'file' }));
    if (changeSession) {
      expect(onRightPanelOpen).not.toHaveBeenCalled();
    } else {
      expect(onRightPanelOpen).toHaveBeenCalledTimes(1);
      expect(onRightPanelOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'attachment',
          workspacePath: '/work/project/note.txt',
          workspaceCwd: '/work/project',
          sourceSessionId: 'subagent-session',
        }),
      );
    }
  },
);

it.each([true, false])(
  'only offers standalone agent cancellation (workflow=%s)',
  async (workflow) => {
    workspaceClient.resolveSubagentSession.mockResolvedValue({
      sessionId: 'subagent-session',
      status: 'running',
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <I18nProvider language="en">
          <SubagentDetail
            sessionId="parent-session"
            rootToolCallId="workflow-agent"
            initialRootTool={{
              callId: 'workflow-agent',
              toolName: 'agent',
              status: 'in_progress',
              rawOutput: {
                type: 'task_execution',
                ...(workflow ? { workflowRunId: 'wf-1' } : {}),
              },
            }}
          />
        </I18nProvider>,
      );
    });
    const stop = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Stop',
    );
    expect(Boolean(stop)).toBe(!workflow);
    if (stop) {
      workspaceClient.cancelSubagentSession.mockResolvedValue({
        cancelled: true,
      });
      await act(async () => stop.click());
      expect(workspaceClient.cancelSubagentSession).toHaveBeenCalledWith(
        'parent-session',
        'workflow-agent',
      );
    }
  },
);

it('registers reported artifacts for the subagent session (R6-1)', async () => {
  // The detail view runs under its own DaemonSessionProvider for the
  // subagent session; App's registration mount only covers the main session.
  connection.catchingUp = false;
  connection.capabilities = { features: ['session_artifacts'] };
  sessionArtifactsState.hydrated = true;
  animationFrameBlocks.push({
    kind: 'assistant',
    meta: {
      source: 'slash_command',
      sessionArtifacts: [
        {
          title: 'report',
          workspacePath: 'report.html',
          kind: 'html',
          storage: 'workspace',
        },
      ],
    },
  });
  workspaceClient.resolveSubagentSession.mockResolvedValue({
    sessionId: 'subagent-session',
    status: 'completed',
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SubagentDetail
          sessionId="parent-session"
          rootToolCallId="agent-1"
          initialRootTool={
            (messages[0] as Extract<Message, { role: 'tool_group' }>).tools[0]
          }
          workspaceCwd="/work/project"
        />
      </I18nProvider>,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(registrationActions.addArtifact).toHaveBeenCalledTimes(1);
  expect(registrationActions.addArtifact).toHaveBeenCalledWith({
    title: 'report',
    workspacePath: 'report.html',
    kind: 'html',
    storage: 'workspace',
  });
});
