// @vitest-environment jsdom

import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider, getTranslator, loadLanguage } from '../../i18n';

const {
  connection,
  providerProps,
  latestChatPaneProps,
  renameSession,
  sendPrompt,
  transcript,
  catalogController,
} = vi.hoisted(() => ({
  connection: {
    commands: undefined as Array<{ name: string; source: string }> | undefined,
    status: 'idle',
    sessionId: undefined as string | undefined,
    workspaceCwd: undefined as string | undefined,
    displayName: undefined as string | undefined,
    loadingTranscript: false,
    catchingUp: false,
  },
  providerProps: {
    current: undefined as Record<string, unknown> | undefined,
  },
  latestChatPaneProps: {
    current: undefined as Record<string, unknown> | undefined,
  },
  renameSession: vi.fn().mockResolvedValue(undefined),
  sendPrompt: vi.fn(
    async (
      _prompt: string,
      options?: {
        onAdmitted?: () => void;
      },
    ) => {
      options?.onAdmitted?.();
    },
  ),
  transcript: {
    blocks: [] as Array<{
      kind: string;
      text?: string;
      images?: Array<{ data: string; mimeType: string }>;
    }>,
    hasMore: false,
    loading: false,
    capacityReached: false,
    paginationError: undefined as string | undefined,
  },
  catalogController: {
    invalidateWorkspace: vi.fn(),
    sessionCreated: vi.fn(),
    promptAdmitted: vi.fn(),
    renamed: vi.fn(),
    turnCompleted: vi.fn(),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: (props: {
    children: ReactNode;
    [key: string]: unknown;
  }) => {
    providerProps.current = props;
    return props.children;
  },
  useConnection: () => connection,
  useActions: () => ({ renameSession, sendPrompt }),
  useWorkspace: () => ({ client: {}, workspaceCwd: '/work/project' }),
  useTranscriptBlocks: () => transcript.blocks,
  useTranscriptHistory: () => transcript,
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => catalogController,
}));

vi.mock('../ChatPane', () => ({
  ChatPane: (props: Record<string, unknown>) => {
    latestChatPaneProps.current = props;
    return <div data-testid="side-task-chat" />;
  },
}));

const { SideTaskPanel } = await import('./SideTaskPanel');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderSideTask(
  props: Partial<ComponentProps<typeof SideTaskPanel>> = {},
) {
  root!.render(
    <I18nProvider language="en">
      <SideTaskPanel
        tabId="side-task:side-session-1"
        sessionId="side-session-1"
        parentSessionId="parent-session"
        workspaceCwd="/work/project"
        title="Side task"
        createSession={vi.fn()}
        onCreated={vi.fn()}
        onTitleChange={vi.fn()}
        {...props}
      />
    </I18nProvider>,
  );
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  connection.commands = undefined;
  vi.useRealTimers();
  connection.status = 'idle';
  connection.sessionId = undefined;
  connection.workspaceCwd = undefined;
  connection.displayName = undefined;
  connection.loadingTranscript = false;
  connection.catchingUp = false;
  providerProps.current = undefined;
  latestChatPaneProps.current = undefined;
  transcript.blocks = [];
  transcript.hasMore = false;
  transcript.loading = false;
  transcript.capacityReached = false;
  transcript.paginationError = undefined;
  renameSession.mockClear();
  renameSession.mockResolvedValue(undefined);
  sendPrompt.mockClear();
  catalogController.invalidateWorkspace.mockClear();
  catalogController.promptAdmitted.mockClear();
  catalogController.renamed.mockClear();
});

it('creates a side task and reports the new session id', async () => {
  const onCreated = vi.fn();
  const onTitleChange = vi.fn();
  const createSession = vi.fn().mockResolvedValue({
    sessionId: 'side-session-1',
    displayName: 'Side task',
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SideTaskPanel
          tabId="side-task:draft:1"
          parentSessionId="parent-session"
          workspaceCwd="/work/project"
          title="Side task"
          createSession={createSession}
          onCreated={onCreated}
          onTitleChange={onTitleChange}
        />
      </I18nProvider>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(createSession).toHaveBeenCalledWith(
    'side-task:draft:1',
    'parent-session',
    'Side task',
  );
  expect(onCreated).toHaveBeenCalledWith('side-task:draft:1', 'side-session-1');
  expect(onTitleChange).toHaveBeenCalledWith('side-task:draft:1', 'Side task');
});

it('keeps the derived clientId within the daemon limit for a details tab', async () => {
  // The daemon rejects client ids over 128 chars (MAX_CLIENT_ID_LENGTH).
  // A details tab id carries a uuid request id; with a uuid parent session
  // the derived `side-task:<parent>:<tabId>` must still fit. A longer id
  // 400s the pane's load and the initial prompt is never sent.
  const parentId = 'da424824-c6a7-4ce5-a5fd-9b12c9255bef';
  const requestId = '06a69fb6-7293-4f61-a279-e7b3963b1cd3';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    renderSideTask({
      tabId: `side-task:details:${requestId}`,
      parentSessionId: parentId,
      sessionId: 'side-session-1',
    });
    await Promise.resolve();
  });

  const clientId = providerProps.current?.['clientId'];
  expect(typeof clientId).toBe('string');
  expect((clientId as string).length).toBeLessThanOrEqual(128);
});

it('bounds and sanitizes the derived clientId for long or special-character async toolCallIds', async () => {
  const parentId = 'da424824-c6a7-4ce5-a5fd-9b12c9255bef';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  for (const toolCallId of ['call_' + 'x'.repeat(80), 'call/foo+bar=1|2']) {
    await act(async () => {
      renderSideTask({
        tabId: `side-task:details:${toolCallId}`,
        parentSessionId: parentId,
        sessionId: '7f4e9d38-2b1a-4c6e-9a8d-1f2e3d4c5b6a',
      });
      await Promise.resolve();
    });

    const clientId = providerProps.current?.['clientId'];
    expect(typeof clientId).toBe('string');
    expect((clientId as string).length).toBeLessThanOrEqual(128);
    expect(clientId).toMatch(/^[A-Za-z0-9._:-]+$/);
  }
});

it('does not report a failed creation after the draft unmounts', async () => {
  let rejectCreation: ((error: Error) => void) | undefined;
  const createSession = vi.fn(
    () =>
      new Promise<never>((_resolve, reject) => {
        rejectCreation = reject;
      }),
  );
  const onError = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SideTaskPanel
          tabId="side-task:draft:1"
          parentSessionId="parent-session"
          workspaceCwd="/work/project"
          title="Side task"
          createSession={createSession}
          onCreated={vi.fn()}
          onTitleChange={vi.fn()}
          onError={onError}
        />
      </I18nProvider>,
    );
    await Promise.resolve();
  });
  act(() => root!.unmount());
  root = null;

  await act(async () => {
    rejectCreation?.(new Error('create failed'));
    await Promise.resolve();
  });

  expect(onError).not.toHaveBeenCalled();
});

it('reports a successful creation after the draft unmounts', async () => {
  let resolveCreation:
    | ((value: { sessionId: string; displayName?: string }) => void)
    | undefined;
  const createSession = vi.fn(
    () =>
      new Promise<{ sessionId: string; displayName?: string }>((resolve) => {
        resolveCreation = resolve;
      }),
  );
  const onCreated = vi.fn();
  const onTitleChange = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <SideTaskPanel
          tabId="side-task:draft:1"
          parentSessionId="parent-session"
          workspaceCwd="/work/project"
          title="Side task"
          createSession={createSession}
          onCreated={onCreated}
          onTitleChange={onTitleChange}
        />
      </I18nProvider>,
    );
    await Promise.resolve();
  });
  act(() => root!.unmount());
  root = null;

  await act(async () => {
    resolveCreation?.({
      sessionId: 'side-session-1',
      displayName: 'Created side task',
    });
    await Promise.resolve();
  });

  expect(onCreated).toHaveBeenCalledWith('side-task:draft:1', 'side-session-1');
  expect(onTitleChange).not.toHaveBeenCalled();
});

it('does not retry creation after a prop change until the user requests it', async () => {
  const createSession = vi
    .fn()
    .mockRejectedValueOnce(new Error('create failed'))
    .mockResolvedValue({
      sessionId: 'side-session-1',
      displayName: 'Renamed task',
    });
  const onCreated = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const renderDraft = (title: string) => (
    <I18nProvider language="en">
      <SideTaskPanel
        tabId="side-task:draft:1"
        parentSessionId="parent-session"
        workspaceCwd="/work/project"
        title={title}
        createSession={createSession}
        onCreated={onCreated}
        onTitleChange={vi.fn()}
      />
    </I18nProvider>
  );

  await act(async () => {
    root!.render(renderDraft('Side task'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(createSession).toHaveBeenCalledOnce();

  await act(async () => {
    root!.render(renderDraft('Renamed task'));
    await Promise.resolve();
  });
  expect(createSession).toHaveBeenCalledOnce();

  await act(async () => {
    const retryButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Try again',
    );
    expect(retryButton).not.toBeUndefined();
    retryButton?.click();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(createSession).toHaveBeenCalledTimes(2);
  expect(createSession).toHaveBeenLastCalledWith(
    'side-task:draft:1',
    'parent-session',
    'Renamed task',
  );
  expect(onCreated).toHaveBeenCalledWith('side-task:draft:1', 'side-session-1');
});

it.each(['/work/project', '/work/secondary'])(
  'renders a restored side task in its workspace %s',
  (workspaceCwd) => {
    connection.sessionId = 'side-session-1';
    connection.workspaceCwd = workspaceCwd;
    connection.displayName = 'Investigate flaky tests';
    connection.status = 'connected';
    transcript.blocks = [{ kind: 'user' }];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const onTitleChange = vi.fn();
    const onRightPanelOpen = vi.fn();
    const onArtifactsChange = vi.fn();
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <SideTaskPanel
            tabId="side-task:side-session-1"
            sessionId="side-session-1"
            parentSessionId="parent-session"
            workspaceCwd={workspaceCwd}
            title="Side task"
            createSession={vi.fn()}
            onCreated={vi.fn()}
            onTitleChange={onTitleChange}
            onRightPanelOpen={onRightPanelOpen}
            onArtifactsChange={onArtifactsChange}
          />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="side-task-chat"]'),
    ).not.toBeNull();
    expect(latestChatPaneProps.current).toMatchObject({
      title: 'Investigate flaky tests',
      workspaceCwd,
      embedded: true,
      onRightPanelOpen,
      onPaneArtifactsChange: onArtifactsChange,
    });
    expect(
      latestChatPaneProps.current?.['onFirstPromptAdmitted'],
    ).toBeUndefined();
    expect(providerProps.current).toMatchObject({
      sessionId: 'side-session-1',
      workspaceCwd,
      autoConnect: true,
    });
  },
);

it('threads unavailable models to its chat pane', () => {
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  transcript.blocks = [{ kind: 'user' }];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const unavailableModels = [{ id: 'qwen-max', tooltip: 'Need Pro' }];
  const mountUnavailableModelTooltip = () => undefined;
  act(() => {
    renderSideTask({ unavailableModels, mountUnavailableModelTooltip });
  });
  expect(latestChatPaneProps.current?.unavailableModels).toEqual(
    unavailableModels,
  );
  expect(latestChatPaneProps.current?.mountUnavailableModelTooltip).toBe(
    mountUnavailableModelTooltip,
  );
});

it('threads model management policy to its chat pane', () => {
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  transcript.blocks = [{ kind: 'user' }];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const modelManagement = { allowAdd: false, allowDelete: false };
  act(() => {
    renderSideTask({ modelManagement });
  });
  expect(latestChatPaneProps.current?.modelManagement).toEqual(modelManagement);
});

it('does not send a disabled model setup command as the initial side-task prompt', async () => {
  connection.commands = [{ name: 'auth', source: 'builtin-command' }];
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onImageIngestionNotice = vi.fn();
  const onInitialPromptRefused = vi.fn();
  await act(async () => {
    renderSideTask({
      initialPrompt: '/auth',
      modelManagement: { allowAdd: false },
      onImageIngestionNotice,
      onInitialPromptRefused,
    });
    await Promise.resolve();
  });
  expect(sendPrompt).not.toHaveBeenCalled();
  expect(onImageIngestionNotice).toHaveBeenCalledTimes(1);
  expect(onImageIngestionNotice).toHaveBeenCalledWith(
    'warning',
    'Adding models is disabled by the host.',
  );
  // The refusal must be terminal for the tab: the parent is told to drop the
  // stored prompt, so a later remount neither re-toasts nor replays it.
  expect(onInitialPromptRefused).toHaveBeenCalledWith(
    'side-task:side-session-1',
  );

  await act(async () => root!.unmount());
  root = createRoot(container);
  await act(async () => {
    renderSideTask({
      initialPrompt: undefined,
      modelManagement: { allowAdd: false },
      onImageIngestionNotice,
      onInitialPromptRefused,
    });
    await Promise.resolve();
  });
  expect(onImageIngestionNotice).toHaveBeenCalledTimes(1);
  expect(sendPrompt).not.toHaveBeenCalled();
});

it('does not replay a refused initial prompt after the host re-allows adds', async () => {
  connection.commands = [{ name: 'auth', source: 'builtin-command' }];
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onImageIngestionNotice = vi.fn();
  const onInitialPromptRefused = vi.fn();
  await act(async () => {
    renderSideTask({
      initialPrompt: '/auth',
      modelManagement: { allowAdd: false },
      onImageIngestionNotice,
      onInitialPromptRefused,
    });
    await Promise.resolve();
  });
  expect(onInitialPromptRefused).toHaveBeenCalledWith(
    'side-task:side-session-1',
  );
  expect(sendPrompt).not.toHaveBeenCalled();

  await act(async () => root!.unmount());
  root = createRoot(container);
  await act(async () => {
    renderSideTask({
      initialPrompt: undefined,
      modelManagement: { allowAdd: true },
      onImageIngestionNotice,
      onInitialPromptRefused,
    });
    await Promise.resolve();
  });
  expect(sendPrompt).not.toHaveBeenCalled();
});

it('threads sessionWorkflowEnabled to its chat pane', () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Investigate flaky tests';
  connection.status = 'connected';
  transcript.blocks = [{ kind: 'user' }];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    renderSideTask({ sessionWorkflowEnabled: true });
  });

  expect(latestChatPaneProps.current?.sessionWorkflowEnabled).toBe(true);
});

it('names a restored empty side task from its first prompt', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  act(() => {
    renderSideTask({ onTitleChange });
  });

  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('Investigate restored task');
    await Promise.resolve();
  });

  expect(renameSession).toHaveBeenCalledWith('Investigate restored task');
  expect(catalogController.renamed).toHaveBeenCalledWith(
    '/work/project',
    'side-session-1',
    'Investigate restored task',
  );
  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:side-session-1',
    'Investigate restored task',
    true,
  );
});

it('keeps first-text naming available after an image-only user prompt', () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  transcript.blocks = [
    {
      kind: 'user',
      images: [{ data: 'Ym1w', mimeType: 'image/bmp' }],
    },
  ];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    renderSideTask();
  });

  expect(latestChatPaneProps.current?.['onFirstPromptAdmitted']).toEqual(
    expect.any(Function),
  );
});

it('keeps the existing side-task title for a bare slash command', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onTitleChange = vi.fn();
  act(() => {
    renderSideTask({ onTitleChange });
  });
  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('/review');
  });
  expect(renameSession).not.toHaveBeenCalled();
  expect(onTitleChange).not.toHaveBeenCalledWith(
    'side-task:side-session-1',
    '/review',
    true,
  );
});

it('truncates the first-prompt title on the code-point boundary of the unit cap', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  act(() => {
    renderSideTask({ onTitleChange });
  });

  // 198 a (198 units) plus the emoji (2 units) exactly fill the 200-unit
  // cap: the cut lands on the code-point boundary and keeps the whole emoji.
  const longPrompt = `${'a'.repeat(198)}\u{1F600} trailing`;
  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )(longPrompt);
    await Promise.resolve();
  });

  const expected = `${'a'.repeat(198)}\u{1F600}`;
  expect(renameSession).toHaveBeenCalledWith(expected);
  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:side-session-1',
    expected,
    true,
  );
});

it('propagates the daemon-stored title when the rename reports it', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  renameSession.mockResolvedValue({
    displayName: 'Clamped by the daemon',
  });
  const onTitleChange = vi.fn();
  act(() => {
    renderSideTask({ onTitleChange });
  });

  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('Investigate the restored task');
    await Promise.resolve();
  });

  expect(renameSession).toHaveBeenCalledWith('Investigate the restored task');
  expect(catalogController.renamed).toHaveBeenCalledWith(
    '/work/project',
    'side-session-1',
    'Clamped by the daemon',
  );
  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:side-session-1',
    'Clamped by the daemon',
    true,
  );
});

it('folds line breaks so the tab title and the daemon rename stay in sync', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  act(() => {
    renderSideTask({ onTitleChange });
  });

  const expected = 'Investigate the restored task with the failing test';
  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('Investigate the restored task\nwith the failing test');
    await Promise.resolve();
  });

  expect(renameSession).toHaveBeenCalledWith(expected);
  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:side-session-1',
    expected,
    true,
  );
});

it('names the side task when the first prompt carries C1 controls the daemon accepts', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  act(() => {
    renderSideTask({ onTitleChange });
  });

  const expected = 'Fix login on mobile';
  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('Fix login\u0085on mobile');
    await Promise.resolve();
  });

  expect(renameSession).toHaveBeenCalledWith(expected);
  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:side-session-1',
    expected,
    true,
  );
});

it('does not name the side task from a blank first prompt', async () => {
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  act(() => {
    renderSideTask({ onTitleChange });
  });

  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('\n\n  \n');
    await Promise.resolve();
  });

  expect(renameSession).not.toHaveBeenCalled();
  expect(onTitleChange).not.toHaveBeenCalled();
});

it('sends the /btw question as the first side-task prompt', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  await act(async () => {
    renderSideTask({
      initialPrompt: 'Explain the current implementation',
      modelManagement: { allowAdd: false },
      onTitleChange,
    });
    await Promise.resolve();
  });

  expect(sendPrompt).toHaveBeenCalledWith(
    'Explain the current implementation',
    expect.objectContaining({ onAdmitted: expect.any(Function) }),
  );
  expect(renameSession).toHaveBeenCalledWith(
    'Explain the current implementation',
  );
  expect(catalogController.promptAdmitted).toHaveBeenCalledWith(
    '/work/project',
    'side-session-1',
  );
  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:side-session-1',
    'Explain the current implementation',
    true,
  );
});

it('does not re-send a retained initial prompt to a child that already has a user prompt', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  transcript.blocks = [{ kind: 'user', text: 'the explanation already ran' }];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    renderSideTask({ initialPrompt: 'Explain the pending question' });
    await Promise.resolve();
  });

  expect(sendPrompt).not.toHaveBeenCalled();
});

it.each([
  ['image', { images: [{ data: 'AQID', mimeType: 'image/png' }] }],
  ['file', { files: [{ name: 'notes.txt', mimeType: 'text/plain' }] }],
  [
    'resource link',
    {
      resourceLinks: [
        {
          type: 'resource_link',
          uri: 'file:///tmp/notes.txt',
          name: 'notes.txt',
        },
      ],
    },
  ],
])(
  'does not re-send a retained initial prompt to a child whose only user prompt is %s-only',
  async (_label, media) => {
    connection.sessionId = 'side-session-1';
    connection.displayName = 'Side task';
    connection.status = 'connected';
    // Media-only prompts submit with empty text; the child is not empty.
    transcript.blocks = [{ kind: 'user', text: '', ...media }];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      renderSideTask({ initialPrompt: 'Explain the pending question' });
      await Promise.resolve();
    });

    expect(sendPrompt).not.toHaveBeenCalled();
  },
);

it.each([
  ['en', 'The main session is waiting'],
  ['zh-CN', '主会话正在等我'],
])(
  'names a details child from the question, not the instruction boilerplate (%s)',
  async (language, boilerplatePrefix) => {
    // R1-1 / R2-4: both the EN and zh-CN details prompts lead with the question
    // snapshot so the generic first-prompt naming (first 200 code points) yields
    // a question-derived title rather than the identical instruction prefix.
    connection.sessionId = 'side-session-1';
    connection.displayName = 'Side task';
    connection.status = 'connected';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const question = 'Which cache backend should the session use?';
    const questions = `1. ${question}\n   - SQLite: local file database\n   - Redis: in-memory store`;
    const detailsPrompt = getTranslator(language as 'en' | 'zh-CN')(
      'askUser.detailsPrompt',
      { questions },
    );

    await act(async () => {
      renderSideTask({
        initialPrompt: detailsPrompt,
        modelManagement: { allowAdd: false },
      });
      await Promise.resolve();
    });

    expect(sendPrompt).toHaveBeenCalledWith(
      detailsPrompt,
      expect.objectContaining({ onAdmitted: expect.any(Function) }),
    );
    const title = renameSession.mock.calls[0]?.[0] as string;
    expect(title).toContain(question);
    expect(title.startsWith(boilerplatePrefix)).toBe(false);
  },
);

it.each([
  [
    'en',
    'every heading, body sentence, list item, and label must be in English',
    'self-contained single-file HTML (inline CSS, no external resources). Language requirement: write the entire page in English',
  ],
  [
    'zh-CN',
    '整页必须用简体中文写作',
    '（内联 CSS，不引用外部资源）。语言要求：整页必须用简体中文写作',
  ],
])(
  'details prompt carries a whole-page language requirement (%s)',
  (language, requirement, placement) => {
    const prompt = getTranslator(language as 'en' | 'zh-CN')(
      'askUser.detailsPrompt',
      { questions: '1. Which cache backend?' },
    );
    expect(prompt).toContain(requirement);
    // Pin placement, not just presence: the language requirement must sit
    // immediately after the HTML instruction, not buried late in the prompt.
    expect(prompt).toContain(placement);
    // The question snapshot still leads (question-derived naming) and the
    // instruction tokens survive the language strengthening.
    expect(prompt.startsWith('1. Which cache backend?')).toBe(true);
    expect(prompt).toContain('ASD-STE100');
    expect(prompt).toContain('.qwen/tmp/');
  },
);

it.each([
  [
    'en',
    'Files under .qwen/tmp/ are not registered as session artifacts automatically',
    'call the record_artifact tool with a short title, kind html, and workspacePath set to the saved file',
    'Finally reply with the file path',
  ],
  [
    'zh-CN',
    '.qwen/tmp/ 下的文件不会自动登记为会话产物',
    '调用 record_artifact 工具（title 为简短标题，kind 为 html，workspacePath 为已保存的文件）',
    '最后回复文件路径',
  ],
  [
    'ru',
    'Файлы в .qwen/tmp/ не регистрируются автоматически',
    'вызови инструмент record_artifact',
    'Затем укажи в ответе путь',
  ],
  [
    'zh-TW',
    '.qwen/tmp/ 下的檔案不會自動登錄',
    '呼叫 record_artifact 工具',
    '最後回覆檔案路徑',
  ],
  [
    'ar',
    'لا تُسجّل الملفات ضمن .qwen/tmp/ تلقائيًا',
    'استدعِ أداة record_artifact',
    'أخيرًا ردّ بمساره',
  ],
  [
    'ja',
    '.qwen/tmp/ 配下のファイルは自動的にセッション成果物として登録されないため',
    'record_artifact ツールを呼び出してください（title は短い見出し、kind は html、workspacePath は保存したファイル）',
    '最後にファイルパスと 1 文の要約を返信してください',
  ],
] as const)(
  'details prompt tells the child to record the saved file as an artifact (%s)',
  async (language, autoRecordNote, recordStep, replyStep) => {
    // #16962: the mandated output location .qwen/tmp/ is skipped by the
    // write_file auto artifact recording (dot directory), so the page never
    // surfaces as a turn-output card with a Preview action unless the child
    // records it explicitly. Pin the note plus the record step before the
    // final reply in every locale.
    await loadLanguage(language);
    const prompt = getTranslator(language)('askUser.detailsPrompt', {
      questions: '1. Which cache backend?',
    });
    expect(prompt).toContain(autoRecordNote);
    expect(prompt).toContain(recordStep);
    const instruction = prompt.slice(
      prompt.indexOf(recordStep),
      prompt.indexOf(replyStep),
    );
    for (const field of ['title', 'kind', 'html', 'workspacePath']) {
      expect(instruction).toContain(field);
    }
    expect(prompt.indexOf(recordStep)).toBeLessThan(prompt.indexOf(replyStep));
  },
);

it.each(['en', 'zh-CN', 'ru', 'zh-TW', 'ar', 'ja'])(
  'emits no details prompt in transcript mode: %s',
  async (language) => {
    vi.stubEnv('MODE', 'transcript');
    await loadLanguage(language);
    expect(
      getTranslator(language)('askUser.detailsPrompt', {
        questions: '1. Which cache backend?',
      }),
    ).toBe('');
    vi.unstubAllEnvs();
  },
);

it('sends a retained initial prompt once transcript loading completes', async () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  connection.loadingTranscript = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    renderSideTask({ initialPrompt: 'Explain the pending question' });
    await Promise.resolve();
  });
  expect(sendPrompt).not.toHaveBeenCalled();

  connection.loadingTranscript = false;
  await act(async () => {
    renderSideTask({ initialPrompt: 'Explain the pending question' });
    await Promise.resolve();
  });
  expect(sendPrompt).toHaveBeenCalledTimes(1);
  expect(sendPrompt).toHaveBeenCalledWith(
    'Explain the pending question',
    expect.objectContaining({ onAdmitted: expect.any(Function) }),
  );
});

it('does not patch a different workspace after side-task admission', async () => {
  connection.sessionId = 'side-session-1';
  connection.workspaceCwd = '/work/other';
  connection.displayName = 'Side task';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    renderSideTask({ initialPrompt: 'Explain the current implementation' });
    await Promise.resolve();
  });

  expect(catalogController.promptAdmitted).not.toHaveBeenCalled();
  expect(catalogController.renamed).not.toHaveBeenCalled();
});

it('does not rename a restored side task when older history exists', () => {
  connection.sessionId = 'side-session-1';
  connection.displayName = 'Existing task';
  connection.status = 'connected';
  transcript.hasMore = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    renderSideTask({ title: 'Existing task' });
  });

  expect(
    latestChatPaneProps.current?.['onFirstPromptAdmitted'],
  ).toBeUndefined();
});

it.each([
  ['loading', { loading: true }],
  ['capacity reached', { capacityReached: true }],
  ['pagination failed', { paginationError: 'history unavailable' }],
])('does not rename when transcript history is incomplete: %s', (_, state) => {
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  Object.assign(transcript, state);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    renderSideTask();
  });

  expect(
    latestChatPaneProps.current?.['onFirstPromptAdmitted'],
  ).toBeUndefined();
});

it('names a newly created side task from its first prompt', async () => {
  connection.sessionId = 'side-session-1';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <SideTaskPanel
          tabId="side-task:draft:1"
          sessionId="side-session-1"
          parentSessionId="parent-session"
          workspaceCwd="/work/project"
          title="Side task"
          shouldNameFromFirstPrompt
          createSession={vi.fn()}
          onCreated={vi.fn()}
          onTitleChange={onTitleChange}
        />
      </I18nProvider>,
    );
  });

  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('Investigate cache invalidation');
    await Promise.resolve();
  });

  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:draft:1',
    'Investigate cache invalidation',
    true,
  );
  expect(renameSession).toHaveBeenCalledWith('Investigate cache invalidation');

  act(() => {
    root!.render(null);
  });
  transcript.blocks = [{ kind: 'user' }];
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <SideTaskPanel
          tabId="side-task:draft:1"
          sessionId="side-session-1"
          parentSessionId="parent-session"
          workspaceCwd="/work/project"
          title="Investigate cache invalidation"
          shouldNameFromFirstPrompt={false}
          createSession={vi.fn()}
          onCreated={vi.fn()}
          onTitleChange={onTitleChange}
        />
      </I18nProvider>,
    );
  });

  expect(
    latestChatPaneProps.current?.['onFirstPromptAdmitted'],
  ).toBeUndefined();
});

it('names a side task from a quote chip plus a typed question without the fence markers', async () => {
  connection.sessionId = 'side-session-1';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <SideTaskPanel
          tabId="side-task:draft:1"
          sessionId="side-session-1"
          parentSessionId="parent-session"
          workspaceCwd="/work/project"
          title="Side task"
          shouldNameFromFirstPrompt
          createSession={vi.fn()}
          onCreated={vi.fn()}
          onTitleChange={onTitleChange}
        />
      </I18nProvider>,
    );
  });

  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('<quoted-message>\nFix mobile login\n</quoted-message>\nWhat broke?');
    await Promise.resolve();
  });

  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:draft:1',
    'Fix mobile login What broke',
    true,
  );
  expect(renameSession).toHaveBeenCalledWith('Fix mobile login What broke');

  act(() => {
    root!.render(null);
  });
});

it('retries the first-prompt title before marking it complete', async () => {
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  renameSession
    .mockRejectedValueOnce(new Error('temporary failure'))
    .mockResolvedValueOnce(undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  const onError = vi.fn();
  act(() => {
    renderSideTask({
      tabId: 'side-task:draft:1',
      shouldNameFromFirstPrompt: true,
      onTitleChange,
      onError,
    });
  });

  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('Retry this title');
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(renameSession).toHaveBeenCalledTimes(2);
  expect(renameSession).toHaveBeenNthCalledWith(1, 'Retry this title');
  expect(renameSession).toHaveBeenNthCalledWith(2, 'Retry this title');
  expect(onTitleChange).toHaveBeenCalledWith(
    'side-task:draft:1',
    'Retry this title',
    true,
  );
  expect(onError).not.toHaveBeenCalled();
});

it('bounds first-prompt title retries and reports the final failure', async () => {
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  const failure = new Error('persistent failure');
  renameSession.mockRejectedValue(failure);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  const onTitleChange = vi.fn();
  const onError = vi.fn();
  act(() => {
    renderSideTask({
      tabId: 'side-task:draft:1',
      shouldNameFromFirstPrompt: true,
      onTitleChange,
      onError,
    });
  });

  await act(async () => {
    (
      latestChatPaneProps.current?.['onFirstPromptAdmitted'] as (
        text: string,
      ) => void
    )('Keep this title');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(renameSession).toHaveBeenCalledTimes(3);
  expect(onTitleChange).not.toHaveBeenCalledWith(
    'side-task:draft:1',
    'Keep this title',
    true,
  );
  expect(onError).toHaveBeenCalledWith(failure, 'Failed to name side task');
});

it('waits for the command snapshot before classifying an initial project auth command', async () => {
  connection.sessionId = 'side-session-1';
  connection.status = 'connected';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const props = {
    initialPrompt: '/auth acme',
    modelManagement: { allowAdd: false },
    onInitialPromptRefused: vi.fn(),
  };
  await act(async () => {
    renderSideTask(props);
  });
  expect(sendPrompt).not.toHaveBeenCalled();
  expect(props.onInitialPromptRefused).not.toHaveBeenCalled();
  connection.commands = [
    { name: 'clear', source: 'builtin-command' },
    { name: 'auth', source: 'project' },
  ];
  await act(async () => {
    renderSideTask(props);
  });
  expect(sendPrompt).toHaveBeenCalledExactlyOnceWith(
    '/auth acme',
    expect.anything(),
  );
  expect(props.onInitialPromptRefused).not.toHaveBeenCalled();
});

it.each([false, true])(
  'keeps an unresolved initial prompt after the metadata timeout (intervening prompt=%s)',
  async (interveningPrompt) => {
    vi.useFakeTimers();
    connection.sessionId = 'side-session-1';
    connection.status = 'connected';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const props = {
      initialPrompt: '/auth acme',
      modelManagement: { allowAdd: false },
      onInitialPromptRefused: vi.fn(),
      onImageIngestionNotice: vi.fn(),
    };
    await act(async () => {
      renderSideTask(props);
    });
    await act(async () => {
      vi.advanceTimersByTime(4_999);
    });
    expect(props.onImageIngestionNotice).not.toHaveBeenCalled();
    await act(async () => {
      renderSideTask({ ...props });
      vi.advanceTimersByTime(1);
    });
    expect(props.onImageIngestionNotice).toHaveBeenCalledExactlyOnceWith(
      'warning',
      'Command information is still unavailable. Your side-task prompt has been kept and will be checked when it loads.',
    );
    expect(props.onInitialPromptRefused).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
    if (interveningPrompt)
      transcript.blocks = [{ kind: 'user', text: 'another question' }];
    connection.commands = [
      { name: 'clear', source: 'builtin-command' },
      { name: 'auth', source: 'project' },
    ];
    await act(async () => {
      renderSideTask(props);
    });
    expect(sendPrompt).toHaveBeenCalledTimes(interveningPrompt ? 0 : 1);
    expect(props.onInitialPromptRefused).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(props.onImageIngestionNotice).toHaveBeenCalledTimes(1);
  },
);
