// @vitest-environment jsdom

import { act, useContext, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getManagedClientId } from './managed-session-storage';
import { sideQueryContext } from './managed-side-query.test-fixtures';
import { getSlashCommandCompletionResult } from '../../completions/slashCompletion';
import * as pendingStorage from './managed-pending-storage';
import { I18nProvider } from '../../i18n';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
} from '../../customization';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentSessionEvent,
} from './managed-agent-provider';
import type { EditorHandle } from '../../hooks/useComposerCore';
import type { ComponentProps } from 'react';
import {
  ToolDetailsContext,
  type ToolDetailsLoader,
} from '../messages/tools/ToolDetailsContext';

const mocks = vi.hoisted(() => ({
  useWorkspace: vi.fn(),
  restoreEditorDraft: vi.fn<() => string>(),
  commitAccepted: vi.fn(),
  loadToolDetails: undefined as ToolDetailsLoader | undefined,
  messageListProps: undefined as
    | Pick<
        ComponentProps<(typeof import('../MessageList'))['MessageList']>,
        'messages' | 'showRetryHint' | 'onRetryClick'
      >
    | undefined,
  clearEditor: vi.fn(),
  editorProps: undefined as
    | ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    | undefined,
  client: {
    listSessions: vi.fn(),
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    subscribeEvents: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: mocks.useWorkspace,
  // The shared approval card asks whether a tool is an agent launch.
  isAgentTool: () => false,
}));
// The terminal surface renders xterm, which jsdom cannot host; mock it so the
// panel can mount in the page-level terminal tests.
const terminalMock = {
  cols: 80,
  rows: 24,
  loadAddon: vi.fn(),
  open: vi.fn(),
  resize: vi.fn(),
  write: vi.fn((_text: string, callback?: () => void) => callback?.()),
  writeln: vi.fn(),
  focus: vi.fn(),
  blur: vi.fn(),
  refresh: vi.fn(),
  dispose: vi.fn(),
  onData: vi.fn((_listener: (data: string) => void) => ({ dispose: vi.fn() })),
  parser: {
    registerCsiHandler: vi.fn(
      (_id: { final: string }, _handler: () => boolean) => ({
        dispose: vi.fn(),
      }),
    ),
  },
};
vi.mock('@xterm/xterm', () => ({ Terminal: vi.fn(() => terminalMock) }));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(() => ({ fit: vi.fn() })),
}));
const localFilesBridge = vi.hoisted(() => ({
  status: { phase: 'idle', blocker: null } as {
    phase: string;
    blocker: null;
    rootName?: string;
    toolCount?: number;
  },
  connect: vi.fn(),
  disconnect: vi.fn(),
}));
vi.mock('../../local-files/useManagedLocalFilesBridge', () => ({
  useManagedLocalFilesBridge: () => localFilesBridge,
}));
vi.mock('../MessageList', () => ({
  MessageList: ({
    messages,
    hasOlderHistory,
    onLoadOlderHistory,
    onToolResultOpen,
    pendingApproval,
    welcomeHeader,
    showRetryHint,
    onRetryClick,
    tailContent,
  }: {
    messages: ComponentProps<
      (typeof import('../MessageList'))['MessageList']
    >['messages'];
    hasOlderHistory: boolean;
    onLoadOlderHistory: () => Promise<void>;
    onToolResultOpen?: (itemId: string) => void;
    pendingApproval?: unknown;
    welcomeHeader?: ReactNode;
    showRetryHint?: boolean;
    onRetryClick?: () => void;
    tailContent?: ReactNode;
  }) => {
    mocks.messageListProps = { messages, showRetryHint, onRetryClick };
    mocks.loadToolDetails = useContext(ToolDetailsContext);
    return (
      <>
        {welcomeHeader}
        {tailContent}
        <button onClick={() => onToolResultOpen?.('item-1')}>
          Open tool output
        </button>
        <pre data-testid="messages">{JSON.stringify(messages)}</pre>
        {/* The real MessageList keys its folding off this prop, so the mock has
          to expose it for the join between the two to be observed. */}
        <pre data-testid="message-list-pending-approval">
          {JSON.stringify(pendingApproval ?? null)}
        </pre>
        {hasOlderHistory && (
          <button onClick={() => void onLoadOlderHistory()}>
            Older history
          </button>
        )}
      </>
    );
  },
}));

vi.mock('../ChatEditor', async () => {
  const { forwardRef, useImperativeHandle, useRef, useState } = await import(
    'react'
  );
  return {
    ChatEditor: forwardRef<
      EditorHandle,
      ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    >((props, ref) => {
      mocks.editorProps = props;
      const [value, setValue] = useState(
        () => props.composerInput?.text ?? mocks.restoreEditorDraft(),
      );
      const input = useRef<HTMLTextAreaElement>(null);
      const update = (text: string) => {
        setValue(text);
        props.onInputTextChange?.(text);
      };
      useImperativeHandle(
        ref,
        () =>
          ({
            setText: update,
            clearText: () => update(''),
            clear: () => {
              mocks.clearEditor();
              update('');
            },
            getText: () => input.current?.value ?? '',
            focus: () => input.current?.focus(),
          }) as EditorHandle,
      );
      return (
        <form
          data-managed-composer-scope={props.composerScopeKey}
          onSubmit={(event) => {
            event.preventDefault();
            // Matches the real editor: a submit-disabled composer keeps the
            // draft and never reaches the page's submit path.
            if (props.submitDisabled) return;
            const accepted = props.onSubmit(value, undefined, undefined, () => {
              mocks.commitAccepted();
              update('');
            });
            if (accepted !== false) update('');
          }}
        >
          <textarea
            ref={input}
            aria-label={props.placeholderText}
            value={value}
            disabled={props.disabled}
            onChange={(event) => update(event.target.value)}
          />
          <button
            type="submit"
            disabled={
              props.disabled ||
              props.submitDisabled ||
              props.isPreparing ||
              !value.trim()
            }
          >
            Send
          </button>
          {props.isRunning && (
            <button
              type="button"
              disabled={!props.onCancel || props.isPreparing}
              onClick={props.onCancel}
            >
              Stop managed task
            </button>
          )}
        </form>
      );
    }),
  };
});

import { ManagedSessionsPage } from './ManagedSessionsPage';

function summary(
  sessionId = 's1',
  extra: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId,
    activeTurnId: 'p1',
    title: `Task ${sessionId}`,
    createdAt: 10,
    updatedAt: 20,
    admittedAt: 10,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false },
    ...extra,
  };
}

function event(id: number, text: string): ManagedAgentSessionEvent {
  return {
    id,
    at: id,
    type: 'assistant_delta',
    sessionId: 's1',
    turnId: 'p1',
    data: { text },
  };
}

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe('ManagedSessionsPage host integration', () => {
  let container: HTMLDivElement;
  let root: Root;
  let onSelect: ReturnType<typeof vi.fn>;
  let provider: ManagedAgentProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.messageListProps = undefined;
    mocks.restoreEditorDraft.mockReturnValue('');
    provider = {
      storageKey: 'http://managed-test',
      canCancel: true,
      ...mocks.client,
    };
    sessionStorage.clear();
    localStorage.clear();
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary()],
    });
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id),
    );
    mocks.client.getTranscript.mockResolvedValue({
      events: [
        event(1, 'Persisted answer'),
        { ...event(2, ''), type: 'completed' },
      ],
      lastEventId: 2,
    });
    mocks.client.subscribeEvents.mockImplementation(async function* (
      _id: string,
      opts: { signal: AbortSignal },
    ) {
      await new Promise<void>((resolve) => {
        if (opts.signal.aborted) resolve();
        else
          opts.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
      });
      yield* [];
    });
    mocks.client.createSession.mockResolvedValue({
      sessionId: 'created',
      turnId: 'p-new',
    });
    mocks.client.submitPrompt.mockResolvedValue({
      sessionId: 's1',
      turnId: 'p-next',
    });
    mocks.client.cancel.mockResolvedValue({
      sessionId: 's1',
      turnId: 'p1',
      operationId: 'cancel-1',
    });
    mocks.client.queryCancelOperation.mockResolvedValue({
      sessionId: 's1',
      operationId: 'cancel-1',
      type: 'cancel',
      status: 'running',
      replayed: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    onSelect = vi.fn();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function render(
    sessionId?: string,
    language: 'en' | 'zh-CN' | 'zh-TW' | 'ru' | 'ar' = 'en',
    managedAgentProvider: ManagedAgentProvider | null = provider,
    navigationTarget?: HTMLElement | null,
    interactive = true,
    extraProps: Partial<ComponentProps<typeof ManagedSessionsPage>> = {},
    customization: WebShellCustomization = {},
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language={language}>
          <WebShellCustomizationProvider value={customization}>
            <ManagedSessionsPage
              sessionId={sessionId}
              onSelectSession={onSelect}
              managedAgentProvider={managedAgentProvider ?? undefined}
              navigationTarget={navigationTarget}
              interactive={interactive}
              {...extraProps}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
      await flush();
    });
  }

  async function click(label: string) {
    const button = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === label,
    );
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
      await flush();
    });
  }

  async function input(text: string) {
    const textarea = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(textarea, text);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function seedPending(record: {
    idempotencyKey: string;
    text: string;
    draftText?: string;
    sessionId?: string;
    queued?: boolean;
  }) {
    const clientId = getManagedClientId(provider.storageKey);
    sessionStorage.setItem(
      `qwen-managed-pending:${provider.storageKey}:${clientId}`,
      JSON.stringify(record),
    );
  }

  async function focusAndClickDiscard() {
    const discard = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === 'Discard this request',
    );
    expect(discard).toBeDefined();
    discard!.focus();
    await act(async () => {
      discard!.click();
      await flush();
    });
  }

  it('keeps the workspace total and pagination during host search', async () => {
    vi.useFakeTimers();
    const workspace = { workspaceId: 'ws', cwdRelative: '.' };
    const first = summary('apples', { workspace });
    const second = summary('oranges', { workspace });
    provider.workspaceBinding = {
      agentId: 'agent',
      list: vi.fn().mockResolvedValue({
        supported: true,
        data: [{ ...workspace, displayName: 'Fruit', state: 'active' }],
      }),
      get: vi.fn(),
      createEmpty: vi.fn(),
    };
    provider.listSessions = vi.fn().mockResolvedValue({
      sessions: [first, second],
      nextCursor: 'more',
    });
    provider.searchSessions = vi.fn().mockResolvedValue({
      hits: [{ session: first, match: { field: 'title' } }],
      truncated: false,
    });
    const slot = document.createElement('aside');
    const show = (navigationSearch: string) =>
      render(undefined, 'en', provider, slot, true, {
        navigationSearch,
        renderNavigation: (children) => <aside>{children}</aside>,
      });
    await show('');
    await show('apples');
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(provider.searchSessions).toHaveBeenCalledOnce();
    const nav = container.querySelector('[data-managed-sessions-nav]')!;
    expect(nav.textContent).toContain('Task apples');
    expect(nav.textContent).not.toContain('Task oranges');
    const header = nav.querySelector<HTMLButtonElement>(
      '[data-managed-workspace] button',
    )!;
    await act(async () => header.focus());
    await act(async () => vi.advanceTimersByTimeAsync(350));
    expect(
      document.querySelector('[data-web-shell-workspace-sessions]')
        ?.textContent,
    ).toContain('2+');
  });

  it('keeps Managed slash suggestions independent of the host hidden commands', async () => {
    provider = {
      ...provider,
      sideQueries: {
        context: vi.fn().mockResolvedValue(sideQueryContext),
        list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
        create: vi.fn(),
        get: vi.fn(),
        stream: vi.fn(),
        cancel: vi.fn(),
      },
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: {
          canSend: true,
          canCancel: false,
          btw: true,
          recap: true,
        },
      }),
    );
    const customization = { hiddenCommands: new Set(['btw']) };
    await render('s1', 'en', provider, undefined, true, {}, customization);
    const menu = getSlashCommandCompletionResult(
      '/',
      1,
      mocks.editorProps?.commands ?? [],
    );
    expect(menu?.items.map((item) => item.label)).toEqual(
      expect.arrayContaining(['/btw', '/recap']),
    );
  });

  it.each([true, false])(
    'renders both host lists in the supplied slots (custom renderers=%s)',
    async (custom) => {
      provider = {
        ...provider,
        lifecycle: { submit: vi.fn(), unarchive: vi.fn(), query: vi.fn() },
      };
      const nav = document.createElement('aside');
      const archive = document.createElement('aside');
      const renderNavigation = vi.fn((children: ReactNode) => (
        <div data-active>{children}</div>
      ));
      const renderArchivedNavigation = vi.fn((children: ReactNode) => (
        <div data-archive>{children}</div>
      ));
      await render('s1', 'en', provider, nav, true, {
        archivedNavigationTarget: archive,
        ...(custom && { renderNavigation, renderArchivedNavigation }),
      });
      if (custom) {
        expect(renderNavigation).toHaveBeenCalled();
        expect(renderArchivedNavigation).toHaveBeenCalled();
      }
      expect(
        (custom
          ? container.querySelector('[data-active]')
          : nav
        )?.querySelector('nav[aria-label="Managed sessions"]'),
      ).toBeTruthy();
      expect(
        (custom
          ? container.querySelector('[data-archive]')
          : archive
        )?.querySelector('[data-managed-archived-sessions]'),
      ).toBeTruthy();
    },
  );

  it.each([false, true])(
    'shows list attention for the last session when navigation becomes inactive (grouped=%s)',
    async (grouped) => {
      if (grouped) {
        provider = {
          ...provider,
          workspaceBinding: {
            agentId: 'agent',
            list: vi.fn().mockResolvedValue({ supported: true, data: [] }),
            get: vi.fn(),
            createEmpty: vi.fn(),
          },
        };
      }
      const detail = summary('s1', {
        phase: 'agent_running',
        workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      });
      const pending = {
        ...detail,
        pendingApproval: true,
        pendingQuestion: true,
      };
      mocks.client.listSessions.mockResolvedValue({
        sessions: [pending, { ...pending, sessionId: 's2', title: 'Task s2' }],
      });
      mocks.client.getSession.mockResolvedValue({
        ...detail,
        title: 'Updated title',
      });
      const nav = document.createElement('aside');
      const row = (id: string) =>
        nav.querySelector(`[data-managed-session-id="${id}"]`)!;
      const reasons = 'Waiting for approval · User input needed';
      for (const navigationActive of [true, false, true]) {
        await render('s1', 'en', provider, nav, true, { navigationActive });
        expect(row('s1').hasAttribute('aria-current')).toBe(navigationActive);
        expect(row('s1').textContent).toBe(
          navigationActive ? 'Updated title' : `Updated title${reasons}`,
        );
        expect(row('s2').textContent).toContain(reasons);
      }
      expect(mocks.client.listSessions).toHaveBeenCalledOnce();
    },
  );

  it('hides the empty marker while a shell command is busy without messages', async () => {
    let finish!: () => void;
    const runUserShell = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        activeTurnId: undefined,
        capabilities: { canSend: true, canCancel: false, userShell: true },
      }),
    );
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    await render('s1', 'en', { ...provider, runUserShell }, null);
    const pane = container.querySelector('[data-managed-home]')!;
    expect(pane.hasAttribute('data-managed-empty')).toBe(true);
    await input('!pwd');
    await click('Send');
    expect(runUserShell).toHaveBeenCalledOnce();
    expect(pane.hasAttribute('data-managed-empty')).toBe(false);
    await act(async () => {
      finish();
      await flush();
    });
    expect(pane.hasAttribute('data-managed-empty')).toBe(true);
  });

  it('resumes focus from the parked nav inside a shadow root after discard', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.appendChild(container);
    try {
      let release!: (value: ManagedAgentSessionSummary) => void;
      mocks.client.getSession.mockImplementationOnce(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            release = resolve;
          }),
      );
      seedPending({
        idempotencyKey: 'key-1',
        text: 'Restore me',
        sessionId: 's1',
      });
      await render('s1');
      await focusAndClickDiscard();
      expect(shadow.activeElement).toBe(container.querySelector('nav'));
      expect(document.activeElement).toBe(host);
      await act(async () => {
        release(summary('s1'));
        await flush();
      });
      expect(shadow.activeElement).toBe(container.querySelector('textarea'));
    } finally {
      host.remove();
    }
  });

  it('keeps the empty-state marker when a pending restore fails while a retry is busy', async () => {
    const command = vi.fn(() => new Promise<void>(() => {}));
    provider = {
      ...provider,
      userMessages: {
        query: vi.fn().mockResolvedValue({
          sessionId: 's1',
          revision: 0,
          paused: false,
          messages: [],
        }),
        command,
      },
    };
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    seedPending({
      idempotencyKey: 'queued-1',
      text: 'Queued prompt',
      sessionId: 's1',
      queued: true,
    });
    await render('s1', 'en', provider, null);
    expect(mocks.messageListProps?.showRetryHint).toBe(true);

    let failRestore!: (reason?: unknown) => void;
    const readSpy = vi
      .spyOn(pendingStorage, 'readManagedPending')
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            failRestore = reject;
          }),
      );
    try {
      // Changing hostSessionOnly switches pendingKey while keeping sessionId,
      // starting a new restore while the previous key's pendingHere stays active.
      await render('s1', 'en', provider, null, true, { hostSessionOnly: true });
      await act(async () => {
        mocks.messageListProps?.onRetryClick?.();
        await flush();
      });
      expect(command).toHaveBeenCalledOnce();
      expect(mocks.editorProps?.isPreparing).toBe(true);
      expect(
        container
          .querySelector('[data-managed-home]')
          ?.getAttribute('data-managed-empty'),
      ).toBeNull();

      await act(async () => {
        failRestore(new Error('storage failed'));
        await flush();
      });
      expect(container.textContent).toContain(
        'may already have been submitted',
      );
      expect(mocks.editorProps?.isPreparing).toBe(true);
      expect(
        container
          .querySelector('[data-managed-home]')
          ?.getAttribute('data-managed-empty'),
      ).toBe('true');
    } finally {
      readSpy.mockRestore();
    }
  });

  it('routes each managed group to its sidebar slot without duplicating sessions', async () => {
    provider.workspaceBinding = {
      agentId: 'agent',
      list: vi.fn().mockResolvedValue({ supported: true, data: [] }),
      get: vi.fn(),
      createEmpty: vi.fn(),
    };
    const detail = summary('s1', {
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    mocks.client.listSessions.mockResolvedValue({ sessions: [detail] });
    mocks.client.getSession.mockResolvedValue(detail);
    const nav = document.createElement('aside');
    const slot = document.createElement('div');
    document.body.append(slot);
    const selector = '[data-managed-session-id="s1"]';
    await render('s1', 'en', provider, nav, true, {
      sidebarHostFilters: {
        mixed: true,
        workspaceFilter: 'all',
        archivedSearchQuery: '',
        archivedWorkspaceFilter: 'all',
        useActionSheet: false,
        workspaceTargets: new Map([['ws-a', slot]]),
      },
    });
    expect(slot.querySelector(selector)).not.toBeNull();
    expect(slot.textContent).toContain('Managed');
    expect(nav.querySelector(selector)).toBeNull();
    await render('s1', 'en', provider, nav, true, {
      sidebarHostFilters: {
        mixed: true,
        workspaceFilter: 'managed:ws-a',
        archivedSearchQuery: '',
        archivedWorkspaceFilter: 'all',
        useActionSheet: false,
      },
    });
    expect(
      nav.querySelector('[data-managed-workspace="ws-a"]')?.textContent,
    ).toContain('Managed');
    expect(slot.childElementCount).toBe(0);
    expect(nav.querySelector(selector)).not.toBeNull();
    slot.remove();
  });

  it('keeps managed placeholder copy on the creation screen when host alignment is off', async () => {
    provider.workspaceBinding = {
      agentId: 'agent-a',
      modelPresets: [{ agentId: 'agent-a', label: 'agent-a' }],
      list: vi.fn(async () => ({
        data: [],
        defaultWorkspace: null,
        supported: true,
      })),
      get: vi.fn(),
      createEmpty: vi.fn(),
      createSession: vi.fn(async () => ({ sessionId: 's-created' }) as never),
    };
    await render(
      undefined,
      'en',
      provider,
      null,
      true,
      {},
      {
        composerPlaceholders: { idle: 'Host idle hint' },
      },
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toBe('Message the managed agent');
  });

  it('keeps Escape from arming cancellation while conversation search is open and mirrors dialogOpen', async () => {
    mocks.client.getSession.mockImplementation(async () =>
      summary('s1', {
        phase: 'agent_running',
        capabilities: { canSend: false, canCancel: true },
      }),
    );
    await render('s1', 'en', provider, null);
    expect(mocks.editorProps?.dialogOpen).toBe(false);
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[data-managed-conversation-search-trigger]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
      await flush();
    });
    expect(document.querySelector('[data-conversation-search]')).not.toBeNull();
    expect(mocks.editorProps?.dialogOpen).toBe(true);

    const searchInput = document.querySelector<HTMLInputElement>(
      '[data-conversation-search] input[type="search"]',
    )!;
    await act(async () => {
      searchInput.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await flush();
    });
    expect(document.querySelector('[data-conversation-search]')).toBeNull();
    expect(mocks.editorProps?.dialogOpen).toBe(false);
    expect(mocks.client.cancel).not.toHaveBeenCalled();
    // A subsequent single Escape only arms the confirmation window; it does
    // not cancel, proving the search-close Escape did not arm it either.
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await flush();
    });
    expect(mocks.client.cancel).not.toHaveBeenCalled();
  });

  it('publishes workspaceOrder scoped to the active provider and drops stale handles across switches', async () => {
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const snapshots: Array<
      Parameters<
        NonNullable<
          ComponentProps<typeof ManagedSessionsPage>['onSidebarSnapshotChange']
        >
      >[0]
    > = [];
    const onSidebarSnapshotChange = vi.fn((snapshot) => {
      snapshots.push(snapshot);
    });
    const providerA: ManagedAgentProvider = {
      ...provider,
      storageKey: 'provider-a',
      workspaceBinding: {
        agentId: 'agent-a',
        modelPresets: [{ agentId: 'agent-a', label: 'agent-a' }],
        list: vi.fn(async () => ({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Alpha',
              state: 'active' as const,
              canCreateSession: true,
            },
            {
              workspaceId: 'ws-b',
              displayName: 'Beta',
              state: 'active' as const,
              canCreateSession: true,
            },
          ],
          defaultWorkspace: null,
          supported: true,
          workspaceOrder: true,
        })),
        get: vi.fn(),
        getOrder: vi.fn(async () => ['ws-b', 'ws-a']),
        setOrder: vi.fn(async (ids) => [...ids]),
        createEmpty: vi.fn(),
        createSession: vi.fn(async () => ({ sessionId: 's-a' }) as never),
      },
    };
    try {
      await render(undefined, 'en', providerA, slot, true, {
        onSidebarSnapshotChange,
      });
      await act(async () => {
        await flush();
      });
      const lastA = snapshots.at(-1);
      expect(lastA?.workspaceOrder?.scope).toBe('provider-a');
      expect(lastA?.workspaceOrder?.canReorder).toBe(true);
      expect(lastA?.workspaceOrder?.order).toEqual(['ws-b', 'ws-a']);

      // Dropping workspaceBinding on the same storageKey must drop workspaceOrder immediately
      // (pins the `grouped &&` guard independently of storageKey changes).
      snapshots.length = 0;
      const providerB: ManagedAgentProvider = {
        ...provider,
        storageKey: 'provider-a',
        workspaceBinding: undefined,
      };
      await render(undefined, 'en', providerB, slot, true, {
        onSidebarSnapshotChange,
      });
      for (const snap of snapshots) {
        expect(snap.workspaceOrder).toBeUndefined();
      }

      // Switching to another grouped provider must never emit provider-a's scope.
      snapshots.length = 0;
      let resolveC!: (ids: string[]) => void;
      const pendingC = new Promise<string[]>((resolve) => {
        resolveC = resolve;
      });
      const providerC: ManagedAgentProvider = {
        ...provider,
        storageKey: 'provider-c',
        workspaceBinding: {
          agentId: 'agent-c',
          modelPresets: [{ agentId: 'agent-c', label: 'agent-c' }],
          list: vi.fn(async () => ({
            data: [
              {
                workspaceId: 'ws-c1',
                displayName: 'C1',
                state: 'active' as const,
                canCreateSession: true,
              },
            ],
            defaultWorkspace: null,
            supported: true,
            workspaceOrder: true,
          })),
          get: vi.fn(),
          getOrder: vi.fn(() => pendingC),
          setOrder: vi.fn(async (ids) => [...ids]),
          createEmpty: vi.fn(),
          createSession: vi.fn(async () => ({ sessionId: 's-c' }) as never),
        },
      };
      await render(undefined, 'en', providerC, slot, true, {
        onSidebarSnapshotChange,
      });
      for (const snap of snapshots) {
        if (snap.workspaceOrder) {
          expect(snap.workspaceOrder.scope).toBe('provider-c');
        }
      }
      await act(async () => {
        resolveC(['ws-c1']);
        await flush();
      });
      expect(snapshots.at(-1)?.workspaceOrder?.scope).toBe('provider-c');
      expect(snapshots.at(-1)?.workspaceOrder?.canReorder).toBe(true);
      expect(snapshots.at(-1)?.workspaceOrder?.order).toEqual(['ws-c1']);
    } finally {
      slot.remove();
    }
  });
});
