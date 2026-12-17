// @vitest-environment jsdom
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockStore,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';
import { act } from 'react';
import { expect, it, vi } from 'vitest';

const recentReplyOverride = vi.hoisted(() => ({
  active: false,
  replyOnReturn: undefined as string | undefined,
}));
vi.mock('./hooks/useRecentSession', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./hooks/useRecentSession')>();
  return {
    ...actual,
    useRecentSession: (...args: Parameters<typeof actual.useRecentSession>) => {
      const result = actual.useRecentSession(...args);
      return recentReplyOverride.active
        ? { ...result, replyOnReturn: recentReplyOverride.replyOnReturn }
        : result;
    },
  };
});

const entry = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label="Quick recap"]');
const panel = () =>
  document.querySelector('[role="dialog"][aria-label="Quick recap"]');

async function openRecap() {
  testState.messages = [{ role: 'user', id: 'a', content: 'private goal' }];
  const { rerender } = renderApp();
  await flush();
  await act(async () => entry()!.click());
  expect(panel()?.textContent).toContain('private goal');
  return rerender;
}

it('recaps loaded messages without a recap capability or a running runtime', async () => {
  mockConnection.capabilities.features = [];
  mockConnection.status = 'disconnected';
  mockConnection.runtimeStopped = true;
  await openRecap();
  expect(panel()?.textContent).toContain('Stopped');
  expect(mockSessionActions.recapSession).not.toHaveBeenCalled();
  expect(mockStore.appendLocalUserMessage).not.toHaveBeenCalled();
});

it('hides recap for a disconnected connection that is not runtime-stopped', async () => {
  mockConnection.status = 'disconnected';
  mockConnection.runtimeStopped = false;
  testState.messages = [{ role: 'user', id: 'a', content: 'private goal' }];
  renderApp();
  await flush();
  expect(entry()).toBeNull();
});

it('hides recap when no visible transcript messages exist', async () => {
  testState.messages = [];
  renderApp();
  await flush();
  expect(entry()).toBeNull();
});

it('closes across workspaces even with the same session ID', async () => {
  const rerender = await openRecap();
  mockConnection.workspaceCwd = '/other';
  testState.messages = [{ role: 'user', id: 'b', content: 'another goal' }];
  rerender();
  expect(panel()).toBeNull();
  await act(async () => entry()!.click());
  expect(panel()?.textContent).toContain('another goal');
  expect(panel()?.textContent).not.toContain('private goal');
});

it('hides recap while the transcript is loading', async () => {
  const rerender = await openRecap();
  mockConnection.loadingTranscript = true;
  rerender();
  expect(panel()).toBeNull();
  expect(entry()).toBeNull();
});

it('shows recap when the configured header omits the title item', async () => {
  testState.messages = [{ role: 'user', id: 'a', content: 'private goal' }];
  renderApp({ header: { items: ['environment'] } });
  await flush();
  expect(entry()).not.toBeNull();
  await act(async () => entry()!.click());
  expect(panel()?.textContent).toContain('private goal');
});

it('hides recap while catching up or when the session is missing', async () => {
  const rerender = await openRecap();
  mockConnection.catchingUp = true;
  rerender();
  expect(panel()).toBeNull();
  expect(entry()).toBeNull();
  mockConnection.catchingUp = false;
  mockConnection.sessionId = undefined;
  mockConnection.missingSession = true;
  testState.messages = [{ role: 'user', id: 'a', content: 'private goal' }];
  rerender();
  await flush();
  expect(entry()).toBeNull();
});

it('closes recap across a same-workspace session switch', async () => {
  const rerender = await openRecap();
  mockConnection.sessionId = 'session-2';
  testState.messages = [{ role: 'user', id: 'b', content: 'second goal' }];
  rerender();
  expect(panel()).toBeNull();
  await act(async () => entry()!.click());
  expect(panel()?.textContent).toContain('second goal');
  expect(panel()?.textContent).not.toContain('private goal');
});

it('composes the compact header PR summary with the recap entry', async () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const observers = new Map<Element, ResizeObserverCallback>();
  globalThis.ResizeObserver = class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(element: Element) {
      observers.set(element, this.callback);
    }
    unobserve(element: Element) {
      observers.delete(element);
    }
    disconnect() {}
  } as typeof ResizeObserver;
  try {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    mockConnection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['workspace_qualified_rest_core', 'session_pr_refresh'],
    };
    mockWorkspace.client.sessionStatus.mockResolvedValue({
      sessionId: 'session-1',
      workspaceCwd: '/tmp/project',
      displayName: 'Session One',
      prs: [
        {
          number: 314,
          url: 'https://github.com/example/repo/pull/314',
          state: 'open',
        },
      ],
    });
    testState.messages = [{ role: 'user', id: 'a', content: 'private goal' }];
    const view = renderApp({
      sidebar: true,
      header: { items: ['title', 'sessionPr'] },
    });
    await flush();
    const layout = view.container.querySelector(
      '[data-sidebar-shell]',
    )!.parentElement!;
    const resize = observers.get(layout)!;
    Object.defineProperty(layout, 'clientWidth', {
      configurable: true,
      value: 560,
    });
    await act(async () => {
      resize([], {} as ResizeObserver);
    });
    await flush();
    expect(
      view.container.querySelector('[data-web-shell-session-pr-summary]'),
    ).not.toBeNull();
    expect(entry()).not.toBeNull();
    await act(async () => entry()!.click());
    expect(panel()?.textContent).toContain('private goal');
    expect(
      view.container.querySelector('[data-web-shell-session-pr-summary]'),
    ).not.toBeNull();
  } finally {
    globalThis.ResizeObserver = originalResizeObserver;
  }
});

it('wires away replies and running, approval and question state through App', async () => {
  recentReplyOverride.active = true;
  recentReplyOverride.replyOnReturn = 'reply-1';
  try {
    testState.messages = [
      { role: 'user', id: 'u', content: 'private goal' },
      {
        role: 'assistant',
        id: 'a',
        content: 'away answer',
        sourceRecordIds: ['reply-1'],
      },
    ];
    const { rerender } = renderApp();
    await flush();
    await act(async () => entry()!.click());
    expect(panel()?.textContent).toContain(
      'New assistant reply while you were away',
    );
    expect(panel()?.textContent).toContain('away answer');

    testState.streamingState = 'responding';
    rerender();
    await flush();
    expect(panel()?.textContent).toContain('Running');

    testState.streamingState = 'idle';
    testState.blocks = [
      {
        id: 'perm-1',
        kind: 'permission',
        resolved: false,
        requestId: 'req-1',
        sessionId: 'session-1',
        title: 'Run ls',
        toolCall: {
          toolCallId: 'tc-1',
          kind: 'execute',
          _meta: { toolName: 'run_shell_command' },
        },
        options: [
          {
            optionId: 'proceed_once',
            label: 'Allow',
            raw: { kind: 'allow_once' },
          },
          { optionId: 'cancel', label: 'Reject', raw: { kind: 'reject_once' } },
        ],
      },
    ];
    rerender();
    await flush();
    expect(panel()?.textContent).toContain('Waiting for approval');

    testState.blocks = [
      {
        id: 'perm-2',
        kind: 'permission',
        resolved: false,
        requestId: 'req-2',
        sessionId: 'session-1',
        title: 'Ask',
        toolCall: {
          toolCallId: 'tc-2',
          kind: 'other',
          _meta: { toolName: 'ask_user_question' },
          input: { questions: [{ question: 'Pick one', options: [] }] },
        },
        options: [
          {
            optionId: 'proceed_once',
            label: 'Submit',
            raw: { kind: 'allow_once' },
          },
          { optionId: 'cancel', label: 'Ignore', raw: { kind: 'reject_once' } },
        ],
      },
    ];
    rerender();
    await flush();
    expect(panel()?.textContent).toContain('Waiting for your response');
  } finally {
    recentReplyOverride.active = false;
    recentReplyOverride.replyOnReturn = undefined;
  }
});
