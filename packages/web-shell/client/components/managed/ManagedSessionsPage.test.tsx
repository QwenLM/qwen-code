// @vitest-environment jsdom

import { act, useContext, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isShellResultDisplay } from '@qwen-code/sdk/daemon';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { getManagedClientId } from './managed-session-storage';
import { modelShortcutKey } from '../model-shortcuts';
import { webcrypto } from 'node:crypto';
import { pendingQuestion } from './managed-question.test-fixtures';
import {
  sideQuery,
  sideQueryContext,
} from './managed-side-query.test-fixtures';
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
  ManagedAgentSessionTranscript,
  ManagedContextCompressionOperation,
  ManagedTask,
} from './managed-agent-provider';
import type { Message } from '../../adapters/types';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { getComposerDraftStorageKey } from '../../hooks/useComposerCore';
import { getSlashCommandCompletionResult } from '../../completions/slashCompletion';
import { createInputAnnotationsFromComposerTags } from '../../utils/composerTag';
import * as replyQuote from '../../utils/reply-quote';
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
            submit: () =>
              input.current?.form?.dispatchEvent(
                new Event('submit', { bubbles: true, cancelable: true }),
              ),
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
import { artifact, result } from './managed-tool-result.test-fixtures';
import { task, taskOperation } from './managed-task.test-fixtures';
import {
  diagnosticContext,
  diagnosticResources,
  diagnosticStats,
  diagnosticTrace,
} from './managed-diagnostics.test-fixtures';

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

const pendingAction = {
  actionId: 'tool_approval_1',
  sessionId: 's1',
  turnId: 'p1',
  functionCallId: 'call-1',
  toolName: 'write_file',
  inputRevision: 1,
  policyRevision: 'hosted-tool-approval/1',
  expiresAt: Date.now() + 600_000,
  options: [
    { id: 'allow', label: 'Allow' },
    { id: 'deny', label: 'Deny' },
  ],
};

describe('ManagedSessionsPage', () => {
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

  it.each([undefined, 's1'] as const)(
    'opens the static Managed capability inventory from session %s without new requests',
    async (sessionId) => {
      await render(sessionId);
      const calls = Object.values(mocks.client).map(
        (method) => method.mock.calls.length,
      );
      const trigger = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Managed capabilities',
      );
      expect(trigger).toBeDefined();
      await act(async () => trigger!.click());
      expect(document.querySelectorAll('[data-managed-surface]')).toHaveLength(
        35,
      );
      expect(
        Object.values(mocks.client).map((method) => method.mock.calls.length),
      ).toEqual(calls);
    },
  );

  it.each([undefined, 's1'])(
    'opens the same static inventory in the full-shell home layout from session %s without new requests',
    async (sessionId) => {
      const navigationTarget = document.createElement('div');
      document.body.appendChild(navigationTarget);
      try {
        await render(sessionId, 'en', provider, navigationTarget);
        const calls = Object.values(mocks.client).map(
          (method) => method.mock.calls.length,
        );
        const trigger = [...container.querySelectorAll('button')].find(
          (button) => button.textContent === 'Managed capabilities',
        );
        expect(trigger).toBeDefined();
        await act(async () => trigger!.click());
        expect(
          document.querySelectorAll('[data-managed-surface]'),
        ).toHaveLength(35);
        expect(
          Object.values(mocks.client).map((method) => method.mock.calls.length),
        ).toEqual(calls);
      } finally {
        navigationTarget.remove();
      }
    },
  );

  it('exposes the static inventory to an existing host-only Session without catalog or creation requests', async () => {
    await render('s1', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    const calls = Object.values(mocks.client).map(
      (method) => method.mock.calls.length,
    );
    const trigger = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Managed capabilities',
    );
    expect(trigger).toBeDefined();
    await act(async () => trigger!.click());
    expect(document.querySelectorAll('[data-managed-surface]')).toHaveLength(
      35,
    );
    expect(
      Object.values(mocks.client).map((method) => method.mock.calls.length),
    ).toEqual(calls);
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
    expect(mocks.client.createSession).not.toHaveBeenCalled();
  });

  it('keeps all toolbar actions wrappable when narrow layouts use long translations', async () => {
    await render('s1', 'ru');
    const newButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Новая управляемая задача',
    );
    const actions = container.querySelector(
      '[data-managed-surface-decisions-trigger]',
    );
    expect(newButton).toBeDefined();
    expect(actions).not.toBeNull();
    expect(actions!.textContent).toBe('Возможности Managed');
    expect(newButton!.parentElement!.className).toContain('flex-wrap');
    expect(actions!.parentElement!.className).toContain('flex-wrap');
  });

  it('intercepts BTW and recap before main-task busy and queue admission', async () => {
    const create = vi.fn().mockImplementation(async (_sessionId, request) => ({
      ...sideQuery,
      queryId: request.kind === 'recap' ? 'recap-1' : 'btw-1',
      kind: request.kind,
      trigger: request.trigger ?? 'manual',
      question: request.question ?? null,
    }));
    const queue = vi.fn();
    provider = {
      ...provider,
      userMessages: {
        query: vi.fn().mockResolvedValue({ paused: false, messages: [] }),
        command: queue,
      },
      sideQueries: {
        context: vi.fn().mockResolvedValue(sideQueryContext),
        list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
        create,
        get: vi.fn(),
        stream: vi.fn().mockImplementation(async function* () {}),
        cancel: vi.fn(),
      },
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        phase: 'agent_running',
        capabilities: {
          canSend: false,
          canCancel: true,
          btw: true,
          recap: true,
        },
      }),
    );
    await render('s1');
    await act(async () => {
      mocks.editorProps!.onSubmit(
        '/btw private follow-up',
        undefined,
        undefined,
        mocks.commitAccepted,
      );
      await flush();
    });
    expect(create).toHaveBeenCalledWith(
      's1',
      { kind: 'btw', question: 'private follow-up' },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(queue).not.toHaveBeenCalled();
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    await act(async () => {
      mocks.editorProps!.onSubmit(
        '/recap',
        undefined,
        undefined,
        mocks.commitAccepted,
      );
      await flush();
    });
    expect(create).toHaveBeenLastCalledWith(
      's1',
      { kind: 'recap', trigger: 'manual' },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(mocks.commitAccepted).toHaveBeenCalledTimes(2);
    expect(mocks.client.cancel).not.toHaveBeenCalled();
  });

  it.each([
    { home: false, language: 'en', title: 'Session diagnostics' },
    { home: true, language: 'zh-CN', title: '会话诊断' },
    { home: false, language: 'zh-TW', title: '會話診斷' },
    { home: true, language: 'ru', title: 'Диагностика сессии' },
  ] as const)(
    'opens $language diagnostics in a read-only Session and closes them on owner change (home: $home)',
    async ({ home, language, title }) => {
      const getContextUsage = vi.fn().mockResolvedValue(diagnosticContext);
      provider = {
        ...provider,
        diagnostics: {
          getContextUsage,
          getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
          getResources: vi.fn().mockResolvedValue(diagnosticResources),
          listAgentTrace: vi.fn().mockResolvedValue(diagnosticTrace),
        },
      };
      mocks.client.getSession.mockImplementation(async (id: string) =>
        summary(id, {
          phase: 'completed',
          capabilities: { canSend: false, canCancel: false, diagnostics: true },
        }),
      );
      const navigation = home ? null : undefined;
      await render('s1', language, provider, navigation, false);
      expect(getContextUsage).not.toHaveBeenCalled();
      const button = [...container.querySelectorAll('button')].find(
        (item) => item.textContent === title,
      );
      expect(button).toBeDefined();
      await act(async () => button!.click());
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'model-a',
      );
      const signal = getContextUsage.mock.calls[0][1].signal as AbortSignal;
      await render('s2', language, provider, navigation, false);
      expect(signal.aborted).toBe(true);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      await render('s1', language, provider, navigation, false);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(getContextUsage).toHaveBeenCalledTimes(1);
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    },
  );

  it.each([
    { terminal: true, withProvider: true, shown: true },
    { terminal: false, withProvider: true, shown: false },
    { terminal: null, withProvider: true, shown: false },
    { terminal: undefined, withProvider: true, shown: false },
    { terminal: true, withProvider: false, shown: false },
  ])(
    'gates the terminal entry on capabilities.terminal ($terminal, provider: $withProvider)',
    async ({ terminal, withProvider, shown }) => {
      provider = {
        ...provider,
        ...(withProvider
          ? {
              terminal: {
                ticket: vi.fn(),
                webSocketUrl: () => 'ws://managed-test/terminal',
              },
            }
          : {}),
      };
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          capabilities: {
            canSend: false,
            canCancel: false,
            ...(terminal === undefined ? {} : { terminal }),
          },
        }),
      );
      await render('s1');
      const button = [...container.querySelectorAll('button')].find(
        (item) => item.textContent === 'Terminal',
      );
      expect(button !== undefined).toBe(shown);
    },
  );

  it('runs composer shell input directly and displays its completed result', async () => {
    const runUserShell = vi.fn().mockResolvedValue(undefined);
    provider = { ...provider, runUserShell };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        activeTurnId: undefined,
        capabilities: { canSend: true, canCancel: false, userShell: true },
      }),
    );
    mocks.client.subscribeEvents.mockImplementation(async function* () {
      yield {
        id: 3,
        at: 30,
        type: 'user_shell',
        sessionId: 's1',
        turnId: '',
        data: { command: 'printf marker', output: 'marker', exitCode: 0 },
      };
    });
    await render('s1');
    expect(mocks.editorProps?.shellModeEnabled).toBe(true);
    await act(async () => {
      mocks.editorProps!.onSubmit(
        '!printf marker',
        undefined,
        undefined,
        mocks.commitAccepted,
      );
      await flush();
    });
    expect(runUserShell).toHaveBeenCalledExactlyOnceWith(
      's1',
      'printf marker',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(mocks.commitAccepted).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('marker');
  });

  it('keeps the draft on shell refusal without starting a model turn', async () => {
    const runUserShell = vi.fn().mockRejectedValue(new Error('Shell refused'));
    provider = { ...provider, runUserShell };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        activeTurnId: undefined,
        capabilities: { canSend: true, canCancel: false, userShell: true },
      }),
    );
    await render('s1');
    await act(async () => {
      mocks.editorProps!.onSubmit(
        '!printf marker',
        undefined,
        undefined,
        mocks.commitAccepted,
      );
      await flush();
    });
    expect(runUserShell).toHaveBeenCalledOnce();
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(mocks.commitAccepted).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Shell refused');
  });

  it('never releases the terminal across transient interactive and summary dips', async () => {
    vi.useFakeTimers();
    const sent: unknown[] = [];
    class FakeWs {
      static OPEN = 1;
      readyState = 0;
      binaryType = '';
      onopen: (() => void) | null = null;
      onclose: ((event: { code: number }) => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(
        public url: string,
        public protocols?: string | string[],
      ) {
        // Open the socket so the cleanup's readyState === OPEN release-frame
        // guard is actually exercised; a never-open fake leaves `sent` empty
        // and makes the no-release assertion below vacuous.
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send(data: unknown) {
        sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal('WebSocket', FakeWs);
    // The panel only connects inside requestAnimationFrame; fake timers queue
    // that frame but never run it, so without this stub the socket is never
    // constructed and the no-release assertion below stays vacuous.
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    provider = {
      ...provider,
      terminal: {
        ticket: vi
          .fn()
          .mockResolvedValue({ ticket: 't', expiresInSeconds: 30 }),
        webSocketUrl: () => 'ws://managed-test/terminal',
      },
    };
    // Drive a REAL summary refetch: the hook refreshes the summary on a
    // context_changed event. Without emitting one, the dip mock below is never
    // applied to currentSummary and the survival assertion stays vacuous.
    let emitContextChanged!: () => void;
    const contextChanged = new Promise<void>((resolve) => {
      emitContextChanged = resolve;
    });
    mocks.client.subscribeEvents.mockImplementation(async function* (
      _id: string,
      opts: { signal: AbortSignal },
    ) {
      await contextChanged;
      if (opts.signal.aborted) return;
      yield {
        id: 3,
        at: 3,
        type: 'context_changed',
        sessionId: 's1',
        turnId: 'p1',
        data: {},
      };
      await new Promise<void>((resolve) => {
        if (opts.signal.aborted) resolve();
        else
          opts.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
      });
    });
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, terminal: true },
      }),
    );
    await render('s1');
    const button = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === 'Terminal',
    );
    await act(async () => {
      button!.click();
      await flush();
    });
    await act(async () => vi.dynamicImportSettled());
    expect(document.querySelector('[data-managed-terminal]')).not.toBeNull();
    // A side panel opens: interactive dips false. In drawer mode the surface
    // detaches, and in docked mode it stays mounted; either way the live PTY
    // must never receive a release frame.
    await render('s1', 'en', provider, null, false);
    expect(sent).not.toContain('\x00{"type":"release"}');
    // A real summary refetch applies a capability dip (terminal absent). The
    // panel must not release the live PTY. Emitting context_changed drives
    // refreshSummary so the dip is actually applied to currentSummary, not
    // just mocked.
    mocks.client.getSession.mockResolvedValue(summary('s1', {}));
    await act(async () => {
      emitContextChanged();
      await flush();
    });
    expect(sent).not.toContain('\x00{"type":"release"}');
    // Positive witness that the socket was constructed and opened: the onopen
    // handler sends a resize control frame. Without it the no-release assertion
    // below could pass simply because no socket ever existed.
    expect(
      sent.some(
        (message) =>
          typeof message === 'string' &&
          message.startsWith('\x00{"type":"resize"'),
      ),
    ).toBe(true);
    expect(sent).not.toContain('\x00{"type":"release"}');
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('clears diagnostic content when the Session read loses permission', async () => {
    vi.useFakeTimers();
    const getContextUsage = vi.fn().mockResolvedValue(diagnosticContext);
    provider = {
      ...provider,
      diagnostics: {
        getContextUsage,
        getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
        getResources: vi.fn().mockResolvedValue(diagnosticResources),
        listAgentTrace: vi.fn().mockResolvedValue(diagnosticTrace),
      },
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, diagnostics: true },
      }),
    );
    await render('s1');
    await click('Session diagnostics');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'model-a',
    );
    mocks.client.getSession.mockRejectedValue(
      new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
    );
    await act(async () => vi.advanceTimersByTimeAsync(3_500));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).not.toContain('Session diagnostics');
    expect(getContextUsage.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it.each(
    [true, false].flatMap((enabled) =>
      [true, false].map((home) => ({ enabled, home })),
    ),
  )(
    'gates the local files entry on the session capability (enabled: $enabled, home: $home)',
    async ({ enabled, home }) => {
      provider = {
        ...provider,
        clientFiles: {
          transport: () => ({
            baseUrl: 'http://managed-test/api/agent/web-shell/v1',
            fetch: async () => new Response('{}', { status: 200 }),
          }),
        },
      };
      mocks.client.getSession.mockImplementation(async (id: string) =>
        summary(id, {
          capabilities: {
            canSend: false,
            canCancel: false,
            ...(enabled ? { clientFiles: true } : {}),
          },
        }),
      );
      // The entry is inserted into two different headers (the home
      // ChatContextHeader and the standalone session header); render both so
      // neither insertion is unwitnessed.
      await render('s1', 'en', provider, home ? null : undefined);
      const button = container.querySelector(
        'button[aria-label="Local files"]',
      );
      expect(button !== null).toBe(enabled);
    },
  );

  it.each([
    { title: 's1', named: false },
    { title: 'My task', named: true },
  ])(
    'suppresses the placeholder session title in the local files panel (title: $title)',
    async ({ title, named }) => {
      const previousStatus = localFilesBridge.status;
      localFilesBridge.status = {
        phase: 'connected',
        blocker: null,
        rootName: 'ai_coding',
        toolCount: 4,
      };
      try {
        provider = {
          ...provider,
          clientFiles: {
            transport: () => ({
              baseUrl: 'http://managed-test/api/agent/web-shell/v1',
              fetch: async () => new Response('{}', { status: 200 }),
            }),
          },
        };
        mocks.client.getSession.mockImplementation(async (id: string) =>
          summary(id, {
            title,
            capabilities: {
              canSend: false,
              canCancel: false,
              clientFiles: true,
            },
          }),
        );
        await render('s1');
        const trigger = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Local files"]',
        );
        expect(trigger).not.toBeNull();
        await act(async () => {
          trigger!.click();
          await flush();
        });
        const panel = document.querySelector(
          '[data-web-shell-local-files-panel]',
        );
        expect(panel).not.toBeNull();
        // Positive control: the connected panel really rendered, so the
        // absence below is the suppression, not a missing panel.
        expect(panel!.textContent).toContain('ai_coding');
        expect(panel!.textContent!.includes('Session')).toBe(named);
        if (named) expect(panel!.textContent).toContain('My task');
      } finally {
        localFilesBridge.status = previousStatus;
      }
    },
  );

  it('opens only the host Session without catalog, creation, cancellation or daemon calls', async () => {
    provider = { ...provider, canCancel: false };
    mocks.client.listSessions.mockRejectedValue(new Error('catalog forbidden'));
    mocks.client.createSession.mockRejectedValue(
      new Error('creation forbidden'),
    );
    await render('s1', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    expect(
      container.querySelector('[data-testid="messages"]')?.textContent,
    ).toContain('Persisted answer');
    expect(mocks.client.getSession).toHaveBeenCalledWith(
      's1',
      expect.any(Object),
    );
    expect(mocks.client.getTranscript).toHaveBeenCalledWith(
      's1',
      expect.any(Object),
    );
    expect(mocks.client.subscribeEvents).toHaveBeenCalledWith(
      's1',
      expect.any(Object),
    );
    expect(container.querySelector('nav')).toBeNull();
    expect(container.textContent).not.toContain('New session');
    expect(mocks.editorProps?.disabled).toBe(false);
    await act(async () => {
      mocks.editorProps!.onSubmit(
        'host follow-up',
        undefined,
        undefined,
        () => {},
      );
      await flush();
    });
    expect(mocks.client.submitPrompt).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ text: 'host follow-up' }),
      expect.any(Object),
    );
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
    expect(mocks.client.createSession).not.toHaveBeenCalled();
    expect(mocks.client.cancel).not.toHaveBeenCalled();
    expect(mocks.useWorkspace).not.toHaveBeenCalled();
  });

  it('waits for an explicit host ID and clears the old conversation when it is removed', async () => {
    const host = { hostSessionOnly: true };
    await render(undefined, 'en', provider, undefined, true, host);
    expect(
      container.querySelector('[data-managed-host-waiting]'),
    ).not.toBeNull();
    expect(container.querySelector('form')).toBeNull();
    expect(mocks.client.getSession).not.toHaveBeenCalled();
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
    await render('s1', 'en', provider, undefined, true, host);
    const streamSignal = mocks.client.subscribeEvents.mock.calls[0][1]
      .signal as AbortSignal;
    expect(container.textContent).toContain('Persisted answer');
    await render(undefined, 'en', provider, undefined, true, host);
    expect(streamSignal.aborted).toBe(true);
    expect(container.textContent).not.toContain('Persisted answer');
    expect(container.querySelector('form')).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
    expect(mocks.client.createSession).not.toHaveBeenCalled();
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
  });

  it('measures the pane once the host supplies a session ID', async () => {
    const observed = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class MockResizeObserver {
        observe = observed;
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    );
    try {
      const host = { hostSessionOnly: true };
      await render(undefined, 'en', provider, undefined, true, host);
      expect(
        container.querySelector('[data-managed-host-waiting]'),
      ).not.toBeNull();
      expect(observed).not.toHaveBeenCalled();
      await render('s1', 'en', provider, undefined, true, host);
      expect(observed).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('tears down the old host scope and ignores its late transcript', async () => {
    let resolveOld!: (value: ManagedAgentSessionTranscript) => void;
    mocks.client.getTranscript.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionTranscript>((resolve) => {
          resolveOld = resolve;
        }),
    );
    await render('s1', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    const oldSignal = mocks.client.getSession.mock.calls[0][1]
      .signal as AbortSignal;
    // Only the provider changes: a session switch alone would abort the old
    // signal and filter the late transcript by id, so it could not pin the
    // provider teardown a short-lived token refresh depends on.
    const next = { ...provider, storageKey: 'tenant-b:actor-b' };
    await render('s1', 'en', next, undefined, true, { hostSessionOnly: true });
    expect(oldSignal.aborted).toBe(true);
    await act(async () => {
      resolveOld({ events: [event(1, 'Private old scope')], lastEventId: 1 });
      await flush();
    });
    expect(container.textContent).not.toContain('Private old scope');
    expect(mocks.editorProps?.composerScopeKey).toBe(
      'managed:tenant-b:actor-b:s1',
    );
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
    expect(mocks.client.createSession).not.toHaveBeenCalled();
  });

  it('clears the send latch when a host session switch aborts an in-flight submit', async () => {
    // R7-7: the pending key embeds the session id in host mode, so switching
    // re-runs the restore effect and aborts the controller the in-flight send
    // captured; that send never reaches its own `setBusy(false)`.
    mocks.client.submitPrompt.mockReturnValue(new Promise(() => {}));
    await render('s1', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    await act(async () => {
      mocks.editorProps!.onSubmit('in flight', undefined, undefined, () => {});
      await flush();
    });
    expect(mocks.editorProps?.disabled).toBe(true);

    // A host switch hands the page a new session id (and so a new pending key).
    await render('s2', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    await act(async () => {
      await flush();
    });
    // The aborted send can no longer clear its own latch, so the restore must.
    expect(mocks.editorProps?.disabled).toBe(false);
  });

  it('marks the real page wrapper as the composer keydown focus region', async () => {
    await render('s1');
    // useComposerCore keys "type anywhere" off this attribute plus a
    // non-interactive tabIndex; the dOM tests build their own region, so only a
    // render of the real page pins the pair.
    const region = container.querySelector('[data-web-shell-focus-region]');
    expect(region).not.toBeNull();
    expect(region?.getAttribute('tabindex')).toBe('-1');
  });

  it('measures the host page after waiting for an explicit Session ID', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    const host = { hostSessionOnly: true };
    try {
      await render(undefined, 'en', provider, undefined, true, host);
      expect(
        container.querySelector('[data-managed-host-waiting]'),
      ).not.toBeNull();
      width.mockReturnValue({ width: 1400 } as DOMRect);
      await render('s1', 'en', provider, undefined, true, host);
      // The waiting state renders no page wrapper, so the measurement must run
      // again once the host supplies an ID; otherwise wideTasks stays false and
      // the task panel opens as a blocking dialog on a wide host.
      expect(width).toHaveBeenCalled();
      provider = {
        ...provider,
        tasks: {
          ...provider.tasks!,
          list: vi.fn().mockResolvedValue({ data: [task], hasMore: false }),
        },
      };
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          capabilities: { canSend: true, canCancel: false, tasks: true },
        }),
      );
      await render('s1', 'en', provider, undefined, true, host);
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-environment-toggle]',
          )!
          .click();
        await flush();
      });
      expect(
        container.querySelector('[data-managed-task-panel="side"]'),
      ).not.toBeNull();
      await click('Close tasks');
      expect(document.activeElement).toBe(
        container.querySelector('[data-web-shell-environment-toggle]'),
      );
    } finally {
      width.mockRestore();
    }
  });

  it('uses the host capability to keep a single-turn session read-only', async () => {
    sessionStorage.setItem(
      `qwen-managed-turn-cancel:${JSON.stringify([provider.storageKey, 's1'])}`,
      JSON.stringify({
        sessionId: 's1',
        turnId: 'p1',
        idempotencyKey: 'old-cancel',
      }),
    );
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        agentId: 'qwen-code',
        phase: 'runtime_starting',
        capabilities: { canSend: false, canCancel: true },
        workspace: { workspaceId: 'host-workspace', cwdRelative: '.' },
        runtimeReady: false,
        runtimeState: 'unknown',
      }),
    );
    await render(
      's1',
      'en',
      { ...provider, canCancel: false },
      undefined,
      true,
      { hostSessionOnly: true },
    );
    expect(container.textContent).toContain('Persisted answer');
    expect(mocks.editorProps?.disabled).toBe(true);
    expect(mocks.editorProps?.isRunning).toBe(false);
    expect(mocks.editorProps?.onCancel).toBeUndefined();
    expect(mocks.editorProps?.currentModel).toBe('');
    expect(mocks.editorProps?.visibleToolbarActions).not.toContain('model');
    expect(container.textContent).not.toContain('The model is fixed');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      mocks.editorProps!.onSubmit('blocked', undefined, undefined, () => {});
      await flush();
    });
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(mocks.client.cancel).not.toHaveBeenCalled();
    expect(mocks.client.queryCancelOperation).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'refreshes a preparing empty worktree session until ready (home: %s) and keeps attachments unavailable during preparation',
    async (home) => {
      vi.useFakeTimers();
      const worktree = {
        id: 'worktree-a',
        sessionId: 's1',
        workspaceId: 'ws-a',
        state: 'preparing' as const,
        branch: 'worktree-managed-a',
        baseCommit: 'a'.repeat(40),
        cwdRelative: '.qwen-managed-session-worktrees/a',
        operationId: 'op-a',
        revision: 1,
      };
      let current = summary('s1', {
        phase: 'created',
        activeTurnId: undefined,
        worktree,
        workspace: {
          workspaceId: 'ws-a',
          cwdRelative: worktree.cwdRelative,
          state: 'changing',
        },
        capabilities: {
          canSend: false,
          canCancel: false,
          inputAttachments: true,
          workspaceTurns: true,
        },
      });
      mocks.client.getSession.mockImplementation(async () => current);
      mocks.client.getTranscript.mockResolvedValue({
        events: [],
        lastEventId: 0,
      });
      await render('s1', 'en', provider, home ? null : undefined);
      expect(container.textContent).toContain('Preparing worktree');
      if (home) {
        expect(container.textContent).not.toContain(worktree.branch);
        expect(container.textContent).not.toContain('Base commit');
      }
      expect(mocks.editorProps!.attachmentsEnabled).toBe(false);
      expect(mocks.editorProps!.fileReferenceActions).toBeUndefined();
      current = {
        ...current,
        worktree: { ...worktree, state: 'ready', revision: 2 },
        workspace: { ...current.workspace!, state: 'ready' },
        capabilities: {
          canSend: true,
          canCancel: false,
          inputAttachments: true,
          workspaceTurns: true,
        },
      };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
        await flush();
      });
      if (home) {
        expect(container.querySelector('[data-managed-worktree]')).toBeNull();
        expect(container.textContent).not.toContain(worktree.branch);
      } else {
        expect(container.textContent).toContain('Worktree ready');
        expect(container.textContent).toContain(worktree.branch);
      }
      expect(mocks.editorProps!.attachmentsEnabled).toBe(true);
      expect(mocks.client.getTranscript).toHaveBeenCalledOnce();
    },
  );

  it.each(['blocked', 'failed'] as const)(
    'keeps %s worktree attention visible in Home without branch details',
    async (state) => {
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          capabilities: { canSend: false, canCancel: false },
          worktree: {
            id: 'worktree-a',
            sessionId: 's1',
            workspaceId: 'ws-a',
            state,
            branch: 'worktree-managed-a',
            baseCommit: 'a'.repeat(40),
            cwdRelative: '.qwen-managed-worktrees/a',
            operationId: 'operation-a',
            revision: 1,
            errorCode: 'worktree_identity_conflict',
          },
        }),
      );
      await render('s1', 'en', provider, null);
      const status = container.querySelector(
        `[data-managed-worktree="${state}"]`,
      )!;
      expect(status.textContent).toContain(
        state === 'blocked'
          ? 'Worktree needs attention'
          : 'Worktree preparation failed',
      );
      expect(status.textContent).toContain('worktree_identity_conflict');
      expect(status.textContent).not.toContain('worktree-managed-a');
      expect(status.textContent).not.toContain('Base commit');
      expect(mocks.editorProps!.disabled).toBe(true);
    },
  );

  it('leaves MCP management to Plugins and refreshes the selected composer catalog on return', async () => {
    const query = vi.fn();
    const list = vi.fn(async (id: string) => ({
      object: 'agent.mcp_catalog' as const,
      session_id: id,
      servers: [],
    }));
    provider = {
      ...provider,
      renameSession: vi.fn(),
      mcpManagement: { query, submit: vi.fn(), operation: vi.fn() },
      mcp: { list },
    };
    const current = summary('s1', {
      workspace: { workspaceId: 'project', cwdRelative: '.' },
      capabilities: {
        canSend: true,
        canCancel: false,
        canRename: true,
        workspaceTurns: true,
      },
    });
    mocks.client.getSession.mockResolvedValue(current);
    mocks.client.listSessions.mockResolvedValue({ sessions: [current] });
    mocks.restoreEditorDraft.mockReturnValue('Keep this MCP draft');
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    const hasManageMcp = () =>
      [...document.querySelectorAll('button, [role="menuitem"]')].some(
        (item) => item.textContent === 'Manage MCP',
      );
    try {
      await render('s1', 'en', provider, slot);
      expect(hasManageMcp()).toBe(false);
      await act(async () => {
        slot
          .querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
          .dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
          );
      });
      expect(document.querySelector('[role="menu"]')).not.toBeNull();
      expect(hasManageMcp()).toBe(false);
      expect(
        [...document.querySelectorAll('[role="menuitem"]')].some(
          (item) => item.textContent === 'Rename',
        ),
      ).toBe(true);
      const before = mocks.editorProps!.fileReferenceActions!;
      await before.loadMcpStatus!();
      await render('s1', 'en', provider, slot, false);
      await expect(before.loadMcpStatus!()).rejects.toThrow(
        'MCP Session changed',
      );
      await render('s1', 'en', provider, slot);
      const after = mocks.editorProps!.fileReferenceActions!;
      expect(after.scopeKey).not.toBe(before.scopeKey);
      await after.loadMcpStatus!();
      expect(list.mock.calls.map(([id]) => id)).toEqual(['s1', 's1']);
      expect(container.querySelector('textarea')?.value).toBe(
        'Keep this MCP draft',
      );
      await render('s1');
      expect(hasManageMcp()).toBe(false);
      expect(query).not.toHaveBeenCalled();
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    } finally {
      slot.remove();
    }
  });

  it.each([false, true])(
    'keeps the selected unarchived session out of archived navigation (workspaceBinding=%s)',
    async (withWorkspaceBinding) => {
      const active = summary('s1', {
        lifecycleStatus: 'active',
        title: 'Unarchived selected session',
      });
      const archived = summary('s2', {
        lifecycleStatus: 'archived',
        title: 'Archived session',
      });
      provider = {
        ...provider,
        lifecycle: {
          submit: vi.fn(),
          unarchive: vi.fn(),
          query: vi.fn(),
        },
      };
      mocks.client.getSession.mockResolvedValue(active);
      mocks.client.listSessions.mockImplementation(
        async (options: { archiveState?: string }) => ({
          sessions: options.archiveState === 'archived' ? [archived] : [active],
        }),
      );
      if (withWorkspaceBinding) {
        provider.workspaceBinding = {
          agentId: 'agent',
          list: vi.fn().mockResolvedValue({ data: [], supported: true }),
          get: vi.fn(),
          createEmpty: vi.fn(),
        };
      }
      const slot = document.createElement('aside');
      container.appendChild(slot);
      await render(
        's1',
        'en',
        provider,
        withWorkspaceBinding ? slot : undefined,
      );
      const nav = (withWorkspaceBinding ? slot : container).querySelector(
        'nav[aria-label="Managed sessions"]',
      )!;
      expect(nav.textContent).toContain(active.title);
      expect(nav.textContent).not.toContain(archived.title);
      const archiveSlot = document.createElement('aside');
      container.appendChild(archiveSlot);
      if (withWorkspaceBinding) {
        expect(nav.querySelector('[aria-pressed]')).toBeNull();
        expect(mocks.client.listSessions).toHaveBeenCalledOnce();
        await render('s1', 'en', provider, slot, true, {
          archivedNavigationTarget: archiveSlot,
        });
      } else {
        await act(async () => {
          [...nav.querySelectorAll('button')]
            .find((button) => button.textContent === 'Archived')!
            .click();
          await flush();
        });
      }
      expect(
        mocks.client.listSessions.mock.calls.map(
          ([options]) => options.archiveState,
        ),
      ).toEqual(['unarchived', 'archived']);
      if (withWorkspaceBinding) {
        expect(archiveSlot.textContent).toContain(archived.title);
        expect(archiveSlot.textContent).not.toContain(active.title);
        expect(nav.textContent).toContain(active.title);
        expect(nav.textContent).not.toContain(archived.title);
      } else {
        expect(nav.textContent).toContain(archived.title);
        expect(nav.textContent).not.toContain(active.title);
      }
      expect(onSelect).not.toHaveBeenCalled();
    },
  );

  it('restores the active list when returning home from standalone archived history', async () => {
    provider = {
      ...provider,
      lifecycle: { submit: vi.fn(), unarchive: vi.fn(), query: vi.fn() },
    };
    mocks.client.listSessions.mockImplementation(
      async ({ archiveState }: { archiveState?: string }) => ({
        sessions: [
          summary(archiveState === 'archived' ? 'archived' : 'active', {
            lifecycleStatus:
              archiveState === 'archived' ? 'archived' : 'active',
          }),
        ],
      }),
    );
    await render();
    await click('Archived');
    expect(container.querySelector('nav')?.textContent).toContain(
      'Task archived',
    );
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    try {
      await render(undefined, 'en', provider, slot);
      expect(slot.textContent).toContain('Task active');
      expect(slot.textContent).not.toContain('Task archived');
    } finally {
      slot.remove();
    }
  });

  it.each(['closed', 'archived'])(
    'keeps %s history read only when native recovery is ready',
    async (lifecycleStatus) => {
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          lifecycleStatus,
          capabilities: { canSend: false, canCancel: false },
          recovery: {
            state: 'ready',
            reasonCode: 'native_settled',
            nextTurnAllowed: true,
            actions: {
              recheck: false,
              cancel: false,
              continueInNewSession: false,
            },
          },
        }),
      );

      await render('s1');
      expect(container.textContent).toContain('Persisted answer');
      expect(container.querySelector('textarea')?.disabled).toBe(true);
      await act(async () => {
        await mocks.editorProps!.onSubmit('Another turn');
        await flush();
      });
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      expect(mocks.client.createSession).not.toHaveBeenCalled();
    },
  );

  it('keeps the composer usable while one replica miss is unconfirmed', async () => {
    const ready = {
      state: 'ready' as const,
      reasonCode: 'native_settled',
      turnId: 'p1',
      nextTurnAllowed: true,
      actions: {
        recheck: false,
        cancel: false,
        continueInNewSession: false,
      },
    };
    const miss = {
      state: 'operator_required' as const,
      reasonCode: 'recovery_evidence_unavailable',
      turnId: 'p1',
      nextTurnAllowed: false,
      actions: { recheck: true, cancel: false, continueInNewSession: true },
    };
    let report!: () => void;
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      await new Promise<void>((resolve) => (report = resolve));
      yield { ...event(2, ''), type: 'completed' };
    });
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { recovery: ready }),
    );
    const query = vi.fn().mockResolvedValue({ ...ready });
    provider = {
      ...provider,
      recovery: { query, recheck: vi.fn() },
    };
    await render('s1');
    expect(container.querySelector('textarea')?.disabled).toBe(false);
    const reads = mocks.client.getSession.mock.calls.length;
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false },
        recovery: miss,
      }),
    );
    await act(async () => {
      report();
      await flush();
    });
    await vi.waitFor(() =>
      expect(mocks.client.getSession.mock.calls.length).toBeGreaterThan(reads),
    );
    // The single miss is not confirmed, so the panel stays hidden and the
    // composer follows the held ready verdict instead of the raw summary.
    expect(container.textContent).not.toContain('needs operator attention');
    expect(container.querySelector('textarea')?.disabled).toBe(false);
    expect(container.textContent).not.toContain('Start a new task');
  });

  it('keeps a terminated Session read-only even when queued messages are supported', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false },
        recovery: {
          state: 'operator_required',
          reasonCode: 'session_not_active',
          turnId: 'p1',
          nextTurnAllowed: false,
          actions: {
            recheck: false,
            cancel: false,
            continueInNewSession: true,
          },
        },
      }),
    );
    const command = vi.fn();
    provider = {
      ...provider,
      userMessages: {
        query: vi.fn().mockResolvedValue({ paused: false, messages: [] }),
        command,
      },
    };
    await render('s1');
    expect(messageErrorTexts()).toEqual([
      'The original Session is closed. Review the retained records, or continue in a new Session.',
    ]);
    expect(container.querySelector('textarea')?.disabled).toBe(true);
    await act(async () => {
      await mocks.editorProps!.onSubmit('Another turn');
      await flush();
    });
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  });

  it('explains a first unconfirmed replica miss without opening the composer', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false },
        recovery: {
          state: 'operator_required',
          reasonCode: 'recovery_evidence_unavailable',
          turnId: 'p1',
          nextTurnAllowed: false,
          actions: {
            recheck: true,
            cancel: false,
            continueInNewSession: true,
          },
        },
      }),
    );
    provider = {
      ...provider,
      recovery: {
        query: vi.fn().mockReturnValue(new Promise<never>(() => undefined)),
        recheck: vi.fn(),
      },
    };
    await render('s1');
    expect(container.querySelector('textarea')?.disabled).toBe(true);
    // No verdict was ever published, so the disabled composer would otherwise
    // have nothing on the page explaining it.
    expect(messageErrorTexts()).toContain(
      'The original Turn is being reconciled. New input will be available after its outcome is confirmed.',
    );
    await act(async () => {
      await mocks.editorProps!.onSubmit('Another turn');
      await flush();
    });
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  it('explains a blocked Turn that is still awaiting evidence', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false },
        recovery: {
          state: 'awaiting_evidence',
          reasonCode: 'input_unsettled',
          turnId: 'p1',
          nextTurnAllowed: false,
          actions: {
            recheck: true,
            cancel: false,
            continueInNewSession: true,
          },
        },
      }),
    );
    await render('s1');
    expect(messageErrorTexts()).toEqual([
      'The original command may have run. Checking its outcome will not run it again.',
    ]);
    expect(container.querySelector('textarea')?.disabled).toBe(true);
  });

  it.each([
    ['en', 'model_payment_required', 'HTTP 402', 'billing'],
    ['zh-CN', 'model_payment_required', 'HTTP 402', '余额'],
    ['zh-TW', 'model_payment_required', 'HTTP 402', '餘額'],
    ['ru', 'model_payment_required', 'HTTP 402', 'баланс'],
    ['zh-CN', 'model_authentication_failed', 'HTTP 401', '鉴权'],
    ['zh-TW', 'model_authentication_failed', 'HTTP 401', '鑑權'],
    ['zh-TW', 'model_access_denied', 'HTTP 403', '拒絕訪問'],
    ['zh-TW', 'model_request_timeout', '模型介面', '請求超時'],
    ['zh-TW', 'model_rate_limited', 'HTTP 429', '觸發限流'],
    ['zh-TW', 'model_request_rejected', '模型介面', '拒絕了請求'],
    ['zh-TW', 'model_service_unavailable', '模型介面', '服務暫不可用'],
    ['zh-TW', 'model_request_failed', '模型介面', '檢查服務日誌'],
    ['zh-TW', 'hosted_turn_failed', '本輪執行失敗', '定位具體原因'],
    ['ar', 'model_payment_required', 'HTTP 402', 'رصيد'],
  ] as const)(
    '%s: explains a %s failure without submitting another prompt',
    async (language, code, status, guidance) => {
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          phase: 'failed',
          failure: { code, message: code },
        }),
      );
      await render('s1', language);
      expect(container.textContent).toContain(status);
      expect(container.textContent).toContain(guidance);
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    },
  );

  it('preserves an unknown failure message rather than showing a translation key', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        phase: 'failed',
        failure: {
          code: 'custom_failure',
          message: 'A product-specific failure',
        },
      }),
    );
    await render('s1');
    expect(container.textContent).toContain('A product-specific failure');
    expect(container.textContent).not.toContain(
      'managed.failure.custom_failure',
    );
  });

  it('uses the shared rename dialog and synchronizes the confirmed title without submitting the composer', async () => {
    let resolve!: (value: { displayName: string }) => void;
    const renameSession = vi.fn().mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    provider = { ...provider, renameSession };
    const canRename = (title: string) =>
      summary('s1', {
        title,
        capabilities: { canSend: true, canCancel: false, canRename: true },
      });
    mocks.client.getSession.mockResolvedValue(canRename('Original'));
    let oldList!: (value: { sessions: ManagedAgentSessionSummary[] }) => void;
    mocks.client.listSessions
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            oldList = done;
          }),
      )
      .mockResolvedValue({ sessions: [canRename('Stored name')] });
    await render('s1');
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Rename')!
        .click();
    });
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="Rename"]',
    )!;
    expect(input.value).toBe('Original');
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '  Requested name  ');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await flush();
    });
    expect(renameSession).toHaveBeenCalledWith(
      's1',
      'Requested name',
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(container.textContent).toContain('Original');
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    mocks.client.getSession.mockResolvedValue(canRename('Stored name'));
    await act(async () => {
      resolve({ displayName: 'Stored name' });
      await flush();
    });
    await act(async () => {
      oldList({ sessions: [canRename('Original')] });
      await flush();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('nav')?.textContent).toContain(
      'Stored name',
    );
    expect(container.textContent).not.toContain('Original');
    expect(mocks.client.getTranscript).toHaveBeenCalledOnce();
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  it('renames a background Session from its sidebar menu without selecting it or accepting an old poll', async () => {
    vi.useFakeTimers();
    const selected = summary('s1', {
      capabilities: { canSend: true, canCancel: false, canRename: true },
    });
    const other = summary('s2', {
      title: 'Background session',
      phase: 'agent_running',
      capabilities: { canSend: false, canCancel: true, canRename: true },
    });
    const renamed = { ...other, title: 'Renamed background session' };
    const renameSession = vi
      .fn()
      .mockResolvedValue({ displayName: renamed.title });
    provider = { ...provider, renameSession };
    mocks.restoreEditorDraft.mockReturnValue('Keep this draft');
    mocks.client.listSessions.mockResolvedValue({
      sessions: [selected, other],
    });
    let oldPoll!: (value: ManagedAgentSessionSummary) => void;
    let oldSignal: AbortSignal | undefined;
    mocks.client.getSession.mockImplementation(
      (id: string, options: { signal: AbortSignal }) => {
        if (id === other.sessionId) {
          oldSignal = options.signal;
          return new Promise((resolve) => {
            oldPoll = resolve;
          });
        }
        return Promise.resolve(selected);
      },
    );
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    try {
      await render('s1', 'en', provider, slot);
      expect(
        [...container.querySelectorAll('button')].some(
          (button) => button.textContent === 'Rename',
        ),
      ).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
        await flush();
      });
      expect(oldSignal?.aborted).toBe(false);
      await act(async () => {
        slot
          .querySelector<HTMLButtonElement>(
            '[data-managed-session-id="s2"] button[aria-haspopup="menu"]',
          )!
          .dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
          );
      });
      const rename = [
        ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ].find((item) => item.textContent === 'Rename');
      expect(rename).toBeDefined();
      await act(async () => rename!.click());
      const input = document.querySelector<HTMLInputElement>(
        'input[aria-label="Rename"]',
      )!;
      expect(input.value).toBe(other.title);
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, renamed.title);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      mocks.client.listSessions.mockResolvedValue({
        sessions: [selected, renamed],
      });
      await act(async () => {
        input.form!.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
        await flush();
      });
      expect(renameSession).toHaveBeenCalledWith(
        's2',
        renamed.title,
        expect.anything(),
      );
      expect(oldSignal?.aborted).toBe(true);
      await act(async () => {
        oldPoll({ ...other, updatedAt: 100 });
        await flush();
      });
      expect(
        slot.querySelector('[data-managed-session-id="s2"]')?.textContent,
      ).toContain(renamed.title);
      expect(container.textContent).toContain(selected.title);
      expect(container.textContent).not.toContain(renamed.title);
      expect(container.querySelector('textarea')?.value).toBe(
        'Keep this draft',
      );
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(onSelect).not.toHaveBeenCalled();
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    } finally {
      slot.remove();
    }
  });

  it.each([false, true])(
    'exposes Hooks only when the provider supports the selected row (supported=%s)',
    async (supported) => {
      const selected = summary('s1');
      const other = summary('s2', { title: 'Background session' });
      const list = vi.fn().mockImplementation(() => new Promise(() => {}));
      provider = {
        ...provider,
        ...(supported ? {} : { exportSnapshot: vi.fn() }),
        ...(supported ? { hooks: { list } } : {}),
      };
      mocks.client.listSessions.mockResolvedValue({
        sessions: [selected, other],
      });
      mocks.client.getSession.mockResolvedValue(selected);
      const slot = document.createElement('aside');
      document.body.appendChild(slot);
      try {
        await render('s1', 'en', provider, slot);
        await act(async () => {
          slot
            .querySelector<HTMLButtonElement>(
              '[data-managed-session-id="s2"] button[aria-haspopup="menu"]',
            )!
            .dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
            );
        });
        const item = [
          ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ].find((entry) => entry.textContent === 'Hooks');
        expect(Boolean(item)).toBe(supported);
        expect(list).not.toHaveBeenCalled();
        if (item) {
          await act(async () => item.click());
          expect(list).toHaveBeenCalledWith(
            's2',
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
          );
          expect(
            document.querySelector('[role="dialog"]')?.textContent,
          ).toContain('Hooks · Background session');
          expect(onSelect).not.toHaveBeenCalled();
          const signal = list.mock.calls[0]![1].signal as AbortSignal;
          expect(signal.aborted).toBe(false);
          await render('s2', 'en', provider, slot);
          expect(signal.aborted).toBe(true);
          expect(document.querySelector('[role="dialog"]')).toBeNull();
        }
      } finally {
        slot.remove();
      }
    },
  );

  it.each(['permission', 'provider', 'interactivity'] as const)(
    'gates sidebar Rename by %s',
    async (missing) => {
      const session = summary('s1', {
        capabilities: {
          canSend: true,
          canCancel: false,
          canRename: missing !== 'permission',
        },
      });
      provider = {
        ...provider,
        ...(missing === 'provider' ? {} : { renameSession: vi.fn() }),
        exportSnapshot: vi.fn(),
      };
      mocks.client.getSession.mockResolvedValue(session);
      mocks.client.listSessions.mockResolvedValue({ sessions: [session] });
      const slot = document.createElement('aside');
      document.body.appendChild(slot);
      try {
        await render('s1', 'en', provider, slot, missing !== 'interactivity');
        const trigger = slot.querySelector<HTMLButtonElement>(
          'button[aria-haspopup="menu"]',
        );
        expect(trigger).not.toBeNull();
        await act(async () => {
          trigger!.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
          );
        });
        expect(document.querySelector('[role="menu"]')).not.toBeNull();
        expect(
          [...document.querySelectorAll('[role="menuitem"]')].some(
            (item) => item.textContent === 'Rename',
          ),
        ).toBe(missing === 'interactivity');
      } finally {
        slot.remove();
      }
    },
  );

  it('searches the confirmed session title while the catalog still has its previous title', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { title: 'Confirmed name' }),
    );
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1', { title: 'Previous name' })],
    });
    await render('s1', 'en', provider, undefined, true, {
      navigationSearch: 'Confirmed name',
    });
    expect(container.querySelector('nav')?.textContent).toContain(
      'Confirmed name',
    );
  });

  it('queries complete history from the shared sidebar search without duplicate controls', async () => {
    provider = { ...provider, titleSearch: true };
    mocks.client.listSessions.mockImplementation(
      async ({ titleQuery }: { titleQuery?: string }) => ({
        sessions: [
          titleQuery
            ? summary('remote', { title: 'Remote history' })
            : summary('recent', { title: 'Recent task' }),
        ],
      }),
    );
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    try {
      await render(undefined, 'en', provider, slot, true, {
        navigationSearch: 'Remote history',
      });
      expect(mocks.client.listSessions).toHaveBeenLastCalledWith(
        expect.objectContaining({ titleQuery: 'Remote history' }),
      );
      expect(slot.querySelector('nav')).not.toBeNull();
      expect(slot.textContent).toContain('Remote history');
      expect(slot.textContent).not.toContain('Recent task');
      expect(slot.querySelector('input')).toBeNull();
      expect(slot.textContent).not.toContain('Managed sessions');
      expect(slot.textContent).not.toContain('Refresh');

      await render(undefined, 'en', provider, slot, true, {
        navigationSearch: '',
      });
      expect(
        mocks.client.listSessions.mock.calls.at(-1)?.[0],
      ).not.toHaveProperty('titleQuery');
      expect(slot.textContent).toContain('Recent task');
    } finally {
      slot.remove();
    }
  });

  it('does not expose rename when permission or interactivity is missing', async () => {
    provider = { ...provider, renameSession: vi.fn() };
    await render('s1');
    expect(
      [...container.querySelectorAll('button')].some(
        (button) => button.textContent === 'Rename',
      ),
    ).toBe(false);
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: true, canCancel: false, canRename: true },
      }),
    );
    await render('s1', 'en', provider, null, false);
    expect(
      [...container.querySelectorAll('button')].some(
        (button) => button.textContent === 'Rename',
      ),
    ).toBe(false);
  });

  it('opens shared workspace creation above an existing conversation and keeps its session when canceled', async () => {
    provider.workspaceBinding = {
      agentId: 'agent-a',
      list: vi.fn().mockResolvedValue({
        data: [],
        supported: true,
        canCreateWorkspace: true,
      }),
      get: vi.fn(),
      createEmpty: vi.fn(),
      createWorkspace: vi.fn(),
    };
    const onWorkspaceCreationOpenChange = vi.fn();
    const extra = {
      workspaceCreationOpen: true,
      onWorkspaceCreationOpenChange,
      onOpenLocalWorkspace: vi.fn(),
    };
    await render('s1', 'en', provider, undefined, false, extra);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(container.textContent).toContain('Persisted answer');
    const close = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((item) => item.textContent === 'Close');
    expect(close).toBeDefined();
    await act(async () => close!.click());
    expect(onWorkspaceCreationOpenChange).toHaveBeenCalledWith(false);
    await render('s1', 'en', provider, undefined, false, {
      ...extra,
      workspaceCreationOpen: false,
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toContain('Persisted answer');
    expect(onSelect).not.toHaveBeenCalled();
    expect(provider.workspaceBinding.createWorkspace).not.toHaveBeenCalled();
  });

  it('reports a resolved legacy session as unbound without clearing a workspace draft', async () => {
    const reportWorkspace = vi.fn();
    await render(undefined, 'en', provider, undefined, true, {
      onSessionWorkspaceChange: reportWorkspace,
      workspaceId: 'draft-workspace',
    });
    expect(reportWorkspace).not.toHaveBeenCalled();
    await render('legacy', 'en', provider, undefined, true, {
      onSessionWorkspaceChange: reportWorkspace,
    });
    expect(reportWorkspace).toHaveBeenLastCalledWith(null);
    reportWorkspace.mockClear();
    mocks.client.getSession.mockRejectedValue(new Error('unavailable'));
    await render('different', 'en', provider, undefined, true, {
      onSessionWorkspaceChange: reportWorkspace,
    });
    expect(reportWorkspace).not.toHaveBeenCalled();
  });

  it('binds tool detail reads to the selected Session and distinguishes recorded empty output from missing output', async () => {
    const get = vi.fn().mockResolvedValue({
      input: { command: 'true' },
      output: '',
      truncated: false,
    });
    provider = { ...provider, toolDetails: { get } };
    await render('s1');
    expect(get).not.toHaveBeenCalled();
    const first = mocks.loadToolDetails;
    expect(first).toBeDefined();
    const abort = new AbortController();
    expect(await first!('p1:item-1', abort.signal)).toEqual({
      args: { command: 'true' },
      rawOutput: '',
      notes: [],
    });
    expect(get).toHaveBeenLastCalledWith('s1', 'item-1', {
      clientId: getManagedClientId(provider.storageKey),
      signal: abort.signal,
    });
    get.mockResolvedValue({ input: null, output: null, truncated: false });
    await render('s2');
    const second = mocks.loadToolDetails;
    expect(second).not.toBe(first);
    expect(await second!('p2:item-2', abort.signal)).toEqual({
      args: undefined,
      rawOutput: undefined,
      notes: [],
    });
    expect(get).toHaveBeenLastCalledWith('s2', 'item-2', {
      clientId: getManagedClientId(provider.storageKey),
      signal: abort.signal,
    });
  });

  it('passes saved structured Shell results to the shared daemon renderer', async () => {
    const shellResult = {
      type: 'shell_result',
      version: 1,
      text: 'saved display text',
      output: 'saved stdout',
      directory: '/workspace/project',
      exitCode: 7,
      signal: null,
      pid: 123,
      error: 'saved failure',
      outcome: 'failed',
      notices: ['saved notice'],
      truncated: true,
      outputFiles: ['/tmp/saved.log'],
    };
    const get = vi.fn().mockResolvedValue({
      input: { command: 'exit 7' },
      output: 'legacy text',
      truncated: true,
      shellResult,
    });
    provider = { ...provider, toolDetails: { get } };
    await render('s1');
    expect(get).not.toHaveBeenCalled();
    const detail = await mocks.loadToolDetails!(
      'p1:item-1',
      new AbortController().signal,
    );
    expect(detail.args).toEqual({ command: 'exit 7' });
    expect(detail.rawOutput).toBe(shellResult);
    expect(isShellResultDisplay(detail.rawOutput)).toBe(true);
  });

  it('connects the Session Skill catalog to the composer without enabling other Workspace features', async () => {
    const skills = [{ name: 'review', description: 'Pinned review.' }];
    const list = vi.fn().mockResolvedValue({ skills });
    provider = { ...provider, skills: { list } };
    await render('s1');
    expect(mocks.editorProps?.visibleToolbarActions).toContain('addMenu');
    expect(mocks.editorProps?.workspaceFeaturesEnabled).toBe(false);
    expect(list).not.toHaveBeenCalled();
    await act(async () => mocks.editorProps?.onSkillsOpenChange?.(true));
    expect(list).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ clientId: expect.any(String) }),
    );
    expect(mocks.editorProps?.skills).toEqual(skills);
    expect(mocks.editorProps?.skillsLoaded).toBe(true);
    const completion = getSlashCommandCompletionResult(
      '/rev',
      4,
      mocks.editorProps?.commands ?? [],
    );
    expect(completion?.items).toMatchObject([
      { label: '/review', apply: '/review ' },
    ]);
    expect(completion?.items[0]?.autoSubmit).not.toBe(true);
  });

  it('connects MCP independently of file attachments without enabling daemon features', async () => {
    const list = vi.fn().mockResolvedValue({
      object: 'agent.mcp_catalog',
      session_id: 's1',
      servers: [],
    });
    provider = { ...provider, mcp: { list } };
    await render('s1');
    expect(mocks.editorProps?.visibleToolbarActions).toContain('addMenu');
    expect(mocks.editorProps?.workspaceFeaturesEnabled).toBe(false);
    expect(list).not.toHaveBeenCalled();
    await expect(
      mocks.editorProps!.fileReferenceActions!.loadMcpStatus!(),
    ).resolves.toEqual({ servers: [] });
    expect(list).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ clientId: expect.any(String) }),
    );
  });

  it('invalidates the composer MCP cache scope when the selected Session changes without file actions', async () => {
    const list = vi.fn(async (sessionId: string) => ({
      object: 'agent.mcp_catalog' as const,
      session_id: sessionId,
      servers: [],
    }));
    provider = { ...provider, mcp: { list } };
    await render('s1');
    const first = mocks.editorProps!.fileReferenceActions!;
    expect(first.scopeKey).toBeTruthy();
    await first.loadMcpStatus!();

    await render('s1');
    expect(mocks.editorProps!.fileReferenceActions!.scopeKey).toBe(
      first.scopeKey,
    );

    await render('s2');
    const second = mocks.editorProps!.fileReferenceActions!;
    expect(second.scopeKey).not.toBe(first.scopeKey);
    await second.loadMcpStatus!();
    expect(list.mock.calls.map(([sessionId]) => sessionId)).toEqual([
      's1',
      's2',
    ]);
  });

  it('keeps Workspace file references available alongside MCP and the pinned Skill catalog', async () => {
    const skills = [{ name: 'review', description: 'Pinned review.' }];
    const list = vi.fn().mockResolvedValue({ skills });
    const query = vi.fn().mockResolvedValue({
      scopeRevision: 'registered',
      directory: '.',
      entries: [],
      truncated: false,
    });
    provider = {
      ...provider,
      skills: { list },
      mcp: {
        list: vi.fn().mockResolvedValue({ session_id: 's1', servers: [] }),
      },
      workspaceFiles: { query, read: vi.fn() },
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: {
          canSend: true,
          canCancel: false,
          inputAttachments: true,
          workspaceTurns: true,
        },
        workspace: { workspaceId: 'ws', cwdRelative: '.' },
      }),
    );
    await render('s1');
    expect(mocks.editorProps?.fileReferenceActions).toBeDefined();
    expect(
      mocks.editorProps?.fileReferenceActions?.loadMcpStatus,
    ).toBeDefined();
    expect(mocks.editorProps?.persistFileReferences).toBe(true);
    expect(mocks.editorProps?.workspaceFeaturesEnabled).toBe(false);
    expect(mocks.editorProps?.visibleToolbarActions).toContain('addMenu');
    await act(async () => mocks.editorProps?.onSkillsOpenChange?.(true));
    expect(mocks.editorProps?.skills).toEqual(skills);
    expect(mocks.editorProps?.fileReferenceActions).toBeDefined();
    expect(query).toHaveBeenCalledWith(
      { sessionId: 's1', directory: '.', query: '' },
      expect.objectContaining({ clientId: expect.any(String) }),
    );
  });

  it('keeps prepared upload path context in the durable Turn input without a text attachment', async () => {
    provider = {
      ...provider,
      workspaceFiles: {
        query: vi.fn(async () => ({
          scopeRevision: 'registered',
          directory: '.',
          entries: [],
          truncated: false,
          maxUploadBytes: 8 * 1024 * 1024,
        })),
        read: vi.fn(),
        upload: vi.fn(async (request, data) => ({
          scopeRevision: 'registered',
          uploadId: request.uploadId,
          path: request.path,
          sizeBytes: data.size,
          sha256: 'a'.repeat(64),
        })),
      },
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: {
          canSend: true,
          canCancel: false,
          inputAttachments: true,
          workspaceTurns: true,
        },
        workspace: { workspaceId: 'ws', cwdRelative: '.' },
      }),
    );
    await render('s1');
    const target = mocks.editorProps!.fileUploadTarget!;
    const result = await target.client!.uploadWorkspaceFile({
      path: '报告.bin',
      data: new Blob(['binary']),
    });
    const tag = target.createReference(result.path);
    const text = tag.serialized!;
    await act(async () => {
      mocks.editorProps!.onSubmit(text, undefined, undefined, vi.fn(), {
        inputAnnotations: createInputAnnotationsFromComposerTags(text, [tag]),
      });
      await flush();
    });
    expect(mocks.client.submitPrompt).toHaveBeenCalledOnce();
    expect(mocks.client.submitPrompt.mock.calls[0][1]).toMatchObject({
      text,
      input: [
        {
          type: 'input_text',
          text: expect.stringContaining(
            'Uploaded Workspace files (paths relative to the working directory):',
          ),
        },
      ],
    });
    expect(provider.workspaceFiles!.read).not.toHaveBeenCalled();
  });

  it('enables inline attachments on an unbound Session without Workspace upload', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: {
          canSend: true,
          canCancel: false,
          inputAttachments: true,
          workspaceTurns: false,
        },
      }),
    );
    await render('s1');
    expect(mocks.editorProps?.attachmentsEnabled).toBe(true);
    expect(mocks.editorProps?.visibleToolbarActions).toContain('addMenu');
    expect(mocks.editorProps?.fileUploadTarget).toBeUndefined();
  });

  it.each(['default', 'auto-edit', 'yolo'] as const)(
    'shows persisted policy as fixed even on an unbound Session (%s)',
    async (approvalMode) => {
      mocks.client.getSession.mockResolvedValue(
        summary('s1', { approvalMode }),
      );
      await render('s1');
      expect(mocks.editorProps?.currentMode).toBe(approvalMode);
      expect(mocks.editorProps?.availableModes).toEqual([approvalMode]);
      expect(mocks.editorProps?.modeControlsDisabled).toBe(true);
      expect(mocks.editorProps?.onSelectMode).toBeUndefined();
      expect(mocks.editorProps?.visibleToolbarActions).toEqual([
        'approvalMode',
        'contextUsage',
      ]);
      expect(container.textContent).toContain(
        'This session does not support changing its approval policy',
      );
      await render('s1', 'en', provider, undefined, false);
      expect(mocks.editorProps?.visibleToolbarActions).toEqual([]);
    },
  );

  it('does not claim an approval policy when older Session metadata omits it', async () => {
    await render('s1');
    expect(mocks.editorProps?.currentMode).toBe('');
    expect(mocks.editorProps?.availableModes).toEqual([]);
    expect(mocks.editorProps?.visibleToolbarActions).toEqual(['contextUsage']);
    expect(container.textContent).not.toContain(
      'This session does not support changing its approval policy',
    );
  });

  it('retains attachment support while refreshing and applies an explicit revocation', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: {
          canSend: true,
          canCancel: false,
          inputAttachments: true,
        },
      }),
    );
    await render('s1');
    const composer = container.querySelector('form');
    expect(mocks.editorProps?.attachmentsEnabled).toBe(true);
    let resolveSummary!: (value: ManagedAgentSessionSummary) => void;
    mocks.client.getSession.mockImplementation(
      () => new Promise((resolve) => (resolveSummary = resolve)),
    );
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Refresh')!
        .click();
      await flush();
    });
    expect(container.querySelector('form')).toBe(composer);
    expect(mocks.editorProps?.attachmentsEnabled).toBe(true);
    await act(async () => {
      resolveSummary(summary('s1'));
      await flush();
    });
    expect(mocks.editorProps?.attachmentsEnabled).toBe(false);
  });

  it.each(['session', 'provider'] as const)(
    'does not carry attachment support into a different %s while loading',
    async (change) => {
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          capabilities: {
            canSend: true,
            canCancel: false,
            inputAttachments: true,
          },
        }),
      );
      await render('s1');
      expect(mocks.editorProps?.attachmentsEnabled).toBe(true);
      mocks.client.getSession.mockImplementation(() => new Promise(() => {}));
      await render(
        change === 'session' ? 's2' : 's1',
        'en',
        change === 'provider'
          ? { ...provider, storageKey: 'other-provider' }
          : provider,
      );
      expect(mocks.editorProps?.attachmentsEnabled).toBe(false);
    },
  );

  it('shows the actual model and context in the fixed composer and retains them after refresh', async () => {
    const observation = {
      modelId: 'actual-old-revision',
      inputTokens: 250,
      contextWindowSize: 1000,
      observedAt: 12,
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { agentId: 'agent-a', modelContext: observation }),
    );
    await render('s1');
    expect(mocks.editorProps?.currentModel).toBe('actual-old-revision');
    expect(mocks.editorProps?.availableModels).toEqual([
      { id: 'actual-old-revision', label: 'actual-old-revision' },
    ]);
    expect(mocks.editorProps?.modelControlsDisabled).toBe(true);
    expect(mocks.editorProps?.onSelectModel).toBeUndefined();
    expect(mocks.editorProps?.tokenCount).toBe(250);
    expect(mocks.editorProps?.contextWindow).toBe(1000);
    expect(mocks.editorProps?.contextUsageKnown).toBe(true);
    expect(mocks.editorProps?.contextUsageAlwaysVisible).toBe(true);
    expect(mocks.editorProps?.onOpenContextUsage).toBeUndefined();
    expect(mocks.editorProps?.contextUsageControls).toBeUndefined();
    expect(container.textContent).toContain('The model is fixed for this task');
    await act(async () => root.unmount());
    root = createRoot(container);
    await render('s1');
    expect(mocks.editorProps?.currentModel).toBe('actual-old-revision');
    expect(mocks.editorProps?.tokenCount).toBe(250);
  });

  it('uses Agent identity without claiming the current preset label is an older Session model', async () => {
    provider.workspaceBinding = {
      agentId: 'agent-a',
      modelPresets: [{ agentId: 'agent-a', label: 'today-new-model' }],
      list: vi.fn(),
      get: vi.fn(),
      createEmpty: vi.fn(),
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { agentId: 'agent-a' }),
    );
    await render('s1');
    expect(mocks.editorProps?.currentModel).toBe('agent-a');
    expect(mocks.editorProps?.contextUsageKnown).toBe(false);
    expect(mocks.editorProps?.tokenCount).toBe(0);
    expect(container.textContent).not.toContain('today-new-model');
  });

  function switchableSession(extra: Partial<ManagedAgentSessionSummary> = {}) {
    return summary('s1', {
      agentId: 'agent-a',
      workspace: {
        workspaceId: 'ws',
        cwdRelative: '.',
        contextRevision: 1,
        state: 'ready',
      },
      capabilities: {
        canSend: true,
        canCancel: false,
        workspaceTurns: true,
        modelChange: true,
      },
      modelContext: {
        modelId: 'A',
        inputTokens: 250,
        contextWindowSize: 1000,
        observedAt: 12,
      },
      ...extra,
    });
  }
  function modelApi(current: () => ManagedAgentSessionSummary) {
    provider.modelChange = {
      queryOptions: vi.fn(async () => ({
        supported: true,
        modelSelection: current().modelSelection ?? { revision: 0 },
        models: [
          { modelId: 'A', label: 'Published A' },
          { modelId: 'B', label: 'Published B' },
        ],
      })),
      submit: vi.fn(
        async (
          sessionId: string,
          request: { modelId: string; expectedRevision: number },
        ) => ({
          sessionId,
          modelSelection: {
            modelId: request.modelId,
            revision: request.expectedRevision + 1,
          },
          replayed: false,
        }),
      ),
    };
    mocks.client.getSession.mockImplementation(async () => current());
  }

  it('compresses without a Turn, preserves the draft, and excludes same-frame composer and settings changes', async () => {
    let session = switchableSession({
      compactionRevision: 0,
      approvalMode: 'default',
      approvalRevision: 0,
      planModeSupported: true,
      capabilities: {
        canSend: true,
        canCancel: false,
        workspaceTurns: true,
        modelChange: true,
        approvalModeChange: true,
        contextCompression: true,
      },
    });
    modelApi(() => session);
    provider.approvalChange = {
      queryOptions: vi.fn(async () => ({
        supported: true,
        approvalMode: 'default',
        approvalRevision: 0,
        availableApprovalModes: ['default', 'yolo'],
        planModeSupported: true,
      })),
      submit: vi.fn(),
    };
    let finish!: (value: ManagedContextCompressionOperation) => void;
    provider.contextCompression = {
      submit: vi.fn(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      ),
      query: vi.fn(),
    };
    await render('s1');
    await input('Keep my draft');
    const before = mocks.editorProps!;
    expect(before.contextUsageControls?.canCompress).toBe(true);
    await act(async () => {
      void before.contextUsageControls!.compress();
      before.onSubmit('Keep my draft', undefined, undefined, vi.fn());
      before.onSelectModel!('B');
      before.onSelectMode!('yolo');
      before.onTogglePlan!();
      await flush();
    });
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(provider.modelChange!.submit).not.toHaveBeenCalled();
    expect(provider.approvalChange.submit).not.toHaveBeenCalled();
    expect(mocks.editorProps?.disabled).toBe(true);
    expect(mocks.editorProps?.modelControlsDisabled).toBe(true);
    expect(mocks.editorProps?.modeControlsDisabled).toBe(true);
    expect(mocks.editorProps?.planControlsDisabled).toBe(true);
    expect(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Change directory',
      ),
    ).toBeUndefined();
    session = { ...session, compactionRevision: 9, modelContext: undefined };
    await act(async () => {
      finish({
        sessionId: 's1',
        operationId: 'op',
        type: 'context_compression',
        status: 'completed',
        expectedCompactionRevision: 0,
        compactionRevision: 9,
        outcome: 'compressed',
        replayed: false,
      });
      await flush();
    });
    expect(mocks.editorProps?.contextUsageControls?.result).toEqual({
      kind: 'compressed',
    });
    expect(mocks.editorProps?.contextUsageKnown).toBe(false);
    expect(mocks.editorProps?.tokenCount).toBe(0);
    expect(container.querySelector('textarea')?.value).toBe('Keep my draft');
    expect(mocks.commitAccepted).not.toHaveBeenCalled();
    expect(mocks.editorProps?.disabled).toBe(false);
  });

  it('does not race a model change that began in the same render frame', async () => {
    const session = switchableSession({
      capabilities: {
        canSend: true,
        canCancel: false,
        workspaceTurns: true,
        modelChange: true,
        contextCompression: true,
      },
    });
    modelApi(() => session);
    vi.mocked(provider.modelChange!.submit).mockImplementation(
      () => new Promise(() => {}),
    );
    provider.contextCompression = { submit: vi.fn(), query: vi.fn() };
    await render('s1');
    const before = mocks.editorProps!;
    await act(async () => {
      before.onSelectModel!('B');
      await before.contextUsageControls!.compress();
    });
    expect(provider.modelChange!.submit).toHaveBeenCalledOnce();
    expect(provider.contextCompression.submit).not.toHaveBeenCalled();
  });

  it('observes another tab compression and blocks sends before the first operation query returns', async () => {
    const session = switchableSession({
      compactionRevision: 0,
      contextCompressionOperationId: 'other-tab-op',
      capabilities: {
        canSend: true,
        canCancel: false,
        workspaceTurns: true,
        contextCompression: true,
      },
    });
    mocks.client.getSession.mockResolvedValue(session);
    provider.contextCompression = {
      submit: vi.fn(),
      query: vi.fn(() => new Promise(() => {})),
    };
    await render('s1');
    expect(provider.contextCompression.query).toHaveBeenCalledWith(
      's1',
      'other-tab-op',
      expect.anything(),
    );
    expect(mocks.editorProps?.disabled).toBe(true);
    await act(async () => {
      mocks.editorProps!.onSubmit('A prompt', undefined, undefined, vi.fn());
    });
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(provider.contextCompression.submit).not.toHaveBeenCalled();
  });

  it('keeps one composer and its draft when permission rules rerender', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        approvalMode: 'default',
        approvalRevision: 0,
        capabilities: {
          canSend: true,
          canCancel: false,
          approvalModeChange: true,
        },
      }),
    );
    provider.approvalChange = {
      queryOptions: vi.fn(async () => ({
        supported: true,
        approvalMode: 'default',
        approvalRevision: 0,
        availableApprovalModes: ['default'],
        permissionRulesSupported: true,
        permissionRules: { allow: ['Read'], ask: [], deny: [] },
      })),
      submit: vi.fn(),
    };

    await render('s1');
    const composer = container.querySelector('textarea');
    await input('Keep the permission draft');
    for (let i = 0; i < 3; i++) await render('s1');

    expect(
      container.querySelectorAll('[data-managed-composer-scope]'),
    ).toHaveLength(1);
    expect(container.querySelector('textarea')).toBe(composer);
    expect(composer?.value).toBe('Keep the permission draft');

    await render('s2');
    expect(
      container.querySelectorAll('[data-managed-composer-scope]'),
    ).toHaveLength(1);
    expect(container.querySelector('textarea')).not.toBe(composer);
  });

  it.each(['qwen-code', `agent_${'a'.repeat(32)}`])(
    'switches approval for %s after readback while preserving the draft and excluding same-frame send and model changes',
    async (agentId) => {
      let session = switchableSession({
        agentId,
        approvalMode: 'default',
        initialApprovalMode: 'default',
        approvalRevision: 0,
        capabilities: {
          canSend: true,
          canCancel: false,
          workspaceTurns: true,
          modelChange: true,
          approvalModeChange: true,
        },
      });
      modelApi(() => session);
      let acknowledge!: (value: {
        sessionId: string;
        approvalMode: 'yolo';
        approvalRevision: number;
        replayed: boolean;
      }) => void;
      provider.approvalChange = {
        queryOptions: vi.fn(async () => ({
          supported: true,
          approvalMode: session.approvalMode!,
          approvalRevision: session.approvalRevision!,
          availableApprovalModes: ['default', 'auto-edit', 'yolo'],
        })),
        submit: vi.fn(
          () =>
            new Promise((resolve) => {
              acknowledge = resolve;
            }),
        ),
      };
      await render('s1');
      await input('Keep the approval draft');
      expect(mocks.editorProps?.modeControlsDisabled).toBe(false);
      expect(mocks.editorProps?.availableModes).toEqual([
        'default',
        'auto-edit',
        'yolo',
      ]);
      const send = mocks.editorProps!.onSubmit;
      const model = mocks.editorProps!.onSelectModel!;
      await act(async () => {
        mocks.editorProps!.onSelectMode!('yolo');
        send('Keep the approval draft', undefined, undefined, vi.fn());
        model('B');
        await flush();
      });
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      expect(provider.modelChange!.submit).not.toHaveBeenCalled();
      expect(mocks.editorProps?.currentMode).toBe('default');
      expect(mocks.editorProps?.modeControlsDisabled).toBe(true);
      expect(mocks.editorProps?.modelControlsDisabled).toBe(true);
      session = { ...session, approvalMode: 'yolo', approvalRevision: 1 };
      await act(async () => {
        acknowledge({
          sessionId: 's1',
          approvalMode: 'yolo',
          approvalRevision: 1,
          replayed: false,
        });
        await flush();
      });
      expect(mocks.editorProps?.currentMode).toBe('yolo');
      expect(mocks.editorProps?.modeControlsDisabled).toBe(false);
      expect(container.querySelector('textarea')?.value).toBe(
        'Keep the approval draft',
      );
      expect(mocks.commitAccepted).not.toHaveBeenCalled();
    },
  );

  it('changes approval during a live Turn without enabling Plan or changing the draft', async () => {
    let session = switchableSession({
      approvalMode: 'default',
      approvalRevision: 0,
      phase: 'agent_running',
      planModeSupported: true,
      capabilities: {
        canSend: true,
        canCancel: true,
        workspaceTurns: true,
        approvalModeChange: true,
      },
    });
    mocks.client.getSession.mockImplementation(async () => session);
    provider.approvalChange = {
      queryOptions: vi.fn(async () => ({
        supported: true,
        liveSupported: true,
        approvalMode: session.approvalMode!,
        approvalRevision: session.approvalRevision!,
        availableApprovalModes: ['default', 'auto-edit', 'yolo'],
        planModeSupported: true,
      })),
      submit: vi.fn(async () => {
        session = { ...session, approvalMode: 'yolo', approvalRevision: 1 };
        return {
          sessionId: 's1',
          approvalMode: 'yolo',
          approvalRevision: 1,
          replayed: false,
        };
      }),
    };
    await render('s1');
    await input('Keep my next message');
    expect(mocks.editorProps?.modeControlsDisabled).toBe(false);
    expect(mocks.editorProps?.planControlsDisabled).toBe(true);
    await act(async () => {
      mocks.editorProps!.onTogglePlan!();
    });
    expect(provider.approvalChange.submit).not.toHaveBeenCalled();
    await act(async () => {
      mocks.editorProps!.onSelectMode!('yolo');
      await flush();
    });
    expect(provider.approvalChange.submit).toHaveBeenCalledOnce();
    expect(mocks.editorProps?.currentMode).toBe('yolo');
    expect(container.querySelector('textarea')?.value).toBe(
      'Keep my next message',
    );
    expect(container.textContent).not.toContain(
      'subsequent tool calls in this turn',
    );
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  it.each(['agent_running', 'cancelling'] as const)(
    'refuses approval callbacks during a %s Turn',
    async (phase) => {
      const session = switchableSession({
        approvalMode: 'default',
        approvalRevision: 0,
        phase,
        capabilities: {
          canSend: true,
          canCancel: true,
          workspaceTurns: true,
          approvalModeChange: true,
        },
      });
      mocks.client.getSession.mockResolvedValue(session);
      provider.approvalChange = {
        queryOptions: vi.fn().mockResolvedValue({
          supported: true,
          approvalMode: 'default',
          approvalRevision: 0,
          availableApprovalModes: ['default', 'auto-edit', 'yolo'],
        }),
        submit: vi.fn(),
      };
      await render('s1');
      expect(mocks.editorProps?.modeControlsDisabled).toBe(true);
      await act(async () => {
        mocks.editorProps!.onSelectMode!('yolo');
      });
      expect(provider.approvalChange.submit).not.toHaveBeenCalled();
    },
  );

  it('keeps one host session pending request out of another session', async () => {
    const host = { hostSessionOnly: true };
    const clientId = getManagedClientId(provider.storageKey);
    const key = `qwen-managed-pending:${provider.storageKey}:${clientId}:host:s1`;
    sessionStorage.setItem(
      key,
      JSON.stringify({
        idempotencyKey: 'host-pending',
        text: 'queued in s1',
        sessionId: 's1',
      }),
    );
    await render('s2', 'en', provider, undefined, true, host);
    // s2 must not adopt s1's unconfirmed request: without the `:host:<id>`
    // key suffix it would surface here as a foreign pending banner.
    expect(container.textContent).not.toContain(
      'Another conversation has an unconfirmed request',
    );
    expect(container.textContent).not.toContain(
      'was not confirmed as submitted',
    );
    await render('s1', 'en', provider, undefined, true, host);
    expect(container.textContent).toContain('was not confirmed as submitted');
  });

  it.each([undefined, 'ws-2'])(
    'opens the pending owner using its recorded workspace (%s) before the listed workspace',
    async (workspaceId) => {
      const owner = summary('s2', {
        workspace: { workspaceId: 'ws-3', cwdRelative: '.' },
      });
      mocks.client.listSessions.mockResolvedValue({
        sessions: [summary(), owner],
      });
      const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
      sessionStorage.setItem(
        key,
        JSON.stringify({
          idempotencyKey: 'pending-owner',
          text: 'queued elsewhere',
          sessionId: 's2',
          workspaceId,
        }),
      );
      await render('s1');
      const open = [...container.querySelectorAll('button')].find(
        (item) => item.textContent === 'Open the original conversation',
      );
      expect(open).toBeTruthy();
      await act(async () => {
        open!.click();
        await flush();
      });
      // Without the workspace id the host-side handler clears the managed
      // workspace selection the owner session belongs to.
      expect(onSelect).toHaveBeenCalledWith('s2', workspaceId ?? 'ws-3');
    },
  );

  it('opens a pending owner that the served session page does not contain', async () => {
    // Filtered, paginated and host-only pages can all omit the owner, so the
    // workspace has to come from the request captured at submit time.
    mocks.client.listSessions.mockResolvedValue({ sessions: [summary()] });
    const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    sessionStorage.setItem(
      key,
      JSON.stringify({
        idempotencyKey: 'pending-owner-absent',
        text: 'queued elsewhere',
        sessionId: 's2',
        workspaceId: 'ws-2',
      }),
    );
    await render('s1');
    const open = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === 'Open the original conversation',
    );
    expect(open).toBeTruthy();
    await act(async () => {
      open!.click();
      await flush();
    });
    expect(onSelect).toHaveBeenCalledWith('s2', 'ws-2');
  });

  it('ignores a pending record whose workspaceId is not a string', async () => {
    // Rejecting the tampered record means the page behaves as if nothing was
    // queued. Restoring it would hand the host a number where `workspaceId?:
    // string` is contracted and clear the wrong selection.
    mocks.client.listSessions.mockResolvedValue({ sessions: [summary()] });
    const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    sessionStorage.setItem(
      key,
      JSON.stringify({
        idempotencyKey: 'pending-owner-tampered',
        text: 'queued elsewhere',
        sessionId: 's2',
        workspaceId: 7,
      }),
    );
    await render('s1');
    expect(
      [...container.querySelectorAll('button')].find(
        (item) => item.textContent === 'Open the original conversation',
      ),
    ).toBeUndefined();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('persists the submitted workspace on the pending record', async () => {
    // The read side alone is not enough: a filtered, paginated or host-only
    // page only recovers the workspace from what was written here.
    mocks.client.getSession.mockResolvedValue(
      summary('bound', {
        activeTurnId: undefined,
        workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
        capabilities: { canSend: true, canCancel: false, workspaceTurns: true },
      }),
    );
    mocks.client.submitPrompt.mockResolvedValue({
      sessionId: 'bound',
      turnId: 'p2',
    });
    const saved = vi.spyOn(pendingStorage, 'saveManagedPending');
    await render('bound');
    await input('Run it again');
    await click('Send');
    const record = saved.mock.calls
      .map(([, value]) => value)
      .find((value) => value?.sessionId === 'bound');
    expect(record).toMatchObject({ sessionId: 'bound', workspaceId: 'ws-a' });
  });

  it.each([
    JSON.stringify({ storage: 'indexeddb', pendingId: 'missing' }),
    '{',
  ])(
    'requires explicit discard before sending after a pending record cannot be restored (%s)',
    async (stored) => {
      const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
      sessionStorage.setItem(key, stored);
      await render('s1');
      expect(container.textContent).toContain(
        'may already have been submitted',
      );
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      vi.spyOn(pendingStorage, 'saveManagedPending').mockResolvedValueOnce(
        false,
      );
      await act(async () => {
        const discard = [...container.querySelectorAll('button')].find(
          (item) => item.textContent === 'Discard this request',
        );
        discard!.click();
        await flush();
      });
      expect(container.textContent).toContain(
        'Could not discard this request.',
      );
      expect(sessionStorage.getItem(key)).toBe(stored);
      await act(async () => {
        mocks.editorProps!.onSubmit(
          'blocked request',
          undefined,
          undefined,
          vi.fn(),
        );
        await flush();
      });
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      await act(async () => {
        const discard = [...container.querySelectorAll('button')].find(
          (item) => item.textContent === 'Discard this request',
        );
        discard!.click();
        await flush();
      });
      expect(sessionStorage.getItem(key)).toBeNull();
      expect(container.textContent).not.toContain(
        'Could not discard this request.',
      );
      expect(container.textContent).not.toContain(
        'may already have been submitted',
      );
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      await act(async () => {
        mocks.editorProps!.onSubmit(
          'new explicit request',
          undefined,
          undefined,
          vi.fn(),
        );
        await flush();
      });
      expect(mocks.client.submitPrompt).toHaveBeenCalledOnce();
    },
  );

  it('keeps submissions serialized while the frozen request is being persisted', async () => {
    await render('s1');
    let acknowledge!: (saved: boolean) => void;
    const save = vi
      .spyOn(pendingStorage, 'saveManagedPending')
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            acknowledge = resolve;
          }),
      );
    const send = mocks.editorProps!.onSubmit;
    await act(async () => {
      send('first draft', undefined, undefined, vi.fn());
      await flush();
      send('second draft', undefined, undefined, vi.fn());
      await flush();
    });
    expect(save).toHaveBeenCalledOnce();
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    await act(async () => {
      acknowledge(true);
      await flush();
    });
    expect(mocks.client.submitPrompt).toHaveBeenCalledOnce();
    expect(mocks.client.submitPrompt.mock.calls[0]?.[1]).toMatchObject({
      text: 'first draft',
    });
    save.mockRestore();
  });

  it('uses the current managed session workspace for model picker content', async () => {
    const session = switchableSession({
      workspace: { workspaceId: 'session-workspace', cwdRelative: 'src' },
    });
    modelApi(() => session);
    await render('s1', 'en', provider, undefined, true, {
      workspaceId: 'selected-workspace',
    });
    expect(mocks.editorProps?.modelPickerScope).toEqual({
      sessionId: 's1',
      workspaceId: 'session-workspace',
    });
    expect(mocks.editorProps?.sessionId).toBeUndefined();
    const key = modelShortcutKey({
      providerKey: provider.storageKey,
      workspaceId: 'session-workspace',
    })!;
    expect(mocks.editorProps?.modelShortcutsKey).toBe(key);
    expect(localStorage.getItem(key)).toBeNull();
    await act(async () => {
      mocks.editorProps!.onSelectModel!('B');
      await flush();
    });
    expect(JSON.parse(localStorage.getItem(key)!).recent).toHaveLength(1);
  });

  it('uses the selected managed draft workspace for model picker content', async () => {
    await render(undefined, 'en', provider, undefined, true, {
      workspaceId: 'selected-workspace',
    });
    expect(mocks.editorProps?.modelPickerScope).toEqual({
      sessionId: undefined,
      workspaceId: 'selected-workspace',
    });
  });

  it('switches on the successful receipt despite stale readback, preserving the draft and blocking a same-frame send', async () => {
    const session = switchableSession();
    modelApi(() => session);
    let acknowledge!: (value: {
      sessionId: string;
      modelSelection: { modelId: string; revision: number };
      replayed: boolean;
    }) => void;
    vi.mocked(provider.modelChange!.submit).mockImplementation(
      () =>
        new Promise((resolve) => {
          acknowledge = resolve;
        }),
    );
    await render('s1');
    await input('Keep my draft');
    expect(mocks.editorProps?.modelControlsDisabled).toBe(false);
    expect(mocks.editorProps?.availableModels).toEqual([
      { id: 'A', label: 'Published A' },
      { id: 'B', label: 'Published B' },
    ]);
    const submit = mocks.editorProps!.onSubmit;
    await act(async () => {
      mocks.editorProps!.onSelectModel!('B');
      submit('Keep my draft', undefined, undefined, vi.fn());
      await flush();
    });
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(mocks.editorProps?.currentModel).toBe('A');
    expect(mocks.editorProps?.modelControlsDisabled).toBe(true);
    await act(async () => {
      acknowledge({
        sessionId: 's1',
        modelSelection: { modelId: 'B', revision: 1 },
        replayed: false,
      });
      await flush();
    });
    expect(mocks.editorProps?.currentModel).toBe('B');
    expect(mocks.editorProps?.contextUsageKnown).toBe(false);
    expect(mocks.editorProps?.contextWindow).toBe(0);
    expect(container.querySelector('textarea')?.value).toBe('Keep my draft');
    expect(mocks.commitAccepted).not.toHaveBeenCalled();
    expect(mocks.editorProps?.modelControlsDisabled).toBe(false);
  });

  it.each(['agent_running', 'tool_running'] as const)(
    'allows selecting a future model during a %s Turn',
    async (phase) => {
      const session = switchableSession({
        phase,
        capabilities: {
          canSend: false,
          canCancel: true,
          workspaceTurns: true,
          modelChange: true,
        },
      });
      modelApi(() => session);
      await render('s1');
      expect(mocks.editorProps?.modelControlsDisabled).toBe(false);
      await act(async () => {
        mocks.editorProps?.onSelectModel?.('B');
      });
      expect(provider.modelChange!.submit).toHaveBeenCalledWith(
        's1',
        { modelId: 'B', expectedRevision: 0 },
        expect.anything(),
      );
      expect(mocks.editorProps?.currentModel).toBe('B');
    },
  );

  it('accepts a future model selection while a prompt admission is in flight', async () => {
    const session = switchableSession();
    modelApi(() => session);
    let admit!: (value: { sessionId: string; turnId: string }) => void;
    mocks.client.submitPrompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          admit = resolve;
        }),
    );
    await render('s1');
    await act(async () => {
      mocks.editorProps!.onSubmit(
        'Current draft',
        undefined,
        undefined,
        vi.fn(),
      );
      mocks.editorProps!.onSelectModel!('B');
      await flush();
    });
    expect(mocks.client.submitPrompt).toHaveBeenCalledOnce();
    expect(provider.modelChange!.submit).toHaveBeenCalledOnce();
    await act(async () => {
      admit({ sessionId: 's1', turnId: 'next' });
      await flush();
    });
  });

  it('allows a future model selection while an existing tool approval is pending', async () => {
    const session = switchableSession();
    modelApi(() => session);
    provider.actions = {
      listPending: vi.fn().mockResolvedValue([pendingAction]),
      respond: vi.fn(),
    };
    mocks.client.getSession.mockResolvedValue({
      ...session,
      capabilities: { ...session.capabilities, actions: true },
    });
    await render('s1');
    expect(mocks.editorProps?.modelControlsDisabled).toBe(false);
    await act(async () => {
      mocks.editorProps?.onSelectModel?.('B');
    });
    expect(provider.modelChange!.submit).toHaveBeenCalledOnce();
    expect(mocks.editorProps?.currentModel).toBe('B');
  });

  it('shows the failure message and retires it once a read proves the write landed', async () => {
    let session = switchableSession({
      modelSelection: { modelId: 'B', revision: 1 },
    });
    modelApi(() => session);
    vi.mocked(provider.modelChange!.submit).mockRejectedValueOnce(
      new TypeError('rejected'),
    );
    const key = modelShortcutKey({
      providerKey: provider.storageKey,
      workspaceId: 'ws',
    })!;
    await render('s1');
    expect(mocks.editorProps?.currentModel).toBe('B');
    expect(mocks.editorProps?.contextUsageKnown).toBe(false);
    await act(async () => {
      mocks.editorProps?.onSelectModel?.('A');
      await flush();
    });
    expect(localStorage.getItem(key)).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not change the model. Check the current selection and try again.',
    );
    expect(mocks.editorProps?.currentModel).toBe('B');
    // The server commits A while the response is lost; the refresh proves it,
    // so the failure alert must not keep contradicting the switched model.
    vi.mocked(provider.modelChange!.submit).mockImplementationOnce(async () => {
      session = {
        ...session,
        modelSelection: { modelId: 'A', revision: 2 },
        modelContext: undefined,
      };
      throw new TypeError('lost ACK');
    });
    await act(async () => {
      mocks.editorProps?.onSelectModel?.('A');
      await flush();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(provider.modelChange!.submit).toHaveBeenCalledTimes(2);
    expect(mocks.editorProps?.currentModel).toBe('A');
    expect(mocks.editorProps?.contextUsageKnown).toBe(false);
    expect(mocks.editorProps?.disabled).toBe(false);
  });

  it('never exposes server model choices or mutates an existing Session while Managed is hidden', async () => {
    const session = switchableSession();
    modelApi(() => session);
    await render('s1', 'en', provider, undefined, false);
    expect(provider.modelChange!.queryOptions).not.toHaveBeenCalled();
    expect(mocks.editorProps?.visibleToolbarActions).toEqual([]);
    expect(mocks.editorProps?.modelShortcutsKey).toBeUndefined();
    expect(mocks.editorProps?.modelControlsDisabled).toBe(true);
    await act(async () => {
      mocks.editorProps?.onSelectModel?.('B');
    });
    expect(provider.modelChange!.submit).not.toHaveBeenCalled();
  });

  it('hides shortcut scope when model options are unsupported', async () => {
    const session = switchableSession();
    modelApi(() => session);
    vi.mocked(provider.modelChange!.queryOptions).mockResolvedValueOnce({
      supported: false,
      modelSelection: session.modelSelection ?? { revision: 0 },
      models: [],
    });
    await render('s1');
    expect(mocks.editorProps?.modelShortcutsKey).toBeUndefined();
  });

  it('keeps observed zero distinct from unknown and never carries an observation into another Session', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        agentId: `agent-${id}`,
        ...(id === 's1'
          ? {
              modelContext: {
                modelId: 'first-model',
                inputTokens: 0,
                contextWindowSize: 1000,
                observedAt: 12,
              },
            }
          : {}),
      }),
    );
    await render('s1');
    expect(mocks.editorProps?.contextUsageKnown).toBe(true);
    expect(mocks.editorProps?.tokenCount).toBe(0);
    await render('s2');
    expect(mocks.editorProps?.currentModel).toBe('agent-s2');
    expect(mocks.editorProps?.contextUsageKnown).toBe(false);
    expect(mocks.editorProps?.contextWindow).toBe(0);
    await render('s2', 'en', provider, undefined, false);
    expect(mocks.editorProps?.visibleToolbarActions).toEqual([]);
  });

  it('moves history into the shell slot without remounting conversation or losing its draft when the slot disappears', async () => {
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    try {
      await render('s1', 'en', provider, slot);
      expect(
        slot.querySelector('nav[aria-label="Managed sessions"]'),
      ).not.toBeNull();
      expect(container.querySelector('nav')).toBeNull();
      expect(container.textContent).not.toContain('New managed task');
      expect(container.textContent).toContain('Persisted answer');
      const input = container.querySelector('textarea')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!;
        setter.call(input, 'Managed draft');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await render('s1', 'en', provider, null, false);
      expect(input.disabled).toBe(true);
      expect(input.value).toBe('Managed draft');
      await render('s1', 'en', provider, slot);
      expect(input.disabled).toBe(false);
      expect(container.querySelector('textarea')).toBe(input);
      expect(input.value).toBe('Managed draft');
      expect(mocks.client.listSessions).toHaveBeenCalledTimes(1);
      expect(mocks.client.getTranscript).toHaveBeenCalledTimes(1);
      expect(slot.textContent).toContain('Task s1');
    } finally {
      slot.remove();
    }
  });

  it('shows shared workspace history while Local is active and keeps workspace and session pagination separate', async () => {
    const first = summary('s1', {
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    const second = summary('s2', {
      workspace: { workspaceId: 'ws-b', cwdRelative: '.' },
    });
    mocks.client.getSession.mockResolvedValue(first);
    mocks.client.listSessions
      .mockResolvedValueOnce({ sessions: [first], nextCursor: 'sessions-next' })
      .mockResolvedValueOnce({ sessions: [second] });
    const listWorkspaces = vi
      .fn()
      .mockResolvedValueOnce({
        data: [
          {
            workspaceId: 'ws-a',
            displayName: 'Project A',
            state: 'active',
            canCreateSession: true,
          },
        ],
        nextCursor: 'workspaces-next',
        supported: true,
      })
      .mockResolvedValue({
        data: [
          {
            workspaceId: 'ws-b',
            displayName: 'Project B',
            state: 'active',
            canCreateSession: true,
          },
        ],
        supported: true,
      });
    provider.workspaceBinding = {
      agentId: 'agent',
      list: listWorkspaces,
      get: vi.fn(),
      createEmpty: vi.fn(),
    };
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    const selectWorkspace = vi.fn();
    const reportWorkspace = vi.fn();
    const openSession = vi.fn();
    try {
      await render('s1', 'en', provider, slot, false, {
        navigationActive: false,
        onSelectWorkspace: selectWorkspace,
        onSessionWorkspaceChange: reportWorkspace,
        onOpenSession: openSession,
      });
      expect(slot.querySelector('[aria-current]')).toBeNull();
      expect(reportWorkspace).toHaveBeenCalledWith('ws-a');
      expect(mocks.client.listSessions).toHaveBeenCalledOnce();
      await act(async () =>
        slot
          .querySelector<HTMLButtonElement>(
            '[aria-label="Load more Workspace"]',
          )!
          .click(),
      );
      expect(listWorkspaces).toHaveBeenLastCalledWith(
        expect.objectContaining({ cursor: 'workspaces-next' }),
      );
      expect(mocks.client.listSessions).toHaveBeenCalledOnce();
      await act(async () =>
        slot
          .querySelector<HTMLButtonElement>(
            '[aria-label="New session: Project B"]',
          )!
          .click(),
      );
      expect(selectWorkspace).toHaveBeenCalledWith('ws-b');
      await act(async () =>
        slot
          .querySelector<HTMLButtonElement>(
            '[aria-label="Load more Managed sessions"]',
          )!
          .click(),
      );
      expect(mocks.client.listSessions).toHaveBeenLastCalledWith(
        expect.objectContaining({ cursor: 'sessions-next' }),
      );
      await act(async () =>
        slot
          .querySelector<HTMLElement>('[data-managed-session-id="s2"]')!
          .click(),
      );
      expect(openSession).toHaveBeenCalledWith('s2', 'ws-b');
      expect(onSelect).not.toHaveBeenCalled();
      await render('s1', 'en', provider, slot, false, {
        navigationActive: false,
        navigationSearch: 's2',
      });
      expect(slot.querySelector('[data-managed-workspace="ws-a"]')).toBeNull();
      expect(
        slot.querySelector('[data-managed-workspace="ws-b"]')?.textContent,
      ).toContain('Task s2');
      expect(mocks.client.listSessions).toHaveBeenCalledTimes(2);
    } finally {
      slot.remove();
    }
  });

  it.each([
    ['completed', 'Completed'],
    ['failed', 'Failed'],
    ['cancelled', 'Cancelled'],
  ] as const)(
    'retains selected status after switching and clears a background %s task without losing paged rows',
    async (phase, statusLabel) => {
      vi.useFakeTimers();
      const bound = { workspaceId: 'ws-a', cwdRelative: '.' };
      let first = summary('s1', { phase: 'tool_running', workspace: bound });
      const second = summary('s2', { workspace: bound });
      const paged = summary('s3', { workspace: bound });
      mocks.client.getSession.mockImplementation(async (id: string) =>
        id === 's1' ? first : second,
      );
      mocks.client.listSessions
        .mockResolvedValueOnce({
          sessions: [{ ...first, phase: 'admitted', updatedAt: 19 }, second],
          nextCursor: 'next',
        })
        .mockResolvedValue({ sessions: [paged] });
      provider.workspaceBinding = {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      };
      const slot = document.createElement('aside');
      document.body.appendChild(slot);
      const row = (id: string) =>
        slot.querySelector(`[data-managed-session-id="${id}"]`)!;
      try {
        await render('s1', 'en', provider, slot);
        await act(async () => {
          row('s1').dispatchEvent(new Event('pointerover', { bubbles: true }));
          await vi.advanceTimersByTimeAsync(300);
        });
        const details = () =>
          document.querySelector('[data-web-shell-session-details-content]')!;
        expect(details().textContent).toContain('Executing tool');
        await render('s2', 'en', provider, slot);
        expect(details().textContent).toContain('Executing tool');
        expect(
          row('s1').querySelector('[data-web-shell-session-running]'),
        ).not.toBeNull();
        await act(async () =>
          slot
            .querySelector<HTMLButtonElement>(
              '[aria-label="Load more Managed sessions"]',
            )!
            .click(),
        );
        first = { ...first, phase, updatedAt: 30 };
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
          await flush();
        });
        expect(
          row('s1').querySelector('[data-web-shell-session-running]'),
        ).toBeNull();
        expect(details().textContent).toContain(statusLabel);
        expect(row('s3')).not.toBeNull();
        expect(mocks.client.listSessions).toHaveBeenCalledTimes(2);
        const firstReads = mocks.client.getSession.mock.calls.filter(
          ([id]) => id === 's1',
        ).length;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(6000);
          await flush();
        });
        expect(
          mocks.client.getSession.mock.calls.filter(([id]) => id === 's1'),
        ).toHaveLength(firstReads);
        expect(
          mocks.client.getSession.mock.calls.some(([id]) => id === 's3'),
        ).toBe(false);
      } finally {
        slot.remove();
      }
    },
  );

  it('discards an old background read when that session becomes selected', async () => {
    vi.useFakeTimers();
    const active = summary('s1', { phase: 'agent_running' });
    const complete = { ...active, phase: 'completed' as const, updatedAt: 30 };
    mocks.client.listSessions.mockResolvedValue({
      sessions: [active, summary('s2')],
    });
    let resolve!: (value: ManagedAgentSessionSummary) => void;
    let oldSignal: AbortSignal | undefined;
    mocks.client.getSession.mockImplementation(
      (id: string, options: { signal: AbortSignal }) => {
        if (id === 's1') {
          oldSignal = options.signal;
          return new Promise((done) => {
            resolve = done;
          });
        }
        return Promise.resolve(summary(id));
      },
    );
    await render('s2');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      await flush();
    });
    expect(oldSignal?.aborted).toBe(false);
    mocks.client.getSession.mockImplementation(async (id: string) =>
      id === 's1' ? complete : summary(id),
    );
    await render('s1');
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => {
      resolve(active);
      await flush();
    });
    const nav = container.querySelector('nav')!;
    expect(nav.textContent).toContain('Task s1Completed');
    expect(nav.textContent).not.toContain('Thinking / responding');
  });

  it.each([19, 20])(
    'keeps a confirmed background phase when a late catalog has timestamp %s',
    async (updatedAt) => {
      vi.useFakeTimers();
      const bound = { workspaceId: 'ws-a', cwdRelative: '.' };
      let first = summary('s1', { phase: 'agent_running', workspace: bound });
      const second = summary('s2', { workspace: bound });
      let resolveList!: (value: {
        sessions: ManagedAgentSessionSummary[];
        nextCursor?: string;
      }) => void;
      mocks.client.listSessions
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveList = resolve;
            }),
        )
        .mockResolvedValue({
          sessions: [{ ...first, phase: 'created', updatedAt }],
        });
      mocks.client.getSession.mockImplementation(async (id: string) =>
        id === 's1' ? first : second,
      );
      provider.workspaceBinding = {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      };
      const slot = document.createElement('aside');
      document.body.appendChild(slot);
      const row = () => slot.querySelector('[data-managed-session-id="s1"]')!;
      try {
        await render('s1', 'en', provider, slot);
        expect(
          row().querySelector('[data-web-shell-session-running]'),
        ).not.toBeNull();
        await render('s2', 'en', provider, slot);
        await act(async () => {
          resolveList({
            sessions: [{ ...first, phase: 'created', updatedAt }, second],
            nextCursor: 'older',
          });
          await flush();
        });
        expect(
          row().querySelector('[data-web-shell-session-running]'),
        ).not.toBeNull();
        await act(async () =>
          slot
            .querySelector<HTMLButtonElement>(
              '[aria-label="Load more Managed sessions"]',
            )!
            .click(),
        );
        expect(
          row().querySelector('[data-web-shell-session-running]'),
        ).not.toBeNull();
        first = { ...first, phase: 'completed', updatedAt: 30 };
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3000);
          await flush();
        });
        expect(
          row().querySelector('[data-web-shell-session-running]'),
        ).toBeNull();
      } finally {
        slot.remove();
      }
    },
  );

  it.each([false, true])(
    'keeps hidden flat navigation separate from results with a dedicated open callback (%s)',
    async (dedicatedOpen) => {
      const slot = document.createElement('aside');
      document.body.appendChild(slot);
      const openSession = vi.fn();
      try {
        await render('s1', 'en', provider, slot, false, {
          navigationActive: false,
          onOpenSession: dedicatedOpen ? openSession : undefined,
        });
        expect(slot.querySelector('[aria-current]')).toBeNull();
        await act(async () =>
          slot
            .querySelector<HTMLElement>('[data-managed-session-id="s1"]')!
            .click(),
        );
        expect(
          dedicatedOpen ? openSession : onSelect,
        ).toHaveBeenCalledExactlyOnceWith('s1');
        expect(dedicatedOpen ? onSelect : openSession).not.toHaveBeenCalled();
        expect(mocks.client.listSessions).toHaveBeenCalledOnce();
      } finally {
        slot.remove();
      }
    },
  );

  it('refreshes shared workspace navigation after an empty workspace is created without creating a session', async () => {
    const original = {
      workspaceId: 'ws-a',
      displayName: 'Project A',
      state: 'active',
      canCreateSession: true,
    };
    const created = {
      ...original,
      workspaceId: 'ws-new',
      displayName: 'New project',
    };
    const workspaces = [original];
    const listWorkspaces = vi.fn(async () => ({
      data: [...workspaces],
      defaultWorkspace: original,
      supported: true,
      canCreateWorkspace: true,
    }));
    const createWorkspace = vi.fn(async () => {
      workspaces.push(created);
      return created;
    });
    provider.workspaceBinding = {
      agentId: 'agent',
      list: listWorkspaces,
      get: vi.fn(),
      createEmpty: vi.fn(),
      createWorkspace,
    };
    mocks.client.listSessions.mockResolvedValue({ sessions: [] });
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    const selectWorkspace = vi.fn();
    const reportWorkspace = vi.fn();
    const openSession = vi.fn();
    try {
      await render(undefined, 'en', provider, slot, true, {
        onSelectWorkspace: selectWorkspace,
        onSessionWorkspaceChange: reportWorkspace,
        onOpenSession: openSession,
      });
      expect(
        slot.querySelector('[data-managed-workspace="ws-new"]'),
      ).toBeNull();
      await act(async () =>
        [...container.querySelectorAll('button')]
          .find((item) => item.textContent === 'New workspace')!
          .click(),
      );
      await act(async () => {
        const input = document.querySelector<HTMLInputElement>(
          '#managed-new-workspace-name',
        )!;
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, 'New project');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () =>
        [...document.querySelectorAll('button')]
          .find((item) => item.textContent === 'Create workspace')!
          .click(),
      );
      expect(createWorkspace).toHaveBeenCalledOnce();
      expect(
        slot.querySelector('[data-managed-workspace="ws-new"]')?.textContent,
      ).toContain('New project');
      expect(provider.workspaceBinding.createEmpty).not.toHaveBeenCalled();
      expect(mocks.client.createSession).not.toHaveBeenCalled();
      expect(mocks.client.listSessions).toHaveBeenCalledOnce();
      expect(reportWorkspace).toHaveBeenCalledWith('ws-new');
      expect(selectWorkspace).not.toHaveBeenCalled();
      expect(openSession).not.toHaveBeenCalled();
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      slot.remove();
    }
  });

  it.each(['create', 'submit', 'workspace-create'] as const)(
    'records a background %s result without issuing a user navigation callback',
    async (operation) => {
      let complete!: (result: { sessionId: string; turnId: string }) => void;
      const accepted = new Promise<{ sessionId: string; turnId: string }>(
        (resolve) => {
          complete = resolve;
        },
      );
      const initialSession = operation === 'submit' ? 's1' : undefined;
      const createdSession = initialSession ?? 'created';
      const openSession = vi.fn();
      if (operation === 'workspace-create') {
        const workspace = {
          workspaceId: 'ws-a',
          displayName: 'A',
          state: 'active',
          canCreateSession: true,
        };
        provider.workspaceBinding = {
          agentId: 'agent',
          list: vi.fn().mockResolvedValue({
            data: [workspace],
            defaultWorkspace: workspace,
            supported: true,
          }),
          get: vi.fn().mockResolvedValue(workspace),
          createEmpty: vi.fn(),
          createSession: vi.fn().mockReturnValue(accepted),
        };
        mocks.client.getSession.mockImplementation(async (id: string) =>
          summary(id, {
            agentId: 'agent',
            workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
          }),
        );
      } else {
        (operation === 'submit'
          ? mocks.client.submitPrompt
          : mocks.client.createSession
        ).mockReturnValueOnce(accepted);
      }
      await render(initialSession, 'en', provider, undefined, true, {
        onOpenSession: openSession,
      });
      await input('Complete in the background');
      await click('Send');
      await render(initialSession, 'en', provider, undefined, false, {
        onOpenSession: openSession,
      });
      await act(async () => {
        complete({ sessionId: createdSession, turnId: 'next-turn' });
        await flush();
      });
      if (operation === 'workspace-create')
        expect(onSelect).toHaveBeenCalledExactlyOnceWith(
          createdSession,
          'ws-a',
        );
      else expect(onSelect).toHaveBeenCalledExactlyOnceWith(createdSession);
      expect(openSession).not.toHaveBeenCalled();
    },
  );

  it.each(['agent_running', 'failed'] as const)(
    'uses the standard composer stop action with Managed cancel authority in phase %s',
    async (phase) => {
      mocks.client.getSession.mockImplementation(async () =>
        summary('s1', {
          phase,
          capabilities: { canSend: false, canCancel: true },
        }),
      );
      await render('s1', 'en', provider, null);
      const stop = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Stop managed task',
      );
      expect(stop?.disabled).toBe(false);
      await act(async () => {
        stop!.click();
        await flush();
      });
      expect(mocks.client.cancel).toHaveBeenCalledWith(
        's1',
        'p1',
        expect.objectContaining({ idempotencyKey: expect.any(String) }),
      );
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    },
  );

  it('hides the composer stop action while a submit is in flight so it matches canCancel authority', async () => {
    mocks.client.getSession.mockImplementation(async () =>
      summary('s1', {
        phase: 'agent_running',
        capabilities: { canSend: true, canCancel: true },
      }),
    );
    let finishSubmit!: (value: { sessionId: string; turnId: string }) => void;
    mocks.client.submitPrompt.mockImplementationOnce(
      () =>
        new Promise<{ sessionId: string; turnId: string }>((resolve) => {
          finishSubmit = resolve;
        }),
    );
    await render('s1', 'en', provider, null);
    const findStop = () =>
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Stop managed task',
      );
    expect(findStop()).toBeDefined();

    await input('Steer while running');
    await click('Send');
    expect(findStop()).toBeUndefined();

    await act(async () => {
      finishSubmit({ sessionId: 's1', turnId: 'p1' });
      await flush();
    });
    expect(findStop()).toBeDefined();
  });

  it('handles Escape only for the visible Managed conversation after composition and other controls', async () => {
    mocks.client.getSession.mockImplementation(async () =>
      summary('s1', {
        phase: 'agent_running',
        capabilities: { canSend: false, canCancel: true },
      }),
    );
    await render('s1', 'en', provider, null);
    const input = container.querySelector('textarea')!;
    const escape = async (
      options: KeyboardEventInit = {},
      target: HTMLElement = input,
    ) =>
      act(async () => {
        target.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
            ...options,
          }),
        );
        await flush();
      });
    await escape({ isComposing: true });
    expect(mocks.client.cancel).not.toHaveBeenCalled();
    await render('s1', 'en', provider, null, false);
    await escape({}, document.body);
    expect(mocks.client.cancel).not.toHaveBeenCalled();
    await render('s1', 'en', provider, null);
    // First Escape arms the confirmation window without cancelling yet.
    await escape({}, document.body);
    expect(mocks.client.cancel).not.toHaveBeenCalled();
    // Second Escape within the window confirms cancellation.
    await escape({}, document.body);
    expect(mocks.client.cancel).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'reads child approvals with the panel closed and preserves the parent draft with lifecycle support %s',
    async (lifecycleEnabled) => {
      const childId = 'child-1';
      const childTask: ManagedTask = {
        ...task,
        childSessionId: childId,
        approvalMode: 'default',
      };
      mocks.client.getSession.mockImplementation(async (id: string) =>
        summary(id, {
          capabilities:
            id === 's1'
              ? {
                  canSend: true,
                  canCancel: false,
                  tasks: true,
                  actions: true,
                  childAgents: true,
                  ...(lifecycleEnabled ? { sessionClose: true } : {}),
                }
              : { canSend: false, canCancel: false },
        }),
      );
      mocks.client.getTranscript.mockImplementation(async (id: string) => ({
        events: [
          {
            ...event(1, id === childId ? 'Child result' : 'Parent answer'),
            sessionId: id,
          },
          { ...event(2, ''), sessionId: id, type: 'completed' },
        ],
        lastEventId: 2,
      }));
      const childAction = { ...pendingAction, sessionId: childId };
      const listPending = vi.fn().mockResolvedValue([childAction]);
      const respond = vi.fn().mockResolvedValue(undefined);
      const lifecycle = {
        submit: vi.fn(),
        unarchive: vi.fn(),
        query: vi.fn(),
      };
      provider = {
        ...provider,
        ...(lifecycleEnabled ? { lifecycle } : {}),
        actions: { listPending, respond },
        tasks: {
          list: vi.fn().mockResolvedValue({
            data: [childTask],
            hasMore: false,
            activeChildCount: 1,
          }),
          get: vi.fn().mockResolvedValue(childTask),
          listEvents: vi.fn().mockResolvedValue({ data: [], hasMore: false }),
        },
      };
      await render('s1');
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(listPending).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({ includeChildren: true }),
      );
      expect(container.textContent).toContain('Child session request');
      const composer = container.querySelector('textarea')!;
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!;
      await act(async () => {
        setter.call(composer, 'Keep the parent draft');
        composer.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const click = async (text: string) =>
        act(async () => {
          [...document.querySelectorAll('button')]
            .find((button) => button.textContent === text)!
            .click();
          await flush();
        });
      await click('Session tasks');
      await click('Child Agent · 01234567');
      await click('View child Session');
      expect(mocks.client.getTranscript).toHaveBeenCalledWith(
        childId,
        expect.anything(),
      );
      const childDialog = [
        ...document.querySelectorAll('[role="dialog"]'),
      ].find((dialog) =>
        dialog.textContent?.includes('Back to parent Session'),
      )!;
      expect(childDialog.textContent).toContain('Child result');
      expect(childDialog.querySelector('textarea')).toBeNull();
      expect(container.querySelector('textarea')).toBe(composer);
      await click('Back to parent Session');
      await click('Close tasks');
      expect(container.querySelector('textarea')).toBe(composer);
      expect(composer.value).toBe('Keep the parent draft');
      expect(container.textContent).toContain('Parent answer');
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      expect(lifecycle.submit).not.toHaveBeenCalled();
    },
  );

  it('opens child tasks without losing drafts or history and leaves sending available during uncertain cancellation', async () => {
    mocks.client.getSession.mockImplementation(async () =>
      summary('s1', {
        capabilities: { canSend: true, canCancel: false, tasks: true },
      }),
    );
    provider = {
      ...provider,
      tasks: {
        list: vi.fn().mockResolvedValue({ data: [task], hasMore: false }),
        get: vi.fn().mockResolvedValue(task),
        listEvents: vi
          .fn()
          .mockResolvedValue({ data: [], hasMore: false, nextCursor: 'floor' }),
        cancel: {
          submit: vi.fn().mockRejectedValue(new TypeError('lost response')),
          query: vi.fn(),
        },
      },
    };
    await render('s1');
    const composer = container.querySelector('textarea')!;
    const valueSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      valueSetter.call(composer, 'draft remains');
      composer.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const transcriptReads = mocks.client.getTranscript.mock.calls.length;
    const click = async (text: string) =>
      act(async () => {
        [...document.querySelectorAll('button')]
          .find((button) => button.textContent === text)!
          .click();
      });
    await click('Session tasks');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await render('s1', 'en', provider, undefined, false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(composer.value).toBe('draft remains');
    await render('s1');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await click('Request cancellation');
    await click('Confirm cancellation');
    expect(document.body.textContent).toContain(
      'Cancellation result is unconfirmed.',
    );
    await click('Close tasks');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(composer.value).toBe('draft remains');
    expect(composer.disabled).toBe(false);
    const send = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Send',
    )!;
    expect(send.disabled).toBe(false);
    expect(container.textContent).toContain('Persisted answer');
    expect(mocks.client.getTranscript).toHaveBeenCalledTimes(transcriptReads);
    expect(container.textContent).toContain(
      'Cancellation result is unconfirmed.',
    );
    expect(document.activeElement?.textContent).toBe('Session tasks');
  });

  it.each([false, true])(
    'publishes cancellation settlement before delayed panel refreshes (detail=%s)',
    async (detail) => {
      mocks.client.getSession.mockImplementation(async () =>
        summary('s1', {
          capabilities: { canSend: true, canCancel: false, tasks: true },
        }),
      );
      const settled: ManagedTask = {
        ...task,
        state: 'cancelled',
        settledAt: 5,
        actionCapabilities: [],
      };
      let slow = false;
      let release!: (value: { data: ManagedTask[]; hasMore: boolean }) => void;
      provider = {
        ...provider,
        tasks: {
          list: vi.fn().mockImplementation(() =>
            slow
              ? new Promise((resolve) => {
                  release = resolve;
                })
              : Promise.resolve({ data: [task], hasMore: false }),
          ),
          get: vi.fn().mockImplementation(async () => (slow ? settled : task)),
          listEvents: vi.fn().mockResolvedValue({
            data: [],
            hasMore: false,
            nextCursor: 'floor',
          }),
          cancel: {
            submit: vi.fn().mockResolvedValue(taskOperation),
            query: vi.fn(),
          },
        },
      };
      await render('s1');
      const click = async (text: string) =>
        act(async () => {
          [...document.querySelectorAll('button')]
            .find((button) => button.textContent === text)!
            .click();
          await flush();
        });
      await click('Session tasks');
      if (detail) {
        await click('Child Agent · 01234567');
        expect(document.body.textContent).toContain('Back to tasks');
      }
      await click('Request cancellation');
      slow = true;
      await click('Confirm cancellation');
      expect(document.body.textContent).toContain('Cancelled');
      expect(
        [...document.querySelectorAll('button')].some(
          (button) => button.textContent === 'Request cancellation',
        ),
      ).toBe(false);
      expect(provider.tasks!.cancel!.submit).toHaveBeenCalledOnce();
      expect(document.body.textContent).not.toContain(
        'Cancellation request failed.',
      );
      // A delayed stale page must not restore the old action either.
      await act(async () => {
        release({ data: [task], hasMore: false });
        await flush();
      });
      if (detail) await click('Back to tasks');
      expect(document.body.textContent).toContain('Cancelled');
      expect(
        [...document.querySelectorAll('button')].some(
          (button) => button.textContent === 'Request cancellation',
        ),
      ).toBe(false);
    },
  );

  it('does not query tasks or show an entry when the server lacks its capability', async () => {
    provider = {
      ...provider,
      tasks: { list: vi.fn(), get: vi.fn(), listEvents: vi.fn() },
    };
    await render('s1');
    expect(container.textContent).not.toContain('Session tasks');
    expect(container.textContent).not.toContain('Resume task cancellation');
    expect(provider.tasks!.list).not.toHaveBeenCalled();
  });

  it('resumes known task cancellation even when the task capability is no longer true', async () => {
    sessionStorage.setItem(
      `qwen-managed-task-cancel:${JSON.stringify([provider.storageKey, 's1'])}`,
      JSON.stringify({
        [task.taskId]: {
          sessionId: 's1',
          taskId: task.taskId,
          idempotencyKey: 'original',
          operationId: taskOperation.operationId,
        },
      }),
    );
    provider = {
      ...provider,
      tasks: {
        list: vi.fn(),
        get: vi
          .fn()
          .mockResolvedValue({ ...task, state: 'cancelled', settledAt: 5 }),
        listEvents: vi.fn(),
        cancel: {
          submit: vi.fn(),
          query: vi.fn().mockResolvedValue(taskOperation),
        },
      },
    };
    await render('s1');
    expect(provider.tasks!.cancel!.query).toHaveBeenCalledOnce();
    expect(provider.tasks!.cancel!.submit).not.toHaveBeenCalled();
  });

  it('polls tasks with the panel closed only while a cancellation is unsettled', async () => {
    mocks.client.getSession.mockImplementation(async () =>
      summary('s1', {
        capabilities: { canSend: true, canCancel: false, tasks: true },
      }),
    );
    const settled: ManagedTask = {
      ...task,
      state: 'cancelled',
      settledAt: 5,
      actionCapabilities: [],
    };
    const list = vi.fn().mockResolvedValue({ data: [task], hasMore: false });
    provider = {
      ...provider,
      tasks: {
        list,
        get: vi.fn().mockResolvedValue(settled),
        listEvents: vi
          .fn()
          .mockResolvedValue({ data: [], hasMore: false, nextCursor: 'floor' }),
        cancel: {
          submit: vi.fn().mockResolvedValue(taskOperation),
          // The operation never reports settlement, so only a task snapshot
          // can retire the intent.
          query: vi
            .fn()
            .mockResolvedValue({ ...taskOperation, status: 'running' }),
        },
      },
    };
    const intentKey = `qwen-managed-task-cancel:${JSON.stringify([provider.storageKey, 's1'])}`;
    await render('s1');
    // Control: with no outstanding intent the closed panel reads nothing.
    expect(list).not.toHaveBeenCalled();
    sessionStorage.setItem(
      intentKey,
      JSON.stringify({
        [task.taskId]: {
          sessionId: 's1',
          taskId: task.taskId,
          idempotencyKey: 'original',
          operationId: taskOperation.operationId,
          accepted: true,
        },
      }),
    );
    list.mockResolvedValue({ data: [settled], hasMore: false });
    await render('s1', 'en', {
      ...provider,
      tasks: { ...provider.tasks!, list },
    });
    // The chip renders with the panel closed and only a task snapshot can
    // retire the intent, so the list must be read without opening the panel.
    expect(container.textContent).not.toContain('Back to tasks');
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(sessionStorage.getItem(intentKey)).toBeNull(),
    );
  });

  it('keeps the Workspace directory read-only even when an older backend advertises cwd changes', async () => {
    const capabilities = {
      canSend: true,
      canCancel: false,
      cwdChange: true,
      workspaceTurns: true,
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        workspace: {
          workspaceId: 'ws',
          cwdRelative: 'services/api',
          contextRevision: 1,
          state: 'ready',
        },
        capabilities,
      }),
    );
    mocks.restoreEditorDraft.mockReturnValue('Keep this draft');
    await render('s1');
    expect(container.textContent).toContain('services/api');
    expect(container.textContent).not.toContain('Change directory');
    expect(
      document.querySelector('[data-testid="managed-cwd-control"]'),
    ).toBeNull();
    expect(container.querySelector('textarea')?.value).toBe('Keep this draft');
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  it('keeps the shown approval while a reload has not returned the Session yet', async () => {
    let hold = false;
    let release: (() => void) | undefined;
    mocks.client.getSession.mockImplementation(async (id: string) => {
      if (hold) await new Promise<void>((resolve) => (release = resolve));
      return summary(id, {
        phase: 'agent_running',
        capabilities: { canSend: false, canCancel: true, actions: true },
      });
    });
    const listPending = vi.fn().mockResolvedValue([pendingAction]);
    provider = { ...provider, actions: { listPending, respond: vi.fn() } };

    await render('s1');
    await act(async () => flush());
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();

    hold = true;
    const refresh = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Refresh',
    );
    await act(async () => {
      refresh!.click();
      await flush();
    });
    // The reload has not returned the Session summary, so the capability is
    // unknown: the card stays and nothing is read yet.
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();
    expect(listPending).toHaveBeenCalledTimes(1);

    hold = false;
    await act(async () => {
      release?.();
      await flush();
    });
  });

  it('shows a pending Hosted approval and answers it with the chosen option', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        phase: 'agent_running',
        capabilities: { canSend: false, canCancel: true, actions: true },
      }),
    );
    const action = pendingAction;
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([action])
      .mockResolvedValue([]);
    const respond = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(undefined);
    provider = { ...provider, actions: { listPending, respond } };

    await render('s1');
    await act(async () => flush());

    const card = container.querySelector('[data-testid="managed-approval"]');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain('Tool arguments are unavailable');
    // The caveat sits beside the panel, so the panel has to be told about it:
    // the description a screen-reader user hears must reach it.
    const dialog = card!.querySelector('[role="alertdialog"]')!;
    const caveatId = card!
      .querySelector('p[role="status"]')!
      .getAttribute('id') as string;
    expect(caveatId).toBeTruthy();
    expect(dialog.getAttribute('aria-describedby')).toContain(caveatId);
    // The transcript row that carries the tool call keeps the approval card
    // reachable: MessageList folds turns by this prop.
    expect(
      container.querySelector('[data-testid="message-list-pending-approval"]')
        ?.textContent,
    ).toContain('tool_approval_1');
    const allow = Array.from(card!.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Yes, allow once'),
    );
    expect(allow).toBeDefined();
    await act(async () => {
      allow!.click();
      await flush();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Retry the same option',
    );
    const retry = Array.from(
      container.querySelectorAll('[data-testid="managed-approval"] button'),
    ).find((button) => button.textContent?.includes('Yes, allow once'));
    await act(async () => {
      (retry as HTMLButtonElement).click();
      await flush();
    });
    expect(respond).toHaveBeenCalledTimes(2);
    expect(respond).toHaveBeenCalledWith(
      action,
      'allow',
      expect.objectContaining({
        clientId: expect.any(String),
        idempotencyKey: 'tool_approval_1:allow',
      }),
    );
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).toBeNull();
    // The answered Action left, so the warning that described it leaves too.
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="message-list-pending-approval"]')
        ?.textContent,
    ).toBe('null');
  });

  it('answers both child permissions when their Action IDs are identical', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        phase: 'agent_running',
        capabilities: {
          canSend: false,
          canCancel: true,
          actions: true,
          childAgents: true,
        },
      }),
    );
    const first = { ...pendingAction, sessionId: 'child-a', createdAt: 1 };
    const second = { ...pendingAction, sessionId: 'child-b', createdAt: 2 };
    let listed = [first, second];
    const listPending = vi.fn(async () => listed);
    const respond = vi.fn(async (action: { sessionId: string }) => {
      listed = listed.filter((item) => item.sessionId !== action.sessionId);
    });
    provider = { ...provider, actions: { listPending, respond } };
    await render('s1');
    await act(async () => flush());
    const allow = () => {
      const button = [
        ...container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="managed-approval"] button',
        ),
      ].find((item) => item.textContent?.includes('Yes, allow once'));
      expect(button).toBeDefined();
      expect(button!.disabled).toBe(false);
      return button!;
    };
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      first,
      'allow',
      expect.objectContaining({
        clientId: expect.any(String),
        idempotencyKey: 'tool_approval_1:allow',
      }),
    );
    expect(
      container.querySelector('[data-testid="managed-approval"]')?.textContent,
    ).toContain('Child session request · child-b');
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(respond).toHaveBeenCalledTimes(2);
    expect(respond).toHaveBeenLastCalledWith(
      second,
      'allow',
      expect.objectContaining({
        clientId: expect.any(String),
        idempotencyKey: 'tool_approval_1:allow',
      }),
    );
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).toBeNull();
  });

  it('disables an expired permission card with an expired status notice on mount and on live expiry', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        phase: 'agent_running',
        capabilities: { canSend: false, canCancel: true, actions: true },
      }),
    );
    let currentPerm = {
      ...pendingAction,
      actionId: 'perm-expired-1',
      sessionId: 's1',
      expiresAt: Date.now() - 1,
    };
    const listPending = vi.fn(async () => [currentPerm]);
    const respond = vi.fn(async () => undefined);
    provider = { ...provider, actions: { listPending, respond } };
    await render('s1');
    await act(async () => flush());
    const card = () =>
      container.querySelector('[data-testid="managed-approval"]')!;
    const allowButton = () =>
      [
        ...card().querySelectorAll<HTMLButtonElement>(
          '[data-testid="approval-overlay"] button',
        ),
      ].find((button) => button.textContent?.includes('Yes, allow once'))!;
    expect(allowButton().disabled).toBe(true);
    expect(
      [...card().querySelectorAll('[role="status"]')].some((node) =>
        node.textContent?.includes('Expired'),
      ),
    ).toBe(true);
    await act(async () => {
      allowButton().click();
      await flush();
    });
    expect(respond).not.toHaveBeenCalled();

    // Live expiry timer flips an open permission card to disabled + Expired status.
    vi.useFakeTimers();
    try {
      currentPerm = {
        ...pendingAction,
        actionId: 'perm-live-expiring',
        sessionId: 's2',
        expiresAt: Date.now() + 250,
      };
      await render('s2');
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(allowButton().disabled).toBe(false);
      expect(
        [...card().querySelectorAll('[role="status"]')].some((node) =>
          node.textContent?.includes('Expired'),
        ),
      ).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(allowButton().disabled).toBe(true);
      expect(
        [...card().querySelectorAll('[role="status"]')].some((node) =>
          node.textContent?.includes('Expired'),
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a question without approval buttons and retains its answers until confirmed', async () => {
    vi.stubGlobal('crypto', webcrypto);
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        phase: 'agent_running',
        capabilities: { canSend: false, canCancel: true, actions: true },
      }),
    );
    const question = { ...pendingQuestion(), sessionId: 's1' };
    const respond = vi
      .fn()
      .mockRejectedValueOnce(new Error('unconfirmed'))
      .mockImplementation(async (_action, _response, command) => {
        command.onAccepted({ operationId: 'question-op', sessionId: 's1' });
        await flush();
        throw new Error('unconfirmed');
      });
    const confirmResponse = vi.fn(async (sessionId, operationId, command) => {
      command.onAccepted({ sessionId, operationId });
      command.onSettlement({ sessionId, operationId, status: 'completed' });
    });
    const listPending = vi.fn().mockResolvedValue([question]);
    provider = {
      ...provider,
      actions: { listPending, respond, confirmResponse },
    };
    await render('s1');
    await act(async () => flush());
    const card = container.querySelector('[data-testid="managed-approval"]')!;
    expect(
      container.querySelector('[data-testid="chat-surface"]'),
    ).not.toBeNull();
    expect(mocks.client.getSession).toHaveBeenCalledTimes(1);
    expect(mocks.client.subscribeEvents).toHaveBeenCalledTimes(1);
    expect(listPending).toHaveBeenCalledTimes(1);
    expect(card.querySelector('[role="alertdialog"]')).toBeNull();
    expect(card.querySelector('[data-web-shell-ask-panel]')).not.toBeNull();
    expect(card.querySelector('form')).toBeNull();
    expect(card.textContent).not.toContain('Yes, allow once');
    expect(card.textContent).not.toContain('Tool arguments are unavailable');
    expect(
      Array.from(card.querySelectorAll('button')).find(
        (button) => button.textContent === 'Ignore',
      ),
    ).toBeUndefined();
    const askOptions = () =>
      card.querySelectorAll<HTMLButtonElement>('[data-web-shell-ask-option]');
    const nextQuestion = () =>
      Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent === 'next',
      )!;
    const submitButton = () =>
      card.querySelector<HTMLButtonElement>(
        '[aria-keyshortcuts="Control+Enter Meta+Enter"]',
      )!;
    const fillCustom = async (value: string) => {
      await act(async () => {
        askOptions()[2]!.click();
      });
      const input = card.querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await fillCustom('Custom answer 0');
    await act(async () => {
      nextQuestion().click();
    });
    await fillCustom('Custom answer 1');
    await act(async () => {
      submitButton().click();
      await flush();
    });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    await act(async () => flush());
    expect(
      card.querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )?.value,
    ).toBe('Custom answer 1');
    expect(container.textContent).toContain('Retry the same answers');
    await act(async () => {
      submitButton().click();
      await flush();
    });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
    await act(async () => flush());
    expect(respond.mock.calls[0][0]).toEqual(respond.mock.calls[1][0]);
    expect(respond.mock.calls[0][1]).toEqual(respond.mock.calls[1][1]);
    expect({
      clientId: respond.mock.calls[0][2]?.clientId,
      idempotencyKey: respond.mock.calls[0][2]?.idempotencyKey,
    }).toEqual({
      clientId: respond.mock.calls[1][2]?.clientId,
      idempotencyKey: respond.mock.calls[1][2]?.idempotencyKey,
    });
    expect(respond.mock.calls[0][1]).toEqual({
      kind: 'question',
      answers: [
        { questionId: 'q1', text: 'Custom answer 0' },
        { questionId: 'q2', text: 'Custom answer 1' },
      ],
    });
    await act(async () => {
      submitButton().click();
      await flush();
    });
    expect(confirmResponse).toHaveBeenCalledWith(
      's1',
      'question-op',
      expect.anything(),
    );
    expect(respond).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).toBeNull();
  });

  it('lists root and child requests and preserves each draft while answering any child', async () => {
    vi.stubGlobal('crypto', webcrypto);
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        phase: 'agent_running',
        capabilities: {
          canSend: false,
          canCancel: true,
          actions: true,
          childAgents: true,
        },
      }),
    );
    const first = {
      ...pendingQuestion(),
      sessionId: 'child-a',
      createdAt: 1,
    };
    const second = { ...first, sessionId: 'child-b', createdAt: 2 };
    const permission = { ...pendingAction, createdAt: 3 };
    const listPending = vi.fn().mockResolvedValue([permission, second, first]);
    const respond = vi.fn().mockResolvedValue(undefined);
    provider = { ...provider, actions: { listPending, respond } };
    await render('s1');
    await act(async () => flush());
    const card = () =>
      container.querySelector('[data-testid="managed-approval"]')!;
    const selector = () =>
      card().querySelector('[aria-label="Pending requests"]')!;
    const askOptions = () =>
      card().querySelectorAll<HTMLButtonElement>('[data-web-shell-ask-option]');
    const nextQuestion = () =>
      Array.from(card().querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent === 'next',
      )!;
    const submitButton = () =>
      card().querySelector<HTMLButtonElement>(
        '[aria-keyshortcuts="Control+Enter Meta+Enter"]',
      )!;
    const choose = async (text: string) => {
      await act(async () => {
        [...selector().querySelectorAll('button')]
          .find((button) => button.textContent?.includes(text))!
          .click();
      });
    };
    const fillCustom = async (text: string) => {
      await act(async () => {
        askOptions()[2]!.click();
      });
      const input = card().querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    expect(listPending).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ includeChildren: true }),
    );
    expect(selector().querySelectorAll('button')).toHaveLength(3);
    expect(selector().textContent).toContain('This session · Permission');
    expect(selector().textContent).toContain('Expires');
    expect(
      selector().querySelector('[aria-pressed="true"]')?.textContent,
    ).toContain('child-a');
    await fillCustom('Keep child A\nline 2');
    await choose('child-b');
    expect(askOptions()[2]!.textContent).toBe('Other answer');
    await fillCustom('Child B answer');
    await act(async () => {
      nextQuestion().click();
    });
    await fillCustom('Child B details');
    await choose('This session');
    expect(card().querySelector('[role="alertdialog"]')).not.toBeNull();
    await choose('child-a');
    expect(askOptions()[2]!.textContent).toBe('Keep child A\nline 2');
    await act(async () => {
      askOptions()[2]!.click();
    });
    expect(
      card().querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )?.value,
    ).toBe('Keep child A\nline 2');
    await choose('child-b');
    expect(askOptions()[2]!.textContent).toBe('Child B answer');
    await act(async () => {
      submitButton().click();
      await flush();
    });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    await act(async () => flush());
    expect(respond).toHaveBeenCalledWith(
      second,
      {
        kind: 'question',
        answers: [
          { questionId: 'q1', text: 'Child B answer' },
          { questionId: 'q2', text: 'Child B details' },
        ],
      },
      expect.objectContaining({
        idempotencyKey: expect.stringMatching(/^question:/),
      }),
    );
    expect(selector().querySelectorAll('button')).toHaveLength(2);
    expect(
      selector().querySelector('[aria-pressed="true"]')?.textContent,
    ).toContain('child-a');
    expect(askOptions()[2]!.textContent).toBe('Keep child A\nline 2');
  });

  it('preserves option order, untrimmed text, draft across cloned refreshes, 32 KiB guard, duplicate-submit fencing, and live expiry on shared AskUserQuestion', async () => {
    vi.stubGlobal('crypto', webcrypto);
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        phase: 'agent_running',
        capabilities: { canSend: false, canCancel: true, actions: true },
      }),
    );
    let triggerActionUpdate!: () => void;
    const actionUpdated = new Promise<void>((resolve) => {
      triggerActionUpdate = resolve;
    });
    mocks.client.subscribeEvents.mockImplementation(async function* (
      id: string,
      opts: { signal: AbortSignal },
    ) {
      if (id === 's1') {
        await actionUpdated;
        if (opts.signal.aborted) return;
        yield event(4, 'Streamed message delta');
        yield {
          id: 5,
          at: 5,
          type: 'action_updated',
          sessionId: 's1',
          data: {},
        };
      }
      await new Promise<void>((resolve) => {
        if (opts.signal.aborted) resolve();
        else
          opts.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
      });
    });
    let currentQuestion = { ...pendingQuestion(), sessionId: 's1' };
    let resolveRespond!: () => void;
    const respond = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveRespond = resolve;
        }),
    );
    const listPending = vi.fn().mockImplementation(async () => [
      {
        ...currentQuestion,
        questions: structuredClone(currentQuestion.questions),
      },
    ]);
    provider = { ...provider, actions: { listPending, respond } };
    await render('s1');
    await act(async () => flush());
    const card = () =>
      container.querySelector('[data-testid="managed-approval"]')!;
    const askOptions = () =>
      card().querySelectorAll<HTMLButtonElement>('[data-web-shell-ask-option]');
    const nextQuestion = () =>
      Array.from(card().querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent === 'next',
      )!;
    const prevQuestion = () =>
      Array.from(card().querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent === 'previous',
      )!;
    const submitButton = () =>
      card().querySelector<HTMLButtonElement>(
        '[aria-keyshortcuts="Control+Enter Meta+Enter"]',
      )!;
    const fillCustom = async (value: string) => {
      await act(async () => {
        askOptions()[2]!.click();
      });
      const input = card().querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )!;
      expect(input.maxLength).toBe(8192);
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    // 32 KiB UTF-8 byte cap disables Submit while keeping input editable.
    await fillCustom('界'.repeat(8192));
    await act(async () => nextQuestion().click());
    await fillCustom('界'.repeat(8192));
    expect(card().querySelector('[role="alert"]')?.textContent).toContain(
      '32 KiB',
    );
    expect(submitButton().disabled).toBe(true);
    expect(
      card().querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )!.disabled,
    ).toBe(false);

    // Replace with valid multi-select (clicked in reverse order) + untrimmed multi-line text.
    await act(async () => {
      askOptions()[1]!.click();
      askOptions()[0]!.click();
    });
    const q2Input = card().querySelector<HTMLTextAreaElement>(
      '[data-web-shell-ask-panel] textarea',
    );
    if (q2Input) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!.call(q2Input, '  also: review\npublish  ');
        q2Input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    } else {
      await fillCustom('  also: review\npublish  ');
    }
    // Streaming message delta + sliding expiresAt + cloned questions refresh while on Q2
    // must NOT reset step or draft.
    const readsBefore = listPending.mock.calls.length;
    currentQuestion = {
      ...currentQuestion,
      expiresAt: currentQuestion.expiresAt + 120_000,
    };
    await act(async () => {
      triggerActionUpdate();
      await flush();
    });
    await vi.waitFor(() =>
      expect(listPending.mock.calls.length).toBeGreaterThan(readsBefore),
    );
    await act(async () => flush());
    expect(
      mocks.messageListProps?.messages.some((message) =>
        message.content.includes('Streamed message delta'),
      ),
    ).toBe(true);
    expect(card().textContent).toContain('2/2 questions');
    expect(
      card().querySelector<HTMLTextAreaElement>(
        '[data-web-shell-ask-panel] textarea',
      )?.value ?? askOptions()[2]?.textContent,
    ).toBe('  also: review\npublish  ');
    await act(async () => prevQuestion().click());
    // Selecting duplicate-label option 1 on Q1 clears custom text.
    await act(async () => askOptions()[1]!.click());
    expect(card().querySelector('[role="alert"]')).toBeNull();
    expect(submitButton().disabled).toBe(false);

    // Trigger duplicate submit while in flight: fenced to 1 call, canonicalized option order.
    await act(async () => {
      submitButton().click();
      submitButton().click();
      await flush();
    });
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(submitButton().disabled).toBe(true);
    expect(respond.mock.calls[0][1]).toEqual({
      kind: 'question',
      answers: [
        { questionId: 'q1', optionIds: ['q1o2'] },
        {
          questionId: 'q2',
          optionIds: ['q2o1', 'q2o2'],
          text: '  also: review\npublish  ',
        },
      ],
    });
    await act(async () => {
      resolveRespond();
      await flush();
    });

    // Expired question shows role="status" expired notice and disables controls.
    currentQuestion = {
      ...pendingQuestion(),
      actionId: 'expired-q',
      sessionId: 's2',
      expiresAt: Date.now() - 1,
    };
    respond.mockClear();
    await render('s2');
    await act(async () => flush());
    expect(card().querySelector('[role="status"]')?.textContent).toContain(
      'expired',
    );
    expect(submitButton().disabled).toBe(true);
    expect(askOptions()[0]!.disabled).toBe(true);
    await act(async () => {
      submitButton().click();
      await flush();
    });
    expect(respond).not.toHaveBeenCalled();

    // Live expiry timer flips an open question to expired without a reload;
    // submit-time clock check also blocks submission if wall clock passes expiresAt
    // before the timer fires.
    vi.useFakeTimers();
    try {
      const baseNow = Date.now();
      currentQuestion = {
        ...pendingQuestion(),
        actionId: 'clock-jump-q',
        sessionId: 's3',
        expiresAt: baseNow + 60_000,
      };
      await render('s3');
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => nextQuestion().click());
      await act(async () => askOptions()[0]!.click());
      expect(submitButton().disabled).toBe(false);
      const nowSpy = vi
        .spyOn(Date, 'now')
        .mockReturnValue(currentQuestion.expiresAt + 1);
      await act(async () => {
        submitButton().click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(respond).not.toHaveBeenCalled();
      nowSpy.mockRestore();

      currentQuestion = {
        ...pendingQuestion(),
        actionId: 'live-expiring-q',
        sessionId: 's4',
        expiresAt: Date.now() + 250,
      };
      await render('s4');
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(card().querySelector('[role="status"]')).toBeNull();
      expect(askOptions()[0]!.disabled).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(card().querySelector('[role="status"]')?.textContent).toContain(
        'expired',
      );
      expect(askOptions()[0]!.disabled).toBe(true);
      expect(submitButton().disabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['write_file', { file_path: 'notes.md', content: 'approval-write-body' }],
    [
      'edit',
      {
        file_path: 'notes.md',
        old_string: 'approval-old-body',
        new_string: 'approval-new-body',
      },
    ],
  ])(
    'shows available %s arguments inside the approval card',
    async (toolName, input) => {
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          capabilities: { canSend: false, canCancel: false, actions: true },
        }),
      );
      mocks.client.getTranscript.mockResolvedValue({
        events: [
          {
            ...event(1, ''),
            type: 'tool_requested',
            data: { itemId: 'item-1', toolCallId: 'call-1', toolName, input },
          },
        ],
        lastEventId: 1,
      });
      provider = {
        ...provider,
        actions: {
          listPending: vi
            .fn()
            .mockResolvedValue([{ ...pendingAction, toolName }]),
          respond: vi.fn(),
        },
      };

      await render('s1');
      const card = container.querySelector('[data-testid="managed-approval"]')!;
      const shownInput = card.querySelector('pre')?.textContent ?? '';
      for (const value of Object.values(input)) {
        expect(shownInput).toContain(value);
      }
      expect(card.textContent).not.toContain('Tool arguments are unavailable');
      // Without the caveat there is no extra description to point at, and no
      // ARIA IDREF is left dangling.
      const describedBy =
        card
          .querySelector('[role="alertdialog"]')!
          .getAttribute('aria-describedby') ?? '';
      const referenced = describedBy.split(' ').filter(Boolean);
      expect(referenced.length).toBeGreaterThan(0);
      for (const id of referenced) {
        expect(document.getElementById(id)).not.toBeNull();
      }
    },
  );

  it.each([
    ['en', false, 'Input preview: 9000 bytes.'],
    ['en', true, 'Input preview truncated. Full input: 9000 bytes.'],
    ['zh-CN', false, '输入预览：9000 字节。'],
    ['zh-CN', true, '输入预览已截断，完整输入共 9000 字节。'],
  ] as const)(
    'shows a literal Action preview and accessible notice (%s, truncated=%s)',
    async (language, truncated, notice) => {
      // Leading space: the card must not trim the preview it renders.
      const text = ' {"toolName":"run_shell_command","input":{"command":"<b>😀';
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          capabilities: { canSend: false, canCancel: false, actions: true },
        }),
      );
      provider = {
        ...provider,
        actions: {
          listPending: vi.fn().mockResolvedValue([
            {
              ...pendingAction,
              toolName: 'run_shell_command',
              inputPreview: { text, truncated, byteLength: 9000 },
            },
          ]),
          respond: vi.fn(),
        },
      };
      await render('s1', language);
      const card = container.querySelector('[data-testid="managed-approval"]')!;
      expect(card.querySelector('pre')?.textContent).toBe(text);
      expect(card.querySelector('pre b')).toBeNull();
      expect(card.textContent).toContain(notice);
      expect(card.textContent).not.toContain('Tool arguments are unavailable');
      const status = card.querySelector('p[role="status"]')!;
      expect(status.textContent).toBe(notice);
      expect(
        card
          .querySelector('[role="alertdialog"]')!
          .getAttribute('aria-describedby')
          ?.split(' '),
      ).toContain(status.id);
      expect(document.getElementById(status.id)).toBe(status);
    },
  );

  it('offers a direct retry when pending approvals could not be loaded', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    const listPending = vi
      .fn()
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(503, 'unavailable', 'Busy'),
      )
      .mockResolvedValue([pendingAction]);
    const respond = vi.fn();
    provider = { ...provider, actions: { listPending, respond } };
    await render('s1');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Pending requests could not be loaded',
    );
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).toBeNull();
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Retry loading requests',
    );
    expect(retry).toBeDefined();
    await act(async () => {
      retry!.click();
      await flush();
    });
    expect(listPending).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(respond).not.toHaveBeenCalled();
  });

  it('names a failed background re-read as a refresh while the loaded card stays', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    mocks.client.getTranscript.mockResolvedValue({
      events: [event(1, 'Persisted answer')],
      lastEventId: 1,
    });
    // The transcript reports an approval change, which re-reads the list. The
    // report is held back until the first read has landed, so the re-read is
    // what is being observed rather than the initial load.
    let report: (() => void) | undefined;
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      await new Promise<void>((resolve) => (report = resolve));
      yield {
        ...event(2, ''),
        type: 'action_updated',
        data: { actionId: 'tool_approval_1', state: 'requested' },
      };
    });
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pendingAction])
      // A Session deleted while the tab is open: the re-read can never succeed.
      .mockRejectedValue(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      );
    provider = { ...provider, actions: { listPending, respond: vi.fn() } };

    await render('s1');
    await act(async () => flush());
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(listPending).toHaveBeenCalledTimes(1);

    await act(async () => {
      report?.();
      await flush();
    });
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(2));
    // The approvals were loaded and one is on screen; only the refresh failed.
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();
    const alert = container.querySelector('[role="alert"]')?.textContent ?? '';
    expect(alert).toContain('Pending requests could not be refreshed');
    expect(alert).not.toContain('could not be loaded');
  });

  it('explains that a reader cannot answer a role-based approval', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    const respond = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(403, 'action_forbidden', 'Forbidden'),
      );
    provider = {
      ...provider,
      actions: {
        listPending: vi.fn().mockResolvedValue([pendingAction]),
        respond,
      },
    };
    await render('s1');
    const allow = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Yes, allow once'),
      ) as HTMLButtonElement;
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Only the Session's owner or a Workspace operator can answer this approval.",
    );
    // The refusal is final for this viewer, so the card stops offering the
    // answer instead of sending one 403 per click.
    expect(allow().disabled).toBe(true);
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it('re-probes a role-based refusal through the check-again affordance', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    const respond = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(403, 'action_forbidden', 'Forbidden'),
      );
    provider = {
      ...provider,
      actions: {
        listPending: vi.fn().mockResolvedValue([pendingAction]),
        respond,
      },
    };
    await render('s1');
    const allow = () =>
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Yes, allow once'),
      ) as HTMLButtonElement;
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(allow().disabled).toBe(true);
    const alert = container.querySelector('[role="alert"]') as HTMLElement;
    expect(alert?.textContent).toContain(
      "Only the Session's owner or a Workspace operator can answer this approval.",
    );
    // The latched refusal got its own re-probe affordance, rendered with no
    // `loadError` in play, so a grant raised while the page is open can stick.
    const again = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('Retry loading requests'),
    ) as HTMLButtonElement;
    expect(again).toBeTruthy();
    await act(async () => {
      again.click();
      await flush();
    });
    expect(allow().disabled).toBe(false);
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it('keeps the next approval of the same Session unanswerable after a role-based refusal', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    const second = {
      ...pendingAction,
      actionId: 'tool_approval_2',
      functionCallId: 'call-2',
    };
    // A transcript report of an approval change is what re-reads the list;
    // hold it back until the first read has landed.
    let report: (() => void) | undefined;
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      await new Promise<void>((resolve) => (report = resolve));
      yield {
        ...event(3, ''),
        type: 'action_updated',
        data: { actionId: 'tool_approval_2', state: 'requested' },
      };
    });
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pendingAction])
      .mockResolvedValue([second]);
    const respond = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(403, 'action_forbidden', 'Forbidden'),
      );
    provider = { ...provider, actions: { listPending, respond } };

    await render('s1');
    await act(async () => flush());
    expect(listPending).toHaveBeenCalledTimes(1);
    const allow = () =>
      Array.from(
        container.querySelectorAll('[data-testid="managed-approval"] button'),
      ).find((button) =>
        button.textContent?.includes('Yes, allow once'),
      ) as HTMLButtonElement;
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Only the Session's owner or a Workspace operator can answer this approval.",
    );
    expect(allow().disabled).toBe(true);

    // The refused Action left and the next one arrived: the refusal is a fact
    // about the viewer and the Session, so the new card is just as dead
    // instead of offering one more guaranteed 403.
    await act(async () => {
      report?.();
      await flush();
    });
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(2));
    expect(
      container.querySelector('[data-testid="message-list-pending-approval"]')
        ?.textContent,
    ).toContain('tool_approval_2');
    expect(allow().disabled).toBe(true);
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(respond).toHaveBeenCalledTimes(1);
    // The per-Action alert left with the Action it described, but a dead card
    // with no stated reason is indistinguishable from a stuck one — and the
    // disabled options also drop out of sequential focus navigation — so the
    // latch keeps the reason on screen. It is a status line, not a second
    // alert, because it restates what the viewer was already told.
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      Array.from(container.querySelectorAll('[role="status"]')).map(
        (node) => node.textContent,
      ),
    ).toContain(
      "Only the Session's owner or a Workspace operator can answer this approval.",
    );
    // On screen is not enough: the reason is a sibling of the dialog, and a
    // polite region that mounts with its text already in place announces
    // nothing, so the dialog's own description is what carries the cause to a
    // screen-reader user. Widening it must not drop the arguments caveat.
    const card = container.querySelector('[data-testid="managed-approval"]')!;
    const described = (
      card
        .querySelector('[role="alertdialog"]')!
        .getAttribute('aria-describedby') ?? ''
    )
      .split(' ')
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' | ');
    expect(described).toContain(
      "Only the Session's owner or a Workspace operator can answer this approval.",
    );
    expect(described).toContain('Tool arguments are unavailable');
  });

  it('stops explaining a role-based refusal once the Session has no approval left', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    // A transcript report of an approval change is what re-reads the list;
    // hold it back until the first read has landed.
    let report: (() => void) | undefined;
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      await new Promise<void>((resolve) => (report = resolve));
      yield {
        ...event(3, ''),
        type: 'action_updated',
        data: { actionId: 'tool_approval_1', state: 'resolved' },
      };
    });
    const listPending = vi
      .fn()
      .mockResolvedValueOnce([pendingAction])
      .mockResolvedValue([]);
    const respond = vi
      .fn()
      .mockRejectedValue(
        new JavaManagedAgentHttpError(403, 'action_forbidden', 'Forbidden'),
      );
    provider = { ...provider, actions: { listPending, respond } };
    const refusal =
      "Only the Session's owner or a Workspace operator can answer this approval.";

    await render('s1');
    await act(async () => flush());
    const allow = () =>
      Array.from(
        container.querySelectorAll('[data-testid="managed-approval"] button'),
      ).find((button) =>
        button.textContent?.includes('Yes, allow once'),
      ) as HTMLButtonElement;
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(container.textContent).toContain(refusal);

    // The refused Action leaves and nothing replaces it. The latch outlives it,
    // but the reason describes a card, so it leaves with the last one instead
    // of explaining an approval that is not on screen.
    await act(async () => {
      report?.();
      await flush();
    });
    await vi.waitFor(() => expect(listPending).toHaveBeenCalledTimes(2));
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain(refusal);
  });

  it('keeps a coded but retryable answer failure answerable', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false, actions: true },
      }),
    );
    // Every HTTP failure the Managed client builds carries a string code, so
    // carrying a code is not what marks a refusal final: only the
    // role-based refusal is.
    const respond = vi
      .fn()
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(503, 'unavailable', 'Busy'),
      )
      .mockResolvedValue(undefined);
    provider = {
      ...provider,
      actions: {
        listPending: vi.fn().mockResolvedValue([pendingAction]),
        respond,
      },
    };
    await render('s1');
    const allow = () =>
      Array.from(
        container.querySelectorAll('[data-testid="managed-approval"] button'),
      ).find((button) =>
        button.textContent?.includes('Yes, allow once'),
      ) as HTMLButtonElement;
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'The approval answer could not be confirmed. Retry the same option or refresh to check its status.',
    );
    expect(allow().disabled).toBe(false);
    await act(async () => {
      allow().click();
      await flush();
    });
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it('does not read approvals for a Session without the actions capability', async () => {
    const listPending = vi.fn().mockResolvedValue([]);
    provider = {
      ...provider,
      actions: { listPending, respond: vi.fn() },
    };

    await render('s1');

    expect(listPending).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).toBeNull();
  });

  it('gates result transport on the server capability and can discover output without its event', async () => {
    const listArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: false } }],
      nextCursor: null,
      hasMore: false,
    });
    provider = {
      ...provider,
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts,
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: false } }),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    await render('s1');
    expect(
      [...container.querySelectorAll('button')].some(
        (node) => node.textContent === 'Outputs',
      ),
    ).toBe(false);
    expect(listArtifacts).not.toHaveBeenCalled();
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: true, canCancel: false, artifacts: true },
      }),
    );
    await render(undefined);
    await render('s1');
    const button = [...container.querySelectorAll('button')].find(
      (node) => node.textContent === 'Outputs',
    );
    expect(button).toBeTruthy();
    await act(async () => {
      button!.click();
      await flush();
    });
    expect(listArtifacts).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ limit: 50, signal: expect.any(AbortSignal) }),
    );
    expect(provider.toolResults!.readRange).not.toHaveBeenCalled();
  });

  it('opens the workspace artifact library from the workspace group header', async () => {
    const listWorkspaceArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: false } }],
      nextCursor: null,
      hasMore: false,
    });
    const bound = summary('s1', {
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      capabilities: { canSend: true, canCancel: false, artifacts: true },
    });
    mocks.client.getSession.mockResolvedValue(bound);
    mocks.client.listSessions.mockResolvedValue({ sessions: [bound] });
    provider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
          artifactLibrary: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      workspaceArtifacts: { listArtifacts: listWorkspaceArtifacts },
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts: vi.fn(),
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: false } }),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    const slot = document.createElement('aside');
    container.appendChild(slot);
    await render('s1', 'en', provider, slot);
    const entry = slot.querySelector<HTMLButtonElement>(
      'button[aria-label="Artifact library: Project"]',
    );
    expect(entry).toBeTruthy();
    expect(listWorkspaceArtifacts).not.toHaveBeenCalled();
    await act(async () => {
      entry!.click();
      await flush();
    });
    expect(listWorkspaceArtifacts).toHaveBeenCalledWith(
      'ws-a',
      expect.objectContaining({ limit: 50, signal: expect.any(AbortSignal) }),
    );
    expect(document.body.textContent).toContain('Artifact library · Project');
    const close = [...document.body.querySelectorAll('button')].find(
      (node) => node.textContent === 'Close',
    );
    expect(close).toBeTruthy();
    await act(async () => {
      close!.click();
      await flush();
    });
    expect(document.body.textContent).not.toContain(
      'Artifact library · Project',
    );
  });

  it('hides the artifact library entry while the page is not interactive', async () => {
    const listWorkspaceArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: false } }],
      nextCursor: null,
      hasMore: false,
    });
    const bound = summary('s1', {
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      capabilities: { canSend: true, canCancel: false, artifacts: true },
    });
    mocks.client.getSession.mockResolvedValue(bound);
    mocks.client.listSessions.mockResolvedValue({ sessions: [bound] });
    provider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
          artifactLibrary: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      workspaceArtifacts: { listArtifacts: listWorkspaceArtifacts },
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts: vi.fn(),
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: false } }),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    const slot = document.createElement('aside');
    container.appendChild(slot);
    await render('s1', 'en', provider, slot, false);
    expect(
      slot.querySelector('button[aria-label="Artifact library: Project"]'),
    ).toBeNull();
    expect(listWorkspaceArtifacts).not.toHaveBeenCalled();
    await render('s1', 'en', provider, slot, true);
    expect(document.body.textContent).not.toContain(
      'Artifact library · Project',
    );
    const entry = slot.querySelector<HTMLButtonElement>(
      'button[aria-label="Artifact library: Project"]',
    );
    expect(entry).toBeTruthy();
    await act(async () => {
      entry!.click();
      await flush();
    });
    expect(document.body.textContent).toContain('Artifact library · Project');
  });

  it('keeps the workspace library open across session selection', async () => {
    const listWorkspaceArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: false } }],
      nextCursor: null,
      hasMore: false,
    });
    const bound = (id: string) =>
      summary(id, {
        workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
        capabilities: { canSend: true, canCancel: false, artifacts: true },
      });
    mocks.client.getSession.mockResolvedValue(bound('s1'));
    mocks.client.listSessions.mockResolvedValue({
      sessions: [bound('s1'), bound('s2')],
    });
    provider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
          artifactLibrary: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      workspaceArtifacts: { listArtifacts: listWorkspaceArtifacts },
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts: vi.fn(),
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: false } }),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    const slot = document.createElement('aside');
    container.appendChild(slot);
    await render('s1', 'en', provider, slot);
    const entry = slot.querySelector<HTMLButtonElement>(
      'button[aria-label="Artifact library: Project"]',
    );
    await act(async () => {
      entry!.click();
      await flush();
    });
    expect(document.body.textContent).toContain('Artifact library · Project');
    expect(listWorkspaceArtifacts).toHaveBeenCalledTimes(1);
    const sessionRow = slot.querySelector<HTMLElement>(
      '[data-managed-session-id="s2"]',
    );
    expect(sessionRow).toBeTruthy();
    await act(async () => {
      sessionRow!.click();
      await flush();
    });
    expect(onSelect).toHaveBeenCalledWith('s2', 'ws-a');
    // Feed the selection back into the page: the content is keyed by
    // provider identity alone, so this re-render changes sessionId without
    // remounting — only a sessionId-sensitive clear would close the dialog.
    mocks.client.getSession.mockImplementation(async (id: string) =>
      id === 's2' ? bound('s2') : bound('s1'),
    );
    await render('s2', 'en', provider, slot);
    expect(document.body.textContent).toContain('Artifact library · Project');
    expect(listWorkspaceArtifacts).toHaveBeenCalledTimes(1);
  });

  it('clears the workspace library when the provider identity changes', async () => {
    const listWorkspaceArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: false } }],
      nextCursor: null,
      hasMore: false,
    });
    const bound = summary('s1', {
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
      capabilities: { canSend: true, canCancel: false, artifacts: true },
    });
    mocks.client.getSession.mockResolvedValue(bound);
    mocks.client.listSessions.mockResolvedValue({ sessions: [bound] });
    provider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
          artifactLibrary: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      workspaceArtifacts: { listArtifacts: listWorkspaceArtifacts },
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts: vi.fn(),
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: false } }),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    const slot = document.createElement('aside');
    container.appendChild(slot);
    await render('s1', 'en', provider, slot);
    const entry = slot.querySelector<HTMLButtonElement>(
      'button[aria-label="Artifact library: Project"]',
    );
    await act(async () => {
      entry!.click();
      await flush();
    });
    expect(document.body.textContent).toContain('Artifact library · Project');
    // A fresh provider object with the SAME storageKey: the content key does
    // not remount, so only the [provider] effect can clear the dialog.
    const otherProvider = { ...provider };
    await render('s1', 'en', otherProvider, slot);
    expect(document.body.textContent).not.toContain(
      'Artifact library · Project',
    );
  });

  it('resolves library row titles beyond the loaded session list', async () => {
    const listWorkspaceArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: false } }],
      nextCursor: null,
      hasMore: false,
    });
    // The artifact fixture belongs to session-1, which only the archived
    // list knows: the active list is empty and no session is open, so the
    // page list alone would fall back to the shortened id.
    const archived = summary('session-1', {
      lifecycleStatus: 'archived',
      workspace: { workspaceId: 'ws-a', cwdRelative: '.' },
    });
    mocks.client.listSessions.mockImplementation(
      async (options: { archiveState?: string }) => ({
        sessions: options.archiveState === 'archived' ? [archived] : [],
      }),
    );
    provider = {
      ...provider,
      lifecycle: { submit: vi.fn(), unarchive: vi.fn(), query: vi.fn() },
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-a',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ],
          supported: true,
          artifactLibrary: true,
        }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
      workspaceArtifacts: { listArtifacts: listWorkspaceArtifacts },
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts: vi.fn(),
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: false } }),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    const slot = document.createElement('aside');
    container.appendChild(slot);
    const archiveSlot = document.createElement('aside');
    container.appendChild(archiveSlot);
    await render(undefined, 'en', provider, slot, true, {
      archivedNavigationTarget: archiveSlot,
    });
    expect(archiveSlot.textContent).toContain('Task session-1');
    const entry = slot.querySelector<HTMLButtonElement>(
      'button[aria-label="Artifact library: Project"]',
    );
    await act(async () => {
      entry!.click();
      await flush();
    });
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Artifact library · Project');
    const row = dialog?.querySelector('button[aria-pressed]');
    expect(row?.textContent).toContain('Task session-1');
    expect(row?.textContent).not.toContain('Session session-');
  });

  it('uses an explicit Java provider without daemon Managed capabilities', async () => {
    const listSessions = vi.fn().mockResolvedValue({
      sessions: [summary('java-session')],
    });
    const provider: ManagedAgentProvider = {
      storageKey: 'https://java.example/agent',
      canCancel: true,
      listSessions,
      getSession: vi.fn(),
      getTranscript: vi.fn(),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      async *subscribeEvents() {
        yield* [];
      },
    };

    await render(undefined, 'en', provider);

    expect(container.textContent).toContain('Task java-session');
    expect(listSessions.mock.calls[0][0]).not.toHaveProperty('workspaceCwd');
    expect(mocks.useWorkspace).not.toHaveBeenCalled();
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
  });

  it('shows an existing empty bound Session without execution controls', async () => {
    const bound = summary('bound', {
      activeTurnId: undefined,
      phase: 'created',
      runtimeReady: false,
      runtimeState: 'unknown',
      workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
      capabilities: { canSend: false, canCancel: false },
    });
    mocks.client.getSession.mockResolvedValue(bound);
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    await render('bound');
    expect(
      container.querySelector('[data-managed-workspace-binding]')?.textContent,
    ).toContain('ws-a');
    expect(
      container.querySelector('[data-managed-workspace-binding]')?.textContent,
    ).toContain('services/api');
    expect(
      container.querySelector('[data-managed-workspace-binding]')?.textContent,
    ).toContain('You cannot send messages in this Session');
    expect(container.querySelector('[data-managed-progress]')).toBeNull();
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.textContent).not.toContain('Preparing environment');
  });

  it('omits the bound Workspace metadata row in the home layout', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('bound', {
        workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
      }),
    );
    const target = document.createElement('div');
    document.body.appendChild(target);
    try {
      await render('bound', 'en', provider, target);
      expect(
        container.querySelector('[data-managed-workspace-binding]'),
      ).toBeNull();
    } finally {
      target.remove();
    }
  });

  it('keeps the labeled Workspace lines in the standalone layout', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('bound', {
        workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
      }),
    );
    await render('bound');
    const binding = container.querySelector('[data-managed-workspace-binding]');
    expect(binding?.textContent).toContain('Bound Workspace');
    expect(binding?.textContent).toContain('Relative directory');
    expect(binding?.textContent).toContain('ws-a');
    expect(binding?.textContent).toContain('services/api');
    expect(binding?.querySelector('summary')).toBeNull();
  });

  it('lets the creator send a later Turn to a bound Session', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('bound', {
        activeTurnId: undefined,
        workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
        capabilities: { canSend: true, canCancel: false, workspaceTurns: true },
      }),
    );
    mocks.client.submitPrompt.mockResolvedValue({
      sessionId: 'bound',
      turnId: 'p2',
    });
    await render('bound');

    expect(
      container.querySelector('[data-managed-workspace-binding]')?.textContent,
    ).toContain('ws-a');
    expect(
      container.querySelector('[data-managed-workspace-binding]')?.textContent,
    ).not.toContain('You cannot send messages in this Session');
    expect(container.querySelector('textarea')).not.toBeNull();
    await input('Run it again');
    await click('Send');

    expect(mocks.client.submitPrompt).toHaveBeenCalledWith(
      'bound',
      { text: 'Run it again' },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
  });

  it.each([true, false])(
    'lets the creator cancel a running bound Turn when workspaceTurns is %s',
    async (workspaceTurns) => {
      mocks.client.getSession.mockResolvedValue(
        summary('bound', {
          phase: 'tool_running',
          workspace: { workspaceId: 'ws-a', cwdRelative: 'services/api' },
          capabilities: {
            canSend: false,
            canCancel: true,
            ...(workspaceTurns ? { workspaceTurns: true } : {}),
          },
        }),
      );
      await render('bound');

      // Without workspaceTurns the composer stays hidden, but Cancel does not;
      // with workspaceTurns the standard composer stop button owns cancellation.
      expect(container.querySelector('textarea') !== null).toBe(workspaceTurns);
      await click(workspaceTurns ? 'Stop managed task' : 'Cancel turn');

      expect(mocks.client.cancel).toHaveBeenCalledWith(
        'bound',
        'p1',
        expect.objectContaining({ clientId: expect.any(String) }),
      );
    },
  );

  function messageErrors() {
    expect(mocks.messageListProps).toBeDefined();
    return mocks.messageListProps!.messages.filter(
      (message): message is Extract<Message, { role: 'system' }> =>
        message.role === 'system' && message.variant === 'error',
    );
  }

  function messageErrorTexts() {
    return messageErrors().map((message) => message.content);
  }

  const sendError = (reason: string) => `Failed to send message\n${reason}`;

  async function retryMessage() {
    expect(mocks.messageListProps?.showRetryHint).toBe(true);
    expect(messageErrors().some((message) => message.retryable)).toBe(true);
    expect(mocks.messageListProps?.onRetryClick).toEqual(expect.any(Function));
    await act(async () => {
      mocks.messageListProps!.onRetryClick!();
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

  it('opens durable history without creating or restoring a Runtime and subscribes after its watermark', async () => {
    await render('s1');
    expect(container.textContent).toContain('Persisted answer');
    expect(mocks.client.subscribeEvents).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ lastEventId: 2 }),
    );
    expect(mocks.client.getTranscript).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ limit: 100 }),
    );
    expect(mocks.client.createSession).not.toHaveBeenCalled();
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'shows the standard welcome only for an empty conversation (empty=%s)',
    async (empty) => {
      if (empty)
        mocks.client.getTranscript.mockResolvedValue({
          events: [],
          lastEventId: 0,
        });
      await render('s1');
      expect(container.textContent?.includes('Welcome to')).toBe(empty);
    },
  );

  it('aligns managed composer copy with the host when asked', async () => {
    const observation = {
      modelId: 'actual-model',
      inputTokens: 250,
      contextWindowSize: 1000,
      observedAt: 12,
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        agentId: 'agent-a',
        modelContext: observation,
        approvalMode: 'default',
        capabilities: { canSend: false, canCancel: false },
      }),
    );
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    // Baseline: without the flag the hints render, so the suppression below is
    // what removes them — not an empty fixture.
    await render('s1', 'en', provider, null, true, {}, {});
    const label = container
      .querySelector('textarea')
      ?.getAttribute('aria-label');
    expect(label).toContain('Message the managed agent');
    expect(container.textContent).toContain('model is fixed');
    expect(container.textContent).toContain(
      'does not support changing its approval policy',
    );

    await act(async () => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      {
        alignManagedChatWithHost: true,
      },
    );
    // 与普通会话同一个 placeholder（idle 态默认），不再是 managed 专属文案
    const alignedLabel = container
      .querySelector('textarea')
      ?.getAttribute('aria-label');
    expect(alignedLabel).not.toContain('Message the managed agent');
    expect(alignedLabel).toContain('Type a message');
    // 能力解释文案按宿主口径不渲染（控件仍由 capabilities 静默禁用）
    expect(container.textContent).not.toContain('model is fixed');
    expect(container.textContent).not.toContain(
      'does not support changing its approval policy',
    );
  });

  it('aligns the running-state placeholder and honors host overrides', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { phase: 'running' }),
    );
    // Queue support decides whether a running turn can promise the
    // "processing" copy; without it the page resolves the idle copy instead.
    provider.userMessages = {
      query: vi.fn(async () => ({ paused: false, messages: [] })),
      command: vi.fn(),
    } as never;
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      {
        alignManagedChatWithHost: true,
        composerPlaceholders: {
          idle: 'Ask about this repo',
          processing: 'Working on it…',
        },
      },
    );
    // 宿主 override 优先于默认对齐文案；运行态也走同一解析，不停留在队列提示。
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toBe('Working on it…');

    await act(async () => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      { alignManagedChatWithHost: true },
    );
    // 无 override 的运行态：与普通会话同一个 processing 文案，而不是托管队列提示。
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toContain('Processing. New messages will be queued.');
  });

  it('resolves the host override as processing for a running turn without the queue API', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { phase: 'running' }),
    );
    // No userMessages provider: supported stays false while the turn runs.
    // The override must classify the state exactly like the fallback does.
    provider.userMessages = undefined as never;
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      {
        alignManagedChatWithHost: true,
        composerPlaceholders: {
          idle: 'Ask about this repo',
          processing: 'Working on it…',
        },
      },
    );
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toBe('Working on it…');
  });

  it('does not promise queueing without the queue API when no override is set', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { phase: 'running' }),
    );
    // Without the user-messages API submit() sends a fresh prompt, so the
    // aligned default must not render the queueing copy.
    provider.userMessages = undefined as never;
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      { alignManagedChatWithHost: true },
    );
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toBe('Message the managed agent');
  });

  it('hides the managed session header when the host already shows identity', async () => {
    const target = document.createElement('div');
    // Default: the header row carries the session identity.
    await render('s1', 'en', provider, target);
    expect(container.textContent).toContain('Task s1');
    // Host-provided identity: no second header row.
    await render(
      's1',
      'en',
      provider,
      target,
      true,
      {},
      {
        showManagedSessionHeader: false,
      },
    );
    expect(container.textContent).not.toContain('Task s1');
    // Hiding the identity must not unmount the header itself: its action
    // cluster and panel toggles are the only surfaces that carry them.
    const header = container.querySelector(
      '[data-testid="chat-context-header"]',
    );
    expect(header).not.toBeNull();
    // The option hides all three identity surfaces, not only the title:
    // the workspace icon and the phase badge go with it.
    expect(
      header?.querySelector('[data-testid="chat-header-workspace"]'),
    ).toBeNull();
    expect(header?.textContent).not.toContain('Completed');
  });

  it('keeps managed copy by default so the standalone page is unchanged', async () => {
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    await render('s1', 'en', provider, null, true, {}, {});
    // placeholder 落在 textarea 的 aria-label（ChatEditor 的可访问性口径）
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toContain('Message the managed agent');
  });

  it('renders the host welcome header when customization provides one', async () => {
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        approvalMode: 'yolo',
        workspace: {
          workspaceId: 'ws-a',
          cwdRelative: 'services/api',
          state: 'ready',
          contextRevision: 1,
        },
      }),
    );
    const renderWelcomeHeader = vi.fn(() => <div>HOST-WELCOME</div>);
    const renderWelcomeFooter = vi.fn(() => <div>HOST-WELCOME-FOOTER</div>);
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      {
        renderWelcomeHeader,
        renderWelcomeFooter,
      },
    );
    expect(renderWelcomeHeader).toHaveBeenCalled();
    // Host renderers get real session values, not literal placeholders.
    expect(renderWelcomeHeader).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: 'services/api',
        currentMode: 'yolo',
      }),
    );
    expect(container.textContent).toContain('HOST-WELCOME');
    // The footer slot pairs with the header on the empty state, like App.
    expect(renderWelcomeFooter).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: 'services/api' }),
    );
    expect(container.textContent).toContain('HOST-WELCOME-FOOTER');
    // 宿主接管后不再叠加内置欢迎文案。
    expect(container.textContent).not.toContain('Welcome to');
  });

  it('passes host customization through to the workspace-binding creation screen', async () => {
    provider.workspaceBinding = {
      agentId: 'agent-a',
      modelPresets: [{ agentId: 'agent-a', label: 'agent-a' }],
      list: vi.fn(async () => []),
      get: vi.fn(),
      createEmpty: vi.fn(),
      createSession: vi.fn(async () => ({ sessionId: 's-created' }) as never),
    };
    const renderWelcomeHeader = vi.fn(() => <div>HOST-CREATION-WELCOME</div>);
    await render(
      undefined,
      'en',
      provider,
      null,
      true,
      {},
      {
        renderWelcomeHeader,
        alignManagedChatWithHost: true,
      },
    );
    expect(renderWelcomeHeader).toHaveBeenCalled();
    expect(container.textContent).toContain('HOST-CREATION-WELCOME');
    expect(container.textContent).not.toContain('Welcome to');
    // The aligned composer copy reaches the creation screen too: with no host
    // override it falls back to the ordinary placeholder, same as App.
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toContain('Type a message');
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).not.toContain('Message the managed agent');
  });

  it('pairs the host welcome footer with the header on the creation screen', async () => {
    provider.workspaceBinding = {
      agentId: 'agent-a',
      modelPresets: [{ agentId: 'agent-a', label: 'agent-a' }],
      list: vi.fn(async () => []),
      get: vi.fn(),
      createEmpty: vi.fn(),
      createSession: vi.fn(async () => ({ sessionId: 's-created' }) as never),
    };
    const renderWelcomeHeader = vi.fn(() => <div>HOST-CREATION-WELCOME</div>);
    const renderWelcomeFooter = vi.fn(() => (
      <div>HOST-CREATION-WELCOME-FOOTER</div>
    ));
    await render(
      undefined,
      'en',
      provider,
      null,
      true,
      {},
      {
        renderWelcomeHeader,
        renderWelcomeFooter,
      },
    );
    expect(renderWelcomeHeader).toHaveBeenCalled();
    expect(renderWelcomeFooter).toHaveBeenCalledWith(
      expect.objectContaining({ currentModel: 'agent-a' }),
    );
    expect(container.textContent).toContain('HOST-CREATION-WELCOME');
    expect(container.textContent).toContain('HOST-CREATION-WELCOME-FOOTER');
  });

  it('uses the host composerPlaceholders override on the creation screen', async () => {
    provider.workspaceBinding = {
      agentId: 'agent-a',
      modelPresets: [{ agentId: 'agent-a', label: 'agent-a' }],
      list: vi.fn(async () => []),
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
        alignManagedChatWithHost: true,
        composerPlaceholders: { idle: 'Ask about this repo' },
      },
    );
    // 创建屏同样走宿主 override，而不是退回内置默认。
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toBe('Ask about this repo');
  });

  it('falls back to the ordinary composer placeholder on the aligned creation screen', async () => {
    provider.workspaceBinding = {
      agentId: 'agent-a',
      modelPresets: [{ agentId: 'agent-a', label: 'agent-a' }],
      list: vi.fn(async () => []),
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
        alignManagedChatWithHost: true,
      },
    );
    // No host override: the aligned creation composer resolves the ordinary
    // placeholder, not the managed-only copy.
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toBe('Type a message or @ file path');
  });

  it('clears the restore busy flag when a pending record cannot be restored', async () => {
    const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    sessionStorage.setItem(key, '{');
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      {
        alignManagedChatWithHost: true,
      },
    );
    expect(container.textContent).toContain('may already have been submitted');
    // The failed restore must not hold the composer in the processing state.
    expect(mocks.editorProps?.placeholderText).toBe(
      'Type a message or @ file path',
    );
    // submit() drops every send in this state, so the composer must read
    // disabled instead of silently discarding input.
    expect(mocks.editorProps?.disabled).toBe(true);
  });

  it('renders the host composer footer instead of managed fixed-model hints', async () => {
    const observation = {
      modelId: 'actual-model',
      inputTokens: 250,
      contextWindowSize: 1000,
      observedAt: 12,
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        agentId: 'agent-a',
        modelContext: observation,
        approvalMode: 'default',
        capabilities: { canSend: false, canCancel: false },
      }),
    );
    const CustomFooter = vi.fn(() => <div>HOST-FOOTER</div>);
    await render(
      's1',
      'en',
      provider,
      null,
      true,
      {},
      { renderComposerFooter: CustomFooter },
    );
    expect(CustomFooter).toHaveBeenCalled();
    expect(container.textContent).toContain('HOST-FOOTER');
    // 宿主接管该区域后，托管默认「模型已固定 / 审批策略固定」提示不再叠加。
    expect(container.textContent).not.toContain('model is fixed');
    expect(container.textContent).not.toContain(
      'does not support changing its approval policy',
    );
  });

  it('falls back to the built-in welcome header without host customization', async () => {
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    await render('s1');
    expect(container.textContent).toContain('Welcome to');
  });

  it('replaces the welcome with a system error for an empty failed Session', async () => {
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        failure: { code: 'runtime_lost', message: 'Runtime lost' },
      }),
    );
    await render('s1');
    expect(messageErrorTexts()).toEqual(['Runtime lost']);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain('Welcome to');
  });

  it('does not mark a selected Session empty while its transcript is loading', async () => {
    let resolveTranscript!: (value: ManagedAgentSessionTranscript) => void;
    mocks.client.getTranscript.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionTranscript>((resolve) => {
          resolveTranscript = resolve;
        }),
    );
    const navigationTarget = document.createElement('nav');
    document.body.appendChild(navigationTarget);
    try {
      await render('s1', 'en', provider, navigationTarget);
      // The transcript is still in flight: centering here would snap back to a
      // full-height top-aligned list once the history lands.
      expect(
        container
          .querySelector('[data-managed-home]')
          ?.getAttribute('data-managed-empty'),
      ).toBeNull();
      await act(async () => {
        resolveTranscript({ events: [], lastEventId: 0 });
        await flush();
      });
      expect(container.textContent).toContain('Welcome to');
    } finally {
      navigationTarget.remove();
    }
  });

  it('isolates host pending records per Session and clears notices on a switch', async () => {
    const host = { hostSessionOnly: true };
    const base = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        capabilities: {
          canSend: false,
          canCancel: false,
        },
      }),
    );
    sessionStorage.setItem(
      `${base}:host:s1`,
      JSON.stringify({
        idempotencyKey: 'host-s1',
        sessionId: 's1',
        text: 'Only for session A',
      }),
    );
    await render('s1', 'en', provider, undefined, true, host);
    expect(container.textContent).toContain('not confirmed as submitted');
    expect(container.textContent).not.toContain(
      'Another conversation has an unconfirmed request',
    );

    await render('s2', 'en', provider, undefined, true, host);
    // A per-Session key keeps session A's pending send out of session B
    // entirely; a shared key would disable B behind a foreign-request banner.
    expect(container.textContent).not.toContain('not confirmed as submitted');
    expect(container.textContent).not.toContain(
      'Another conversation has an unconfirmed request',
    );
    expect(sessionStorage.getItem(`${base}:host:s1`)).not.toBeNull();
  });

  it('rejects a restored pending record whose workspaceId is not a string', async () => {
    const host = { hostSessionOnly: true };
    const base = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        capabilities: {
          canSend: false,
          canCancel: false,
        },
      }),
    );
    sessionStorage.setItem(
      `${base}:host:s1`,
      JSON.stringify({
        idempotencyKey: 'host-s1',
        sessionId: 's1',
        text: 'Corrupt workspace reference',
        workspaceId: 42,
      }),
    );
    await render('s1', 'en', provider, undefined, true, host);
    // A non-string workspaceId must fail validation like its sibling fields:
    // accepting it would hand a number to the host's workspace selection
    // instead of falling back to the session's own workspace.
    expect(container.textContent).not.toContain('not confirmed as submitted');
  });

  it('drops a host notice when the host switches to another Session', async () => {
    const host = { hostSessionOnly: true };
    const base = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    sessionStorage.setItem(
      `${base}:host:s1`,
      JSON.stringify({ storage: 'indexeddb', pendingId: 'missing' }),
    );
    await render('s1', 'en', provider, undefined, true, host);
    expect(container.textContent).toContain('may already have been submitted');
    vi.spyOn(pendingStorage, 'saveManagedPending').mockResolvedValueOnce(false);
    await click('Discard this request');
    expect(container.textContent).toContain('Could not discard this request.');

    await render('s2', 'en', provider, undefined, true, host);
    // `error` describes session A and no list/detail read depends on sessionId
    // here, so only the switch effect can retire it.
    expect(container.textContent).not.toContain(
      'Could not discard this request.',
    );
  });

  it('marks the managed home conversation as empty only without messages or failure', async () => {
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    const navigationTarget = document.createElement('nav');
    document.body.appendChild(navigationTarget);
    await render(undefined, 'en', provider, navigationTarget);
    expect(
      container
        .querySelector('[data-managed-home]')
        ?.getAttribute('data-managed-empty'),
    ).toBe('true');
    expect(container.querySelector('[data-welcome-header]')).not.toBeNull();
    navigationTarget.remove();

    await act(async () => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.client.getSession.mockImplementation(async (id: string) =>
      id === 's1'
        ? {
            ...summary(id),
            failure: { code: 'runtime_lost', message: 'Runtime lost' },
          }
        : summary(id),
    );
    const failureTarget = document.createElement('nav');
    document.body.appendChild(failureTarget);
    await render('s1', 'en', provider, failureTarget);
    expect(container.textContent).toContain('Runtime lost');
    expect(
      container
        .querySelector('[data-managed-home]')
        ?.getAttribute('data-managed-empty'),
    ).toBeNull();
    // 失败已进入消息流，不再叠加欢迎内容。
    expect(container.querySelector('[data-welcome-header]')).toBeNull();
    expect(messageErrorTexts()).toContain('Runtime lost');
    failureTarget.remove();
  });

  it('keeps the empty-state marker when a pending record cannot be restored', async () => {
    sessionStorage.setItem(
      `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}:host:s1`,
      JSON.stringify({ storage: 'indexeddb', pendingId: 'missing' }),
    );
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    await render('s1', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    expect(container.textContent).toContain('may already have been submitted');
    // The failed restore keeps the composer blocked until Discard, but the
    // pane is still an empty home — the marker (and the centring/overflow
    // rule it drives) must not disappear while the banner is up.
    expect(
      container
        .querySelector('[data-managed-home]')
        ?.getAttribute('data-managed-empty'),
    ).toBe('true');
  });

  it('holds the empty-state marker back until the pending restore settles', async () => {
    mocks.client.getTranscript.mockResolvedValue({
      events: [],
      lastEventId: 0,
    });
    let settle!: (value: unknown) => void;
    const restore = vi
      .spyOn(pendingStorage, 'readManagedPending')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          }),
      );
    try {
      await render('s1', 'en', provider, undefined, true, {
        hostSessionOnly: true,
      });
      // The restore window is not an empty home yet: a pending record may
      // still land and fill the pane.
      expect(
        container
          .querySelector('[data-managed-home]')
          ?.getAttribute('data-managed-empty'),
      ).toBeNull();
      await act(async () => {
        settle(undefined);
        await flush();
      });
      expect(
        container
          .querySelector('[data-managed-home]')
          ?.getAttribute('data-managed-empty'),
      ).toBe('true');
    } finally {
      restore.mockRestore();
    }
  });

  it('renders Chinese Managed labels and states without English fallback overriding them', async () => {
    await render('s1', 'zh-CN');
    expect(container.querySelector('nav')?.getAttribute('aria-label')).toBe(
      '托管会话',
    );
    expect(
      container.querySelector('textarea')?.getAttribute('aria-label'),
    ).toBe('向托管 Agent 发送消息');
    expect(container.textContent).toContain('新建托管任务');
    expect(container.textContent).toContain('执行环境: 已就绪');
    expect(container.textContent).toContain('已完成');
    expect(container.textContent).not.toContain('Completed');
  });

  it('keeps creation payload, correlation and idempotency key on an uncertain retry', async () => {
    mocks.client.createSession.mockRejectedValueOnce(
      new TypeError('Network failed'),
    );
    await render();
    await input('Do the work');
    await click('Send');
    expect(messageErrorTexts()).toContain(sendError('Network failed'));
    // Retry lives in the message, not in a box beside the composer; Discard
    // stays reachable because a permanent failure cannot be retried away.
    expect(
      [...container.querySelectorAll('button')].filter(
        (button) => button.textContent === 'Retry the same request',
      ),
    ).toHaveLength(0);
    expect(
      [...container.querySelectorAll('button')].some(
        (button) => button.textContent === 'Discard this request',
      ),
    ).toBe(true);
    expect(container.querySelector('textarea')?.disabled).toBe(true);
    await retryMessage();
    const [first, retry] = mocks.client.createSession.mock.calls;
    expect(first?.[0]).toEqual({
      text: 'Do the work',
    });
    expect(retry?.[0]).toEqual(first?.[0]);
    expect(retry?.[1].idempotencyKey).toBe(first?.[1].idempotencyKey);
    expect(retry?.[1].clientId).toBe(first?.[1].clientId);
    expect(onSelect).toHaveBeenLastCalledWith('created');
  });

  it('keeps an uncertain create with its original page when viewing another session', async () => {
    mocks.client.createSession.mockRejectedValueOnce(
      new TypeError('Network failed'),
    );
    await render();
    await input('CHECK_CREATE');
    await click('Send');
    const original = mocks.client.createSession.mock.calls[0];

    await render('s1');
    expect(messageErrorTexts()).toEqual([]);
    expect(container.textContent).toContain(
      'Another conversation has an unconfirmed request',
    );
    expect(container.textContent).toContain('Retry the same request');
    expect(container.querySelector('textarea')?.disabled).toBe(false);
    // A foreign pending blocks submission only: the draft stays editable and
    // the send control is inert until the record is resolved.
    await input('Draft while blocked');
    expect(container.querySelector('textarea')?.value).toBe(
      'Draft while blocked',
    );
    expect(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Send',
      )?.disabled,
    ).toBe(true);
    expect(mocks.client.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    await click('Open the original conversation');
    expect(onSelect).toHaveBeenLastCalledWith(undefined);

    await render();
    await retryMessage();
    expect(mocks.client.createSession.mock.calls[1]).toEqual(original);
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  it('resolves a foreign pending prompt through its owning session', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    mocks.client.submitPrompt.mockRejectedValue(
      new TypeError('Network failed'),
    );
    await render('s1');
    await input('For session A only');
    await click('Send');
    expect(messageErrorTexts()).toEqual([sendError('Network failed')]);

    await click('Task s2Completed');
    await render('s2');
    expect(messageErrorTexts()).toEqual([]);
    // The pending belongs to s1: the foreign session keeps its composer
    // editable but offers the same Reset escapes, which redirect to the owner
    // before acting on the record.
    expect(container.textContent).toContain(
      'Another conversation has an unconfirmed request',
    );
    expect(
      [...container.querySelectorAll('button')].some(
        (item) => item.textContent === 'Open the original conversation',
      ),
    ).toBe(true);
    expect(
      [...container.querySelectorAll('button')].some(
        (item) => item.textContent === 'Discard this request',
      ),
    ).toBe(true);
    expect(
      [...container.querySelectorAll('button')].some(
        (item) => item.textContent === 'Retry the same request',
      ),
    ).toBe(true);
    expect(container.querySelector('textarea')?.disabled).toBe(false);

    // Discarding from the foreign banner navigates first, then lets the owning
    // session restore its own draft.
    await click('Discard this request');
    expect(onSelect).toHaveBeenLastCalledWith('s1');
    await render('s1');
    await act(async () => {
      await flush();
    });
    expect(messageErrorTexts()).toEqual([]);
    expect(container.querySelector('textarea')?.value).toBe(
      'For session A only',
    );
  });

  it('retries a foreign pending prompt from its owner with the same request', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new TypeError('Lost response'),
    );
    await render('s1');
    await input('Retry me elsewhere');
    await click('Send');
    expect(messageErrorTexts()).toEqual([sendError('Lost response')]);
    const original = mocks.client.submitPrompt.mock.calls[0];

    await render('s2');
    expect(messageErrorTexts()).toEqual([]);
    expect(container.textContent).toContain(
      'Another conversation has an unconfirmed request',
    );
    await click('Retry the same request');
    expect(onSelect).toHaveBeenLastCalledWith('s1');

    await render('s1');
    await act(async () => {
      await flush();
    });
    expect(mocks.client.submitPrompt).toHaveBeenCalledTimes(2);
    expect(mocks.client.submitPrompt.mock.calls[1]).toEqual(original);
    expect(messageErrorTexts()).toEqual([]);
    expect(container.querySelector('textarea')?.value).toBe('');
  });

  function seedPending(record: {
    idempotencyKey: string;
    text: string;
    draftText?: string;
    sessionId?: string;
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

  it('discards a permanently failing pending prompt and restores the draft', async () => {
    mocks.client.createSession.mockRejectedValue(
      new TypeError('Network failed'),
    );
    await render();
    await input('Do the work');
    await click('Send');
    expect(messageErrorTexts()).toContain(sendError('Network failed'));
    const textarea = () => container.querySelector('textarea');
    expect(textarea()?.disabled).toBe(true);

    // Retry alone cannot resolve a permanent failure: without this escape the
    // composer stays wedged and the only copy of the draft is unreachable.
    await focusAndClickDiscard();
    expect(messageErrorTexts()).toEqual([]);
    expect(textarea()?.disabled).toBe(false);
    expect(textarea()?.value).toBe('Do the work');
    expect(mocks.client.createSession).toHaveBeenCalledTimes(1);
    // A create that committed server-side before the unconfirmed failure
    // re-surfaces in the session list.
    expect(mocks.client.listSessions).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(textarea());

    // The persisted record is gone too: a real remount does not return it.
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(messageErrorTexts()).toEqual([]);
  });

  it('sends the edited draft under a fresh idempotency key after a discard', async () => {
    mocks.client.createSession.mockRejectedValueOnce(
      new TypeError('Network failed'),
    );
    await render();
    await input('Do the work');
    await click('Send');
    const originalKey =
      mocks.client.createSession.mock.calls[0]?.[1].idempotencyKey;

    await click('Discard this request');
    await input('Do the other work');
    await click('Send');

    expect(mocks.client.createSession).toHaveBeenCalledTimes(2);
    expect(mocks.client.createSession.mock.calls[1]?.[0]).toEqual({
      text: 'Do the other work',
    });
    expect(
      mocks.client.createSession.mock.calls[1]?.[1].idempotencyKey,
    ).not.toBe(originalKey);
  });

  it('restores the draft from storage when a remounted pending prompt is discarded', async () => {
    mocks.client.createSession.mockRejectedValueOnce(
      new TypeError('Network failed'),
    );
    await render();
    await input('Keep this prompt');
    await click('Send');

    // A real remount empties the text state: the composer is fed from the
    // persisted pending record alone.
    await act(async () => root.unmount());
    root = createRoot(container);
    await render();
    expect(container.querySelector('textarea')?.value).toBe('Keep this prompt');

    await click('Discard this request');
    expect(container.querySelector('textarea')?.value).toBe('Keep this prompt');
    expect(container.querySelector('textarea')?.disabled).toBe(false);
    expect(messageErrorTexts()).toEqual([]);
  });

  it('moves focus to the session list when a discard leaves the composer disabled', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, { capabilities: { canSend: false, canCancel: false } }),
    );
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Session draft',
      sessionId: 's1',
    });
    await render('s1');
    expect(container.querySelector('textarea')?.disabled).toBe(true);

    await focusAndClickDiscard();

    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(container.querySelector('nav'));
  });

  it('moves focus to the composer once a discard’s loading window ends', async () => {
    let releaseSummary!: (value: ManagedAgentSessionSummary) => void;
    mocks.client.getSession.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionSummary>((resolve) => {
          releaseSummary = resolve;
        }),
    );
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Restore me',
      sessionId: 's1',
    });
    await render('s1');
    expect(container.querySelector('textarea')?.disabled).toBe(true);

    await focusAndClickDiscard();
    expect(document.activeElement).toBe(container.querySelector('nav'));

    await act(async () => {
      releaseSummary(summary('s1'));
      await flush();
    });
    expect(container.querySelector('textarea')?.value).toBe('Restore me');
    expect(document.activeElement).toBe(container.querySelector('textarea'));
  });

  it('announces the discard where the composer cannot take focus', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, { capabilities: { canSend: false, canCancel: false } }),
    );
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Session draft',
      sessionId: 's1',
    });
    await render('s1');

    await focusAndClickDiscard();

    // The action unmounted with the click; the persistent visually hidden
    // status region still announces the outcome.
    expect(
      Array.from(
        container.querySelectorAll('[role="status"], [aria-live]'),
      ).map((node) => node.textContent),
    ).toContain('Request discarded. The draft is back in the composer.');
  });

  it('keeps focus inside the host page when a discard has no composer to focus', async () => {
    provider = { ...provider, canCancel: false };
    const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}:host:s1`;
    sessionStorage.setItem(
      key,
      JSON.stringify({
        idempotencyKey: 'host-pending',
        sessionId: 's1',
        text: 'Host request',
      }),
    );
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { capabilities: { canSend: false, canCancel: false } }),
    );
    await render('s1', 'en', provider, undefined, true, {
      hostSessionOnly: true,
    });
    expect(messageErrorTexts()).toContain(
      'The previous message was not confirmed as submitted. Retrying reuses the same request and will not run twice.',
    );
    await focusAndClickDiscard();
    // Host mode renders no session-list nav, so the focus fallback must land on
    // the page wrapper rather than dropping to <body>.
    expect(document.activeElement).not.toBe(document.body);
    expect(container.contains(document.activeElement)).toBe(true);
  });

  it('does not steal another session’s composer when a discard’s loading window ends', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    mocks.client.getSession.mockImplementation(
      (_id: string) => new Promise<ManagedAgentSessionSummary>(() => {}),
    );
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Session draft',
      sessionId: 's1',
    });
    await render('s1');
    // s1's summary never lands: the discard can only park focus on the list.
    await focusAndClickDiscard();
    expect(document.activeElement).toBe(container.querySelector('nav'));

    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id),
    );
    await click('Task s2Completed');
    await render('s2');
    // The latch was armed by s1's discard: s2's composer becoming focusable
    // must not pull focus into a session the user navigated to.
    expect(container.querySelector('textarea')?.value).toBe('');
    expect(document.activeElement).not.toBe(
      container.querySelector('textarea'),
    );
  });

  it('moves focus to the composer after a discard inside a shadow root with a host nav slot', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowContainer = document.createElement('div');
    shadow.appendChild(shadowContainer);
    const navigationTarget = document.createElement('nav');
    document.body.appendChild(navigationTarget);
    const shadowRoot = createRoot(shadowContainer);
    try {
      seedPending({
        idempotencyKey: 'key-1',
        text: 'Session draft',
        sessionId: 's1',
      });
      await act(async () => {
        shadowRoot.render(
          <I18nProvider language="en">
            <ManagedSessionsPage
              sessionId="s1"
              onSelectSession={onSelect}
              managedAgentProvider={provider}
              navigationTarget={navigationTarget}
              interactive={true}
            />
          </I18nProvider>,
        );
        await flush();
      });
      const discard = [...shadowContainer.querySelectorAll('button')].find(
        (item) => item.textContent === 'Discard this request',
      );
      expect(discard).toBeDefined();
      discard!.focus();
      await act(async () => {
        discard!.click();
        await flush();
      });
      // In Chromium the discard button's unmount leaves document.activeElement
      // at body and shadow.activeElement null; the latch must treat that as
      // unclaimed and land focus on the composer that just got the draft back,
      // not drop the latch. jsdom keeps the detached button as the shadow
      // root's activeElement, so assert only the outcome, not the browser's
      // exact blur state.
      expect(shadow.activeElement).toBe(
        shadowContainer.querySelector('textarea'),
      );
      expect(shadowContainer.querySelector('textarea')?.value).toBe(
        'Session draft',
      );
    } finally {
      await act(async () => shadowRoot.unmount());
      navigationTarget.remove();
      host.remove();
    }
  });

  it('leaves focus alone when the user moved on during a discard’s loading window', async () => {
    let releaseSummary!: (value: ManagedAgentSessionSummary) => void;
    mocks.client.getSession.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionSummary>((resolve) => {
          releaseSummary = resolve;
        }),
    );
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Session draft',
      sessionId: 's1',
    });
    await render('s1');
    await focusAndClickDiscard();
    expect(document.activeElement).toBe(container.querySelector('nav'));

    // The user moves on to another control while the summary is still
    // loading.
    const refresh = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === 'Refresh',
    );
    expect(refresh).toBeDefined();
    await act(async () => {
      refresh!.focus();
      await flush();
    });

    await act(async () => {
      releaseSummary(summary('s1'));
      await flush();
    });
    // The composer is focusable again, but the latch died with the user's
    // own focus move: it must not be stolen back.
    expect(container.querySelector('textarea')?.disabled).toBe(false);
    expect(document.activeElement).toBe(refresh);
  });

  it('leaves focus alone when the user moved on to a host-page control during a discard in a shadow root', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowContainer = document.createElement('div');
    shadow.appendChild(shadowContainer);
    const navigationTarget = document.createElement('nav');
    document.body.appendChild(navigationTarget);
    const hostButton = document.createElement('button');
    hostButton.textContent = 'Host toolbar';
    document.body.appendChild(hostButton);
    const shadowRoot = createRoot(shadowContainer);
    let releaseSummary!: (value: ManagedAgentSessionSummary) => void;
    mocks.client.getSession.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionSummary>((resolve) => {
          releaseSummary = resolve;
        }),
    );
    try {
      seedPending({
        idempotencyKey: 'key-1',
        text: 'Session draft',
        sessionId: 's1',
      });
      await act(async () => {
        shadowRoot.render(
          <I18nProvider language="en">
            <ManagedSessionsPage
              sessionId="s1"
              onSelectSession={onSelect}
              managedAgentProvider={provider}
              navigationTarget={navigationTarget}
              interactive={true}
            />
          </I18nProvider>,
        );
        await flush();
      });
      const discard = [...shadowContainer.querySelectorAll('button')].find(
        (item) => item.textContent === 'Discard this request',
      );
      expect(discard).toBeDefined();
      discard!.focus();
      await act(async () => {
        discard!.click();
        await flush();
      });

      // The user moves on to a control in the host page — outside the shadow
      // root — while the summary is still loading.
      await act(async () => {
        hostButton.focus();
        await flush();
      });

      await act(async () => {
        releaseSummary(summary('s1'));
        await flush();
      });
      // ShadowRoot.activeElement is null both for "nothing focused inside"
      // and "focus outside the root"; the composer must not steal focus from
      // a host-page element the user demonstrably moved to.
      expect(shadowContainer.querySelector('textarea')?.disabled).toBe(false);
      expect(shadow.activeElement).not.toBe(
        shadowContainer.querySelector('textarea'),
      );
      expect(document.activeElement).toBe(hostButton);
    } finally {
      await act(async () => shadowRoot.unmount());
      hostButton.remove();
      navigationTarget.remove();
      host.remove();
    }
  });

  it('moves focus to the composer when a later summary lifts the send gate', async () => {
    let releaseStream!: () => void;
    mocks.client.getSession.mockImplementationOnce(async (id: string) =>
      summary(id, { capabilities: { canSend: false, canCancel: false } }),
    );
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      await new Promise<void>((resolve) => {
        releaseStream = resolve;
      });
      yield* [];
    });
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Session draft',
      sessionId: 's1',
    });
    await render('s1');
    // The summary says the session cannot send: the discard parks focus on
    // the session list, with the latch armed for as long as the gate can
    // still lift.
    await focusAndClickDiscard();
    expect(document.activeElement).toBe(container.querySelector('nav'));

    // The stream's clean pass delivers the summary that lifts the gate.
    await act(async () => {
      releaseStream();
      await flush();
    });
    expect(container.querySelector('textarea')?.value).toBe('Session draft');
    expect(document.activeElement).toBe(container.querySelector('textarea'));
  });

  it('leaves Ctrl+Y to the session search box instead of resubmitting', async () => {
    provider = { ...provider, titleSearch: true };
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Session draft',
      sessionId: 's1',
    });
    await render('s1');
    const search = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    expect(search).not.toBeNull();
    search!.focus();
    await act(async () => {
      search!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'y',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await flush();
    });
    // Ctrl+Y is redo in this field: firing the pending request from it would
    // silently mutate the conversation while the user edits their search.
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(mocks.client.createSession).not.toHaveBeenCalled();

    // The composer itself still retries with the same chord.
    const composer = container.querySelector('textarea')!;
    composer.focus();
    await act(async () => {
      composer.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'y',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await flush();
    });
    expect(mocks.client.submitPrompt).toHaveBeenCalledTimes(1);
  });

  it('says the recovery state could not be confirmed instead of showing a stale verdict as current', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false },
        recovery: {
          state: 'awaiting_evidence',
          reasonCode: 'input_unsettled',
          turnId: 'p1',
          nextTurnAllowed: false,
          actions: {
            recheck: true,
            cancel: false,
            continueInNewSession: true,
          },
        },
      }),
    );
    provider = {
      ...provider,
      recovery: {
        query: vi.fn().mockRejectedValue(new Error('503')),
        recheck: vi.fn(),
      },
    };
    await render('s1');
    expect(messageErrorTexts()).toContain(
      'The latest recovery state could not be confirmed. Existing restrictions remain in effect.',
    );
    // A recovery read failure is not a request the user can retry away.
    expect(messageErrors().some((message) => message.retryable)).toBe(false);
  });

  it('does not claim reconciliation for a Session the server simply refuses to send to', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: false, canCancel: false },
      }),
    );
    await render('s1');
    expect(container.querySelector('textarea')?.disabled).toBe(true);
    // No recovery verdict exists at all: this restriction is the server's own
    // send policy, so promising an outcome after reconciliation is a lie.
    expect(messageErrorTexts()).toEqual([]);
  });

  it('offers discard on the binding creation page that renders no transcript', async () => {
    const bindingProvider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent-a',
        list: vi.fn().mockResolvedValue({ data: [], supported: true }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
    seedPending({ idempotencyKey: 'key-1', text: 'Bind this draft' });
    await render(undefined, 'en', bindingProvider);
    // The workspace-binding creator replaces the composer form entirely.
    expect(container.querySelector('textarea')).toBeNull();

    await focusAndClickDiscard();

    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(container.querySelector('nav'));
  });

  it('explains the unconfirmed prompt beside the binding page actions and keeps the draft', async () => {
    const workspace = {
      workspaceId: 'ws-a',
      displayName: 'Project A',
      state: 'active',
      canCreateSession: true,
      defaultCwdRelative: '.',
    };
    const createSession = vi
      .fn()
      .mockRejectedValue(new TypeError('Network failed'));
    provider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent-a',
        list: vi.fn().mockResolvedValue({ data: [workspace], supported: true }),
        get: vi.fn(),
        createEmpty: vi.fn(),
        createSession,
      },
    } as unknown as ManagedAgentProvider;
    seedPending({ idempotencyKey: 'key-1', text: 'Bind this draft' });
    await render();
    const notice = container.querySelector('[data-managed-unconfirmed]');
    expect(notice).not.toBeNull();
    // A bare button would leave the user guessing what is unconfirmed and
    // that retry exists at all.
    expect(notice!.textContent).toContain(
      'The previous message was not confirmed as submitted',
    );
    expect(
      [...notice!.querySelectorAll('button')].map((item) => item.textContent),
    ).toEqual(['Retry the same request', 'Discard this request']);

    await focusAndClickDiscard();

    expect(container.querySelector('[data-managed-unconfirmed]')).toBeNull();
    // The creator's editor is the only one mounted here: the draft has to
    // land in it, not in a page composer that does not exist.
    expect(mocks.editorProps?.composerScopeKey).toBe(
      'managed:http://managed-test:new',
    );
    expect(container.querySelector('textarea')?.value).toBe('Bind this draft');
    expect(container.querySelector('textarea')?.disabled).toBe(false);
    expect(createSession).not.toHaveBeenCalled();
  });

  it('retries the unconfirmed prompt from the binding page under the same idempotency key', async () => {
    const workspace = {
      workspaceId: 'ws-a',
      displayName: 'Project A',
      state: 'active',
      canCreateSession: true,
      defaultCwdRelative: '.',
    };
    const createSession = vi
      .fn()
      .mockResolvedValue({ sessionId: 'created-bound' });
    provider = {
      ...provider,
      workspaceBinding: {
        agentId: 'agent-a',
        list: vi.fn().mockResolvedValue({ data: [workspace], supported: true }),
        get: vi.fn(),
        createEmpty: vi.fn(),
        createSession,
      },
    } as unknown as ManagedAgentProvider;
    seedPending({ idempotencyKey: 'bind-key', text: 'Bind this draft' });
    await render();
    const notice = container.querySelector('[data-managed-unconfirmed]')!;
    const retry = [...notice.querySelectorAll('button')].find(
      (item) => item.textContent === 'Retry the same request',
    )!;
    await act(async () => {
      retry.click();
      await flush();
    });
    // The page's own submit path owns the retry: it must reuse the persisted
    // key rather than let the creator start a second creation.
    expect(mocks.client.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.client.createSession.mock.calls[0]?.[0]).toEqual({
      text: 'Bind this draft',
    });
    expect(mocks.client.createSession.mock.calls[0]?.[1].idempotencyKey).toBe(
      'bind-key',
    );
    expect(createSession).not.toHaveBeenCalled();
  });

  it('keeps the durable pending record when its discard cannot be persisted', async () => {
    const key = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    seedPending({
      idempotencyKey: 'key-1',
      text: 'Only durable copy',
      sessionId: 's1',
    });
    const stored = sessionStorage.getItem(key);
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('quota');
      });
    const removeItem = vi
      .spyOn(Storage.prototype, 'removeItem')
      .mockImplementation(() => {
        throw new Error('quota');
      });
    try {
      await render('s1');
      await focusAndClickDiscard();
      // Clearing the in-memory record alone would destroy the only durable
      // copy while telling the user the draft is back.
      expect(sessionStorage.getItem(key)).toBe(stored);
      expect(container.querySelector('textarea')?.disabled).toBe(true);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Could not discard this request',
      );
    } finally {
      setItem.mockRestore();
      removeItem.mockRestore();
    }
  });

  it('reports an export failure for another Session without blaming this conversation', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    provider = {
      ...provider,
      exportSnapshot: vi
        .fn()
        .mockRejectedValue(new Error('invalid_export_snapshot')),
    };
    await render('s1');
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    try {
      await render('s1', 'en', provider, slot);
      const triggers = slot.querySelectorAll<HTMLButtonElement>(
        'button[aria-haspopup="menu"]',
      );
      expect(triggers.length).toBeGreaterThan(1);
      await act(async () => {
        triggers[1]!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      const exportItem = [
        ...document.querySelectorAll('[role="menuitem"]'),
      ].find((item) =>
        item.textContent?.includes('Export HTML'),
      ) as HTMLElement;
      expect(exportItem).toBeDefined();
      await act(async () => {
        exportItem.click();
        await flush();
      });
      // The sidebar can export any Session: the refusal must be visible while
      // viewing s1, and must not read as a failed turn in s1's transcript.
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'no longer available',
      );
      expect(messageErrorTexts()).toEqual([]);
    } finally {
      slot.remove();
    }
  });

  it('reports another Session’s export failure while the page is not interactive', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    provider = {
      ...provider,
      exportSnapshot: vi
        .fn()
        .mockRejectedValue(new Error('invalid_export_snapshot')),
    };
    const slot = document.createElement('aside');
    document.body.appendChild(slot);
    try {
      // A side panel keeps the sidebar mounted with interactive=false; neither
      // the owner-filtered list channel nor an interactive-gated alert would
      // show this refusal.
      await render('s1', 'en', provider, slot, false);
      const triggers = slot.querySelectorAll<HTMLButtonElement>(
        'button[aria-haspopup="menu"]',
      );
      expect(triggers.length).toBeGreaterThan(1);
      await act(async () => {
        triggers[1]!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
      });
      const exportItem = [
        ...document.querySelectorAll('[role="menuitem"]'),
      ].find((item) =>
        item.textContent?.includes('Export HTML'),
      ) as HTMLElement;
      expect(exportItem).toBeDefined();
      await act(async () => {
        exportItem.click();
        await flush();
      });
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'no longer available',
      );
    } finally {
      slot.remove();
    }
  });

  it('preserves another session draft when opening the owner of a restored pending prompt', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [
        summary('s1', {
          workspace: { workspaceId: 'workspace-a', cwdRelative: '.' },
        }),
        summary('s2'),
      ],
    });
    seedPending({
      idempotencyKey: 'restored-a',
      sessionId: 's1',
      text: 'For session A',
    });
    mocks.restoreEditorDraft.mockReturnValue('Saved draft for session B');
    await render('s2');
    expect(container.querySelector('textarea')?.value).toBe(
      'Saved draft for session B',
    );
    await click('Open the original conversation');
    // Redirecting only navigates to the owning session; it does not resubmit
    // from the foreign session, and the foreign draft stays intact.
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(container.querySelector('textarea')?.value).toBe(
      'Saved draft for session B',
    );
    expect(onSelect).toHaveBeenLastCalledWith('s1', 'workspace-a');
  });

  it('preserves a live pending owner workspace and the foreign draft after switching away', async () => {
    const pendingKey = `qwen-managed-pending:${provider.storageKey}:${getManagedClientId(provider.storageKey)}`;
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        capabilities: {
          canSend: true,
          canCancel: false,
          workspaceTurns: true,
        },
        workspace: { workspaceId: `workspace-${id}`, cwdRelative: '.' },
      }),
    );
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new TypeError('Lost response'),
    );
    await render('s1');
    await input('For workspace A');
    await click('Send');
    expect(sessionStorage.getItem(pendingKey)).toContain(
      '"workspaceId":"workspace-s1"',
    );
    mocks.restoreEditorDraft.mockReturnValue('Saved draft for session B');
    await render('s2');
    expect(container.textContent).toContain(
      'Another conversation has an unconfirmed request',
    );

    await click('Open the original conversation');

    expect(onSelect).toHaveBeenLastCalledWith('s1', 'workspace-s1');
    expect(container.querySelector('textarea')?.value).toBe(
      'Saved draft for session B',
    );
    await render('s1');
    expect(messageErrorTexts()).toEqual([
      expect.stringContaining('not confirmed as submitted'),
    ]);
    expect(container.querySelector('textarea')?.value).toBe('For workspace A');
  });

  it.each(['  For session A  ', 'A newer different draft'])(
    'leaves both drafts untouched when opening the pending owner from a foreign session: %s',
    async (storedDraft) => {
      seedPending({
        idempotencyKey: 'restored-a',
        sessionId: 's1',
        text: 'For session A',
        draftText: '  For session A  ',
      });
      const ownerKey = getComposerDraftStorageKey(
        undefined,
        `managed:${provider.storageKey}:s1`,
      )!;
      const foreignKey = getComposerDraftStorageKey(
        undefined,
        `managed:${provider.storageKey}:s2`,
      )!;
      localStorage.setItem(ownerKey, storedDraft);
      localStorage.setItem(foreignKey, 'Saved draft for session B');
      mocks.restoreEditorDraft.mockReturnValue('Saved draft for session B');
      await render('s2');

      await click('Open the original conversation');

      // A redirect is not a retry: nothing is submitted and neither draft is
      // cleared; the owner's draft is only reconciled when it retries there.
      expect(localStorage.getItem(ownerKey)).toBe(storedDraft);
      expect(localStorage.getItem(foreignKey)).toBe(
        'Saved draft for session B',
      );
      expect(container.querySelector('textarea')?.value).toBe(
        'Saved draft for session B',
      );
      expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
      expect(onSelect).toHaveBeenLastCalledWith('s1');
    },
  );

  it('drops a foreign system error when the host switches sessions', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new Error('Submit exploded'),
    );
    const host = { hostSessionOnly: true };
    await render('s1', 'en', provider, undefined, true, host);
    await input('For session A');
    await click('Send');
    expect(messageErrorTexts()).toContain(sendError('Submit exploded'));
    // The notice describes the conversation it came from; session B must not
    // inherit it.
    await render('s2', 'en', provider, undefined, true, host);
    expect(messageErrorTexts()).toEqual([]);
  });

  it('clears accepted input after the owning editor remounts during an uncertain retry', async () => {
    mocks.client.listSessions.mockResolvedValue({
      sessions: [summary('s1'), summary('s2')],
    });
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new TypeError('Lost response'),
    );
    await render('s1');
    await input('For session A');
    const originalEditor = container.querySelector('textarea');
    await click('Send');
    await render('s2');
    await render('s1');
    expect(container.querySelector('textarea')).not.toBe(originalEditor);
    expect(container.querySelector('textarea')?.value).toBe('For session A');

    await retryMessage();

    expect(mocks.client.submitPrompt).toHaveBeenCalledTimes(2);
    expect(mocks.client.submitPrompt.mock.calls[1]).toEqual(
      mocks.client.submitPrompt.mock.calls[0],
    );
    expect(container.querySelector('textarea')?.value).toBe('');
    expect(
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Send',
      )?.disabled,
    ).toBe(true);
    expect(onSelect).toHaveBeenLastCalledWith('s1');
    expect(mocks.clearEditor).toHaveBeenCalledOnce();
  });

  it('preserves the visible foreign draft when opening the owner of a live retained commit', async () => {
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new TypeError('Lost response'),
    );
    await render('s1');
    await input('For session A');
    await click('Send');
    mocks.restoreEditorDraft.mockReturnValue('Saved draft for session B');
    await render('s2');

    await click('Open the original conversation');

    // Only the original send was submitted; the redirect does not retry, and
    // the foreign draft stays visible.
    expect(mocks.client.submitPrompt).toHaveBeenCalledTimes(1);
    expect(container.querySelector('textarea')?.value).toBe(
      'Saved draft for session B',
    );
    expect(onSelect).toHaveBeenLastCalledWith('s1');
    expect(mocks.commitAccepted).not.toHaveBeenCalled();
  });

  it('clears the owning editor after a restored pending prompt is accepted', async () => {
    seedPending({
      idempotencyKey: 'restored-a',
      sessionId: 's1',
      text: 'For session A',
    });
    await render('s1');
    expect(container.querySelector('textarea')?.value).toBe('For session A');
    await retryMessage();
    expect(container.querySelector('textarea')?.value).toBe('');
    expect(onSelect).toHaveBeenLastCalledWith('s1');
  });

  it('gates sending and cancels the captured Prompt without treating acceptance as terminal', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        phase: 'tool_running',
        capabilities: { canSend: false, canCancel: true },
      }),
    );
    await render('s1');
    expect(container.querySelector('textarea')?.disabled).toBe(true);
    await click('Stop managed task');
    expect(mocks.client.cancel).toHaveBeenCalledWith(
      's1',
      'p1',
      expect.objectContaining({ clientId: expect.any(String) }),
    );
    expect(container.textContent).toContain('Executing tool');
    expect(container.textContent).not.toContain('Cancelled');
  });

  it('shows submission and loading feedback before the first model event', async () => {
    let accept!: (value: { sessionId: string; turnId: string }) => void;
    mocks.client.createSession.mockImplementationOnce(
      () => new Promise((resolve) => (accept = resolve)),
    );
    await render();
    await input('Inspect the workspace');
    await click('Send');
    expect(
      container.querySelector('[data-managed-progress] span[role="status"]')
        ?.textContent,
    ).toBe('Submitting…');

    let load!: (value: ManagedAgentSessionTranscript) => void;
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        phase: 'admitted',
        capabilities: { canSend: false, canCancel: true },
      }),
    );
    mocks.client.getTranscript.mockImplementationOnce(
      () => new Promise((resolve) => (load = resolve)),
    );
    await act(async () => {
      accept({ sessionId: 's1', turnId: 'p1' });
      await flush();
    });
    await render('s1');
    expect(
      container.querySelector('[data-managed-progress]')?.textContent,
    ).toBe('Loading…');
    await act(async () => {
      load({
        events: [
          {
            ...event(1, ''),
            type: 'accepted',
            data: { prompt: [{ type: 'text', text: 'Inspect the workspace' }] },
          },
          { ...event(2, ''), type: 'agent_started' },
        ],
        lastEventId: 2,
      });
      await flush();
    });
    expect(
      container.querySelector('[data-managed-progress]')?.textContent,
    ).toContain('Accepted');
    expect(
      container.querySelector('[data-managed-progress]')?.textContent,
    ).toContain('This turn is running');
    expect(container.querySelector('textarea')?.disabled).toBe(true);
    expect(mocks.client.createSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['p1', 'workspace_wait', true],
    ['p2', 'workspace_wait', false],
    ['p1', 'workspace_wait_ended', false],
    ['p1', 'failed', false],
    ['p1', 'cancelling', false],
  ] as const)(
    'shows mount wait only for active %s with status %s',
    async (activeTurnId, status, visible) => {
      mocks.client.getSession.mockResolvedValue(
        summary('s1', { phase: 'agent_running', activeTurnId }),
      );
      const wait = { ...event(1, ''), type: 'workspace_wait' as const };
      mocks.client.getTranscript.mockResolvedValue({
        events: [wait, { ...wait, id: 2, type: status }],
        lastEventId: 2,
      });
      await render('s1', 'zh-CN');
      expect(
        container
          .querySelector('[data-managed-progress]')
          ?.textContent?.includes('工作区正忙'),
      ).toBe(visible);
    },
  );

  it.each(['completed', 'failed', 'cancelled'] as const)(
    'keeps elapsed progress during silent intervals and removes it on %s',
    async (phase) => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          admittedAt: 8000,
          phase: 'agent_running',
          capabilities: { canSend: false, canCancel: true },
        }),
      );
      mocks.client.getTranscript.mockResolvedValue({
        events: [],
        lastEventId: 0,
      });
      await render('s1', 'zh-CN');
      expect(
        container.querySelector('[data-managed-progress]')?.textContent,
      ).toContain('已用时 2 秒');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(
        container.querySelector('[data-managed-progress]')?.textContent,
      ).toContain('已用时 7 秒');
      expect(
        container.querySelector('[data-managed-progress]')?.textContent,
      ).toContain('本轮执行中');
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          phase,
          runtimeState: 'starting',
          runtimeReady: false,
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(container.querySelector('[data-managed-progress]')).toBeNull();
      expect(container.querySelector('textarea')?.disabled).toBe(false);
    },
  );

  it('preserves an uncertain attempt across a remount and restores its text after a definitive rejection', async () => {
    mocks.client.createSession.mockRejectedValueOnce(
      new TypeError('Network failed'),
    );
    await render();
    await input('Keep this prompt');
    await click('Send');
    const originalKey =
      mocks.client.createSession.mock.calls[0]?.[1].idempotencyKey;
    await act(async () => root.unmount());
    root = createRoot(container);
    mocks.client.createSession.mockRejectedValueOnce(
      new JavaManagedAgentHttpError(400, 'invalid_request', 'Invalid request'),
    );
    await render();
    expect(container.querySelector('textarea')?.value).toBe('Keep this prompt');
    await retryMessage();
    expect(mocks.client.createSession.mock.calls[1]?.[1].idempotencyKey).toBe(
      originalKey,
    );
    expect(container.querySelector('textarea')?.value).toBe('Keep this prompt');
    expect(container.querySelector('textarea')?.disabled).toBe(false);
  });

  it('retries a rejected quoted prompt with the full expanded content', async () => {
    const quote = replyQuote.createReplyQuote({ messageId: 'a', text: 'Q' })!;
    const expanded = replyQuote.expandPromptWithReplyQuotes([quote], 'Why?');
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new JavaManagedAgentHttpError(413, 'a', 'b'),
    );
    await render('s1');
    await input('Why?');
    await act(async () => {
      mocks.editorProps!.onSubmit!(expanded, undefined, undefined, vi.fn(), {
        draftText: 'Why?',
      });
      await flush();
    });
    expect(mocks.client.submitPrompt).toHaveBeenCalledTimes(1);
    await retryMessage();
    expect(mocks.client.submitPrompt).toHaveBeenCalledTimes(2);
    expect(mocks.client.submitPrompt.mock.calls[1]![1]).toMatchObject({
      text: expanded,
    });
  });

  it('renders the unavailable fallback and no fetching when no provider is supplied', async () => {
    await render('s1', 'en', null);
    expect(container.textContent).toContain('unavailable');
    expect(mocks.useWorkspace).not.toHaveBeenCalled();
    expect(mocks.client.getSession).not.toHaveBeenCalled();
    expect(mocks.client.listSessions).not.toHaveBeenCalled();
  });

  it.each(['accepted', 'rejected'] as const)(
    'does not apply an old submission to the new selection when it is %s',
    async (outcome) => {
      mocks.client.listSessions.mockResolvedValue({
        sessions: [summary('s1'), summary('s2')],
      });
      let resolveSubmission!: (value: {
        sessionId: string;
        turnId: string;
      }) => void;
      let rejectSubmission!: (error: Error) => void;
      mocks.client.submitPrompt.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            resolveSubmission = resolve;
            rejectSubmission = reject;
          }),
      );
      await render('s1');
      await input('Old session prompt');
      await click('Send');
      await click('Task s2Completed');
      await render('s2');
      expect(container.querySelector('[data-managed-progress]')).toBeNull();
      await act(async () => {
        if (outcome === 'accepted')
          resolveSubmission({ sessionId: 's1', turnId: 'p2' });
        else
          rejectSubmission(
            new JavaManagedAgentHttpError(
              400,
              'invalid_request',
              'Old session rejection',
            ),
          );
        await flush();
      });
      expect(onSelect).toHaveBeenCalledExactlyOnceWith('s2');
      expect(container.querySelector('textarea')?.value).toBe('');
      expect(container.textContent).not.toContain('Old session rejection');
      expect(container.textContent).toContain('Task s2');
    },
  );

  it('updates late Runtime failure after a completed turn through detail polling', async () => {
    vi.useFakeTimers();
    mocks.client.getSession.mockResolvedValue(
      summary('s1', { runtimeState: 'starting', runtimeReady: false }),
    );
    await render('s1');
    expect(container.textContent).toContain('Environment: Preparing');
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        updatedAt: 30,
        runtimeState: 'failed',
        runtimeReady: false,
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      await flush();
    });
    expect(container.textContent).toContain('Environment: Preparation failed');
    expect(container.textContent).toContain('Completed');
    expect(container.textContent).toContain('Persisted answer');
  });

  it('prepends older transcript pages without losing current messages', async () => {
    mocks.client.getTranscript
      .mockResolvedValueOnce({
        events: [event(3, 'Recent')],
        olderCursor: '3',
        lastEventId: 3,
      })
      .mockResolvedValue({
        events: [
          {
            ...event(1, ''),
            type: 'accepted',
            data: { prompt: [{ type: 'text', text: 'Original question' }] },
          },
          event(2, 'Earlier '),
        ],
        lastEventId: 3,
      });
    await render('s1');
    await click('Older history');
    expect(container.textContent).toContain('Original question');
    expect(container.textContent).toContain('Earlier Recent');
    expect(mocks.client.getTranscript).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ before: '3', limit: 100 }),
    );
  });

  it('ignores delayed snapshot responses after selection switches', async () => {
    let resolveFirst!: (value: ManagedAgentSessionTranscript) => void;
    mocks.client.getTranscript.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    await render('s1');
    mocks.client.getTranscript.mockResolvedValue({
      events: [{ ...event(1, 'Second answer'), sessionId: 's2' }],
      lastEventId: 1,
    });
    await render('s2');
    await act(async () => {
      resolveFirst({
        events: [event(1, 'Stale first answer')],
        lastEventId: 1,
      });
      await flush();
    });
    expect(container.textContent).toContain('Second answer');
    expect(container.textContent).not.toContain('Stale first answer');
  });

  it('retries a transient initial history failure before subscribing without resubmitting a prompt', async () => {
    vi.useFakeTimers();
    mocks.client.getTranscript.mockRejectedValueOnce(
      new TypeError('Temporary history failure'),
    );
    await render('s1');
    expect(container.textContent).toContain('Temporary history failure');
    expect(mocks.client.subscribeEvents).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      await flush();
    });
    expect(container.textContent).toContain('Persisted answer');
    expect(container.textContent).not.toContain('Temporary history failure');
    expect(mocks.client.getTranscript).toHaveBeenCalledTimes(2);
    expect(mocks.client.subscribeEvents).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ lastEventId: 2 }),
    );
    expect(mocks.client.createSession).not.toHaveBeenCalled();
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });

  it('aborts a waiting initial snapshot retry when the selection changes', async () => {
    vi.useFakeTimers();
    mocks.client.getTranscript.mockRejectedValueOnce(
      new TypeError('Temporary history failure'),
    );
    await render('s1');
    await render('s2');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
      await flush();
    });
    expect(mocks.client.getTranscript.mock.calls.map(([id]) => id)).toEqual([
      's1',
      's2',
    ]);
    expect(mocks.client.subscribeEvents).toHaveBeenCalledTimes(1);
    expect(mocks.client.subscribeEvents).toHaveBeenCalledWith(
      's2',
      expect.objectContaining({ lastEventId: 2 }),
    );
  });

  it('backs off when gap recovery fails instead of repeatedly requesting the same missing range', async () => {
    vi.useFakeTimers();
    mocks.client.getTranscript
      .mockResolvedValueOnce({
        events: [event(1, 'Before gap')],
        lastEventId: 1,
      })
      .mockRejectedValueOnce(new TypeError('Recovery temporarily unavailable'))
      .mockResolvedValue({
        events: [event(1, 'Restored history')],
        lastEventId: 1,
      });
    const gapStream = async function* () {
      yield { ...event(2, ''), type: 'stream_gap' };
    };
    mocks.client.subscribeEvents
      .mockImplementationOnce(gapStream)
      .mockImplementationOnce(gapStream);
    await render('s1');
    expect(container.textContent).toContain('Recovery temporarily unavailable');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2999);
      await flush();
    });
    expect(mocks.client.subscribeEvents).toHaveBeenCalledTimes(1);
    expect(mocks.client.getTranscript).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await flush();
    });
    expect(container.textContent).toContain('Restored history');
    expect(mocks.client.getTranscript).toHaveBeenCalledTimes(3);
  });

  it('prefers the terminal stop reason over a later transient error and keeps it after the transient clears', async () => {
    // Pin the poller's first-rung failure delay to its maximum so the
    // recovering read lands after both positional alert checks.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.999999);
    vi.useFakeTimers();
    try {
      mocks.client.getSession
        .mockResolvedValueOnce(summary('s1'))
        .mockRejectedValueOnce(
          new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
        )
        .mockResolvedValue(summary('s1'));
      mocks.client.subscribeEvents
        .mockImplementationOnce(async function* () {
          yield event(3, 'still streaming');
          await new Promise((resolve) => setTimeout(resolve, 3_500));
          throw new JavaManagedAgentHttpError(
            502,
            'bad_gateway',
            'Bad gateway',
          );
        })
        .mockImplementationOnce(async function* (
          _id: string,
          opts: { signal: AbortSignal },
        ) {
          yield event(4, 'resumed after the stop');
          await new Promise<void>((resolve) => {
            if (opts.signal.aborted) resolve();
            else
              opts.signal.addEventListener('abort', () => resolve(), {
                once: true,
              });
          });
        });
      await render('s1');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500);
        await flush();
      });
      expect(messageErrorTexts()).toContain('Not found');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_500);
        await flush();
      });
      expect(messageErrorTexts()).toContain('Not found');
      expect(
        container.querySelector('[data-testid="messages"]')?.textContent,
      ).toContain('resumed after the stop');
    } finally {
      random.mockRestore();
    }
  });

  it.each([false, true])(
    'announces a list failure once when interactive is %s',
    async (interactive) => {
      mocks.client.listSessions.mockRejectedValue(
        new Error('History unavailable'),
      );
      await render('s1', 'en', provider, undefined, interactive);
      // The alert wraps both the sentence and its retry button, so its
      // textContent carries the button label too; assert the sentence and the
      // single-alert property separately rather than the concatenation.
      const alerts = [...container.querySelectorAll('[role="alert"]')];
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.textContent).toContain(
        'Managed sessions could not be loaded.',
      );
      expect(alerts[0]!.textContent).not.toContain('History unavailable');
      expect(container.textContent).not.toContain('History unavailable');
      expect(container.querySelector('nav [role="alert"]')).not.toBeNull();
    },
  );

  it('keeps an HTTP list failure retryable and does not present it as an empty list', async () => {
    mocks.client.listSessions
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(
          500,
          'internal',
          'Managed Agent request failed (500)',
          'request-list-500',
        ),
      )
      .mockResolvedValueOnce({ sessions: [] });

    await render(undefined);

    const alert = container.querySelector<HTMLElement>('nav [role="alert"]');
    expect(alert?.textContent).toContain(
      'Managed sessions could not be loaded.',
    );
    expect(alert?.textContent).toContain(
      'HTTP 500 · internal · Request ID: request-list-500',
    );
    expect(container.textContent).not.toContain('No managed tasks yet.');

    await click('Retry loading sessions');

    expect(mocks.client.listSessions).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain(
      'Managed sessions could not be loaded.',
    );
    expect(container.textContent).toContain('No managed tasks yet.');
  });

  it.each(['History unavailable', 'Not found'])(
    'keeps distinct detail errors alongside an inactive navigation alert: %s',
    async (detailError) => {
      mocks.client.listSessions.mockRejectedValue(
        new Error('History unavailable'),
      );
      mocks.client.getSession.mockRejectedValue(
        new JavaManagedAgentHttpError(404, 'session_not_found', detailError),
      );
      await render('s1', 'en', provider, undefined, false);
      // The list-failure alert also wraps its retry button, so match the
      // sentences it must carry instead of the concatenated textContent.
      const alertTexts = [...container.querySelectorAll('[role="alert"]')].map(
        (element) => element.textContent ?? '',
      );
      expect(alertTexts).toHaveLength(1);
      expect(alertTexts.join('\n')).toContain(
        'Managed sessions could not be loaded.',
      );
      expect(messageErrorTexts()).toEqual([detailError]);
    },
  );

  it('keeps a new submit retry when an earlier turn failed with the same message', async () => {
    const message = 'Failed to fetch';
    mocks.client.getTranscript.mockResolvedValue({
      events: [{ ...event(1, ''), type: 'failed', data: { message } }],
      lastEventId: 1,
    });
    mocks.client.submitPrompt.mockRejectedValueOnce(new TypeError(message));
    await render('s1', 'zh-CN');
    await input('Try again');
    await click('Send');

    expect(messageErrorTexts()).toEqual([message, `发送消息失败\n${message}`]);
    expect(messageErrors()[1].retryable).toBe(true);
  });

  it('shows a fresh action error alongside a sticky terminal stop', async () => {
    vi.useFakeTimers();
    mocks.client.getSession
      .mockResolvedValueOnce(summary('s1'))
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      )
      .mockResolvedValue(summary('s1'));
    await render('s1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
      await flush();
    });
    expect(messageErrorTexts()).toContain('Not found');
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new JavaManagedAgentHttpError(409, 'turn_active', 'Busy', 'req-409'),
    );
    await input('Is anything there?');
    await click('Send');
    await act(async () => {
      await flush();
    });
    const alerts = messageErrorTexts();
    const actionError =
      'Failed to send message\nBusy\nHTTP 409 · turn_active · Request ID: req-409';
    expect(alerts).toEqual(['Not found', actionError]);
    const actionId = messageErrors().find(
      (message) => message.content === actionError,
    )!.id;
    // 读取恢复后移除停止原因，但仍存在的操作错误保留稳定消息 ID。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
      await flush();
    });
    expect(messageErrorTexts()).toEqual([actionError]);
    expect(messageErrors()[0].id).toBe(actionId);
    await render('s1', 'en', provider, undefined, false);
    expect(container.querySelector('nav [role="alert"]')?.textContent).toBe(
      actionError,
    );
  });

  it('shows a failed older-page fetch alongside a sticky terminal stop', async () => {
    vi.useFakeTimers();
    mocks.client.getSession
      .mockResolvedValueOnce(summary('s1'))
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      )
      .mockResolvedValue(summary('s1'));
    mocks.client.getTranscript
      .mockResolvedValueOnce({
        events: [event(1, 'Persisted answer')],
        olderCursor: '1',
        lastEventId: 1,
      })
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(500, 'internal', 'History unavailable'),
      );
    await render('s1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
      await flush();
    });
    expect(messageErrorTexts()).toContain('Not found');
    await click('Older history');
    const alerts = messageErrorTexts();
    expect(alerts).toContain('Not found');
    expect(alerts).toContain('History unavailable');
  });

  it('renders one system error when the action error repeats the standing verdict', async () => {
    vi.useFakeTimers();
    mocks.client.getSession
      .mockResolvedValueOnce(summary('s1'))
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      )
      .mockResolvedValue(summary('s1'));
    await render('s1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
      await flush();
    });
    expect(messageErrorTexts()).toContain('Not found');
    // The same server condition fails the page action: the message must
    // not be announced twice.
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
    );
    await input('Is anything there?');
    await click('Send');
    const alerts = messageErrorTexts();
    expect(alerts).toEqual([
      'Failed to send message\nNot found\nHTTP 404 · session_not_found',
    ]);
    // 后续读取恢复时，同一错误保留消息 ID，避免重复追加消息。
    const standingId = messageErrors()[0].id;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
      await flush();
    });
    const healed = messageErrorTexts();
    expect(healed).toEqual(alerts);
    expect(messageErrors()[0].id).toBe(standingId);
  });

  it('renders one system error when the failed older-page fetch repeats the standing verdict', async () => {
    vi.useFakeTimers();
    mocks.client.getSession
      .mockResolvedValueOnce(summary('s1'))
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      )
      .mockResolvedValue(summary('s1'));
    mocks.client.getTranscript
      .mockResolvedValueOnce({
        events: [event(1, 'Persisted answer')],
        olderCursor: '1',
        lastEventId: 1,
      })
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(404, 'session_not_found', 'Not found'),
      );
    await render('s1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
      await flush();
    });
    expect(messageErrorTexts()).toContain('Not found');
    // The failed page fetch carries the same message the verdict already
    // shows: it must not be announced twice.
    await click('Older history');
    const alerts = messageErrorTexts();
    expect(alerts).toEqual(['Not found']);
  });

  it('renders one system error when the action error repeats the standing stream failure', async () => {
    vi.useFakeTimers();
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      yield event(3, 'still streaming');
      throw new JavaManagedAgentHttpError(502, 'bad_gateway', 'Bad gateway');
    });
    await render('s1');
    await act(async () => {
      await flush();
    });
    expect(messageErrorTexts()).toContain('Bad gateway');
    // The user's Send fails with the same message the stream leg already
    // shows: it must not be announced twice.
    mocks.client.submitPrompt.mockRejectedValueOnce(
      new JavaManagedAgentHttpError(502, 'bad_gateway', 'Bad gateway'),
    );
    await input('Is anything there?');
    await click('Send');
    const alerts = messageErrorTexts();
    expect(alerts).toEqual([
      'Failed to send message\nBad gateway\nHTTP 502 · bad_gateway',
    ]);
  });

  it('merges a gapped stream with a durable snapshot and keeps paged history', async () => {
    vi.useFakeTimers();
    let deliverGap!: () => void;
    const gapGate = new Promise<void>((resolve) => {
      deliverGap = resolve;
    });
    mocks.client.getTranscript
      .mockResolvedValueOnce({
        events: [event(3, 'Recent')],
        olderCursor: '3',
        lastEventId: 3,
      })
      .mockResolvedValueOnce({
        events: [
          {
            ...event(1, ''),
            type: 'accepted',
            data: { prompt: [{ type: 'text', text: 'Original question' }] },
          },
          event(2, 'Earlier '),
        ],
        olderCursor: '1',
        lastEventId: 3,
      })
      // The gap resync's snapshot window sits right above the paged page,
      // and older events still exist below it.
      .mockResolvedValue({
        events: [event(3, 'Recent'), event(4, ' New')],
        olderCursor: '3',
        lastEventId: 4,
      });
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      await gapGate;
      yield { ...event(3, ''), type: 'stream_gap' };
    });
    await render('s1');
    await click('Older history');
    expect(container.textContent).toContain('Original question');
    await act(async () => {
      deliverGap();
      await vi.advanceTimersByTimeAsync(1);
      await flush();
    });
    // The paged page survives the gap resync; wholesale replacement would
    // drop it.
    expect(container.textContent).toContain('Original question');
    expect(container.textContent).toContain('Earlier');
    expect(container.textContent).toContain('Recent New');
    expect(
      [...document.body.querySelectorAll('button')].some(
        (n) => n.textContent === 'Older history',
      ),
    ).toBe(true);
  });

  it('deduplicates replay and merges a gapped stream with a durable snapshot', async () => {
    vi.useFakeTimers();
    mocks.client.getTranscript
      .mockResolvedValueOnce({ events: [event(1, 'First')], lastEventId: 1 })
      .mockResolvedValue({
        events: [event(1, 'First'), event(2, ' second'), event(3, ' restored')],
        lastEventId: 3,
      });
    mocks.client.subscribeEvents.mockImplementationOnce(async function* () {
      yield event(1, 'First');
      yield event(2, ' second');
      yield { ...event(3, ''), type: 'stream_gap' };
    });
    await render('s1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
      await flush();
    });
    const rendered =
      container.querySelector('[data-testid="messages"]')?.textContent ?? '';
    expect(rendered).toContain('First second restored');
    // Count/sensitive: an append-instead-of-replace snapshot yields
    // `First secondFirst second restored` and still satisfies a plain
    // toContain — so does a replayed prefix with the gap guard removed.
    expect(rendered.split('First second').length - 1).toBe(1);
    expect(container.textContent).not.toContain('FirstFirst');
    expect(mocks.client.getTranscript).toHaveBeenCalledTimes(2);
    for (const [, options] of mocks.client.getTranscript.mock.calls) {
      expect(options.limit).toBe(100);
    }
    expect(mocks.client.subscribeEvents).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ lastEventId: 3 }),
    );
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });
  it('keeps an open output panel mounted while refreshing the session', async () => {
    const ready = summary('s1', {
      capabilities: { canSend: true, canCancel: false, artifacts: true },
    });
    mocks.client.getSession.mockResolvedValue(ready);
    const listArtifacts = vi.fn().mockResolvedValue({
      data: [{ artifact, access: { can_read_content: true } }],
      hasMore: false,
      nextCursor: null,
    });
    const readRange = vi
      .fn()
      .mockResolvedValue(new TextEncoder().encode('hello'));
    provider = {
      ...provider,
      toolResults: {
        canDownload: false,
        getResult: vi.fn(),
        listArtifacts,
        getArtifact: vi
          .fn()
          .mockResolvedValue({ artifact, access: { can_read_content: true } }),
        readRange,
        downloadArtifact: vi.fn(),
      },
    };
    await render('s1');
    const click = async (label: string) => {
      const button = [...document.body.querySelectorAll('button')].find(
        (n) => n.textContent === label,
      );
      expect(button).toBeTruthy();
      await act(async () => {
        button!.click();
        await flush();
      });
    };
    await click('Outputs');
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    let complete!: (value: ManagedAgentSessionSummary) => void;
    mocks.client.getSession.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionSummary>((resolve) => {
          complete = resolve;
        }),
    );
    await click('Refresh');
    const during = document.body.querySelector('[role="dialog"]') !== null;
    await act(async () => {
      complete(ready);
      await flush();
    });
    expect(during).toBe(true);
    expect(listArtifacts).toHaveBeenCalledTimes(1);
    expect(readRange).toHaveBeenCalledTimes(1);
    mocks.client.getSession.mockResolvedValueOnce(summary('s1'));
    await click('Refresh');
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    mocks.client.getSession.mockImplementationOnce(
      () =>
        new Promise<ManagedAgentSessionSummary>((resolve) => {
          complete = resolve;
        }),
    );
    await click('Refresh');
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      complete(ready);
      await flush();
    });
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  });
  it('forwards a message tool-result selection to its exact item', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: true, canCancel: false, artifacts: true },
      }),
    );
    const getResult = vi.fn().mockResolvedValue({
      result: { ...result, session_id: 's1', artifacts: [] },
      access: { can_read_content: false },
    });
    provider = {
      ...provider,
      toolResults: {
        canDownload: false,
        getResult,
        getArtifact: vi.fn(),
        listArtifacts: vi.fn(),
        readRange: vi.fn(),
        downloadArtifact: vi.fn(),
      },
    };
    await render('s1');
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((n) => n.textContent === 'Open tool output')!
        .click();
      await flush();
    });
    expect(getResult).toHaveBeenCalledWith(
      's1',
      'item-1',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('gates ComposerUsageStats and onOpenContextUsage on diagnostics capability, opens the matching tab, and aborts in-flight reads on session switch', async () => {
    // 1) Without capabilities.diagnostics: neither usage bar nor context opener mounts.
    const getContextUsage = vi.fn().mockResolvedValue(diagnosticContext);
    const getStatistics = vi.fn().mockResolvedValue(diagnosticStats);
    provider = {
      ...provider,
      diagnostics: {
        getContextUsage,
        getStatistics,
        getResources: vi.fn().mockResolvedValue(diagnosticResources),
        listAgentTrace: vi.fn().mockResolvedValue(diagnosticTrace),
      },
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s0', {
        capabilities: { canSend: true, canCancel: false, diagnostics: false },
      }),
    );
    await render('s0');
    expect(
      container.querySelector('[data-web-shell-composer-usage]'),
    ).toBeNull();
    expect(mocks.editorProps?.onOpenContextUsage).toBeUndefined();
    expect(getStatistics).not.toHaveBeenCalled();

    // 2) With capabilities.diagnostics=true: ComposerUsageStats renders real
    // usage and opens Statistics tab; onOpenContextUsage opens Context tab.
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        capabilities: { canSend: true, canCancel: false, diagnostics: true },
      }),
    );
    await render('s1');
    await act(async () => {
      await flush();
    });
    const usageBar = container.querySelector('[data-web-shell-composer-usage]');
    expect(usageBar).not.toBeNull();
    expect(usageBar?.textContent).toContain('110 tok');
    expect(usageBar?.textContent).toContain('20% cache hit');
    expect(usageBar?.textContent).toContain('10 tok/s');
    expect(usageBar?.textContent).not.toContain('turn');
    expect(mocks.editorProps?.onOpenContextUsage).toBeTypeOf('function');

    await act(async () => {
      usageBar!.querySelector('button')!.click();
      await flush();
    });
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const usageTab = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ].find((tab) => tab.textContent === 'Usage & Time');
    expect(usageTab?.getAttribute('aria-selected')).toBe('true');
    expect(getContextUsage).not.toHaveBeenCalled();

    // Close dialog via Escape, then open via onOpenContextUsage -> the shared
    // right panel's Context Usage tab (S5), not the diagnostics dialog.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await flush();
    });
    await act(async () => {
      mocks.editorProps?.onOpenContextUsage?.();
      await flush();
    });
    const contextTab = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ].find((tab) => tab.textContent === 'Context Usage');
    expect(contextTab?.getAttribute('aria-selected')).toBe('true');
    expect(getContextUsage).toHaveBeenCalledTimes(1);
    // The diagnostics dialog stays closed; the header button keeps its label.
    expect(
      [...document.querySelectorAll('[role="dialog"]')].some((dialog) =>
        dialog.textContent?.includes('Session diagnostics'),
      ),
    ).toBe(false);

    // 3) Switching sessions aborts an in-flight getStatistics request and hides
    // the usage bar when the target session does not advertise diagnostics.
    let capturedSignal: AbortSignal | undefined;
    getStatistics.mockImplementationOnce((_id, options) => {
      capturedSignal = options.signal;
      return new Promise(() => {});
    });
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        capabilities: {
          canSend: true,
          canCancel: false,
          diagnostics: id === 's2',
        },
      }),
    );
    await render('s2');
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);
    await render('s3');
    expect(capturedSignal?.aborted).toBe(true);
    expect(
      container.querySelector('[data-web-shell-composer-usage]'),
    ).toBeNull();
    expect(mocks.editorProps?.onOpenContextUsage).toBeUndefined();
  });

  it('shows an optimistic bubble before createSession resolves and clears it on session switch', async () => {
    let resolveCreate!: (v: { sessionId: string; turnId: string }) => void;
    mocks.client.createSession.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveCreate = r;
        }),
    );
    await render(undefined);
    await act(async () => {
      mocks.editorProps?.onSubmit('managed welcome hello');
    });
    expect(
      mocks.messageListProps?.messages.some(
        (m) => m.role === 'user' && m.content === 'managed welcome hello',
      ),
    ).toBe(true);
    await render('s1');
    await render(undefined);
    expect(
      mocks.messageListProps?.messages.some(
        (m) => m.role === 'user' && m.content === 'managed welcome hello',
      ),
    ).toBe(false);
    resolveCreate({ sessionId: 'created', turnId: 't-late' });
  });

  it('renders ManagedUserMessageQueue in ComposerStatusStack above the composer with a non-stretched Resume button', async () => {
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        capabilities: {
          canSend: true,
          canCancel: false,
          userMessages: true,
        },
      }),
    );
    const command = vi.fn().mockResolvedValue({
      paused: false,
      messages: [],
    });
    provider.userMessages = {
      query: vi.fn().mockResolvedValue({
        paused: true,
        messages: [
          {
            id: 'umsg_1',
            sequence: 1,
            revision: 1,
            state: 'queued',
            input: [{ type: 'text', text: 'Follow-up after review' }],
          },
        ],
      }),
      command,
    };

    await render('s1');

    const stack = container.querySelector<HTMLElement>(
      '[data-testid="composer-status-stack"][data-has-queued="true"]',
    );
    const queue = stack?.querySelector<HTMLElement>(
      'section[data-web-shell-queued-prompts]',
    );
    const editor = container.querySelector<HTMLElement>(
      '[data-managed-composer-scope]',
    );
    expect(stack).not.toBeNull();
    expect(queue).not.toBeNull();
    expect(editor).not.toBeNull();
    expect(
      stack!.compareDocumentPosition(editor!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Composer wrapper must not apply flex-col stretching over direct children.
    expect(stack!.parentElement?.className).not.toContain('flex-col');

    const resumeBtn = [...queue!.querySelectorAll('button')].find(
      (btn) => btn.textContent === 'Continue sending',
    );
    expect(resumeBtn).toBeDefined();
    expect(resumeBtn?.dataset.variant).toBe('secondary');
    expect(resumeBtn?.dataset.size).toBe('xs');
    expect(resumeBtn?.parentElement).not.toBe(queue);

    await act(async () => {
      resumeBtn!.click();
      await flush();
    });
    expect(command).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ action: 'resume' }),
      expect.anything(),
    );
  });

  it('exposes permission rules through the composer approval menu instead of a standalone footer button', async () => {
    let currentRules = { allow: ['Read'], ask: [], deny: [] };
    let currentRevision = 0;
    mocks.client.getSession.mockImplementation(async (id: string) =>
      summary(id, {
        approvalMode: 'default',
        approvalRevision: currentRevision,
        capabilities: {
          canSend: true,
          canCancel: false,
          approvalModeChange: true,
        },
      }),
    );
    const submitApproval = vi.fn(async (_id, request) => {
      currentRevision += 1;
      currentRules = request.permissionRules ?? currentRules;
      return {
        sessionId: 's1',
        approvalMode: request.approvalMode,
        approvalRevision: currentRevision,
        permissionRules: currentRules,
        replayed: false,
      };
    });
    provider.approvalChange = {
      queryOptions: vi.fn(async () => ({
        supported: true,
        approvalMode: 'default',
        approvalRevision: currentRevision,
        availableApprovalModes: ['default', 'auto-edit', 'yolo'],
        permissionRulesSupported: true,
        permissionRules: currentRules,
      })),
      submit: submitApproval,
    };

    await render('s1');

    // No standalone Permission rules button sits in composerFooter.
    expect(
      [...container.querySelectorAll('button')].find(
        (btn) => btn.textContent === 'Permission rules',
      ),
    ).toBeUndefined();

    expect(mocks.editorProps?.approvalMenuAction).toMatchObject({
      label: 'Permission rules',
      badge: 1,
      disabled: false,
    });

    await act(async () => {
      mocks.editorProps!.approvalMenuAction!.onSelect();
      await flush();
    });

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const denyTextarea = dialog!.querySelectorAll('textarea')[2]!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(denyTextarea, 'Bash(rm *)');
      denyTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      dialog!
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await flush();
    });

    expect(submitApproval).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        approvalMode: 'default',
        expectedRevision: 0,
        permissionRules: { allow: ['Read'], ask: [], deny: ['Bash(rm *)'] },
      }),
      expect.anything(),
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.editorProps?.approvalMenuAction?.badge).toBe(2);
  });
});
