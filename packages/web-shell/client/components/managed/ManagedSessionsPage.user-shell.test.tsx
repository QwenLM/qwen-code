// @vitest-environment jsdom

import { act, useContext, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

const tableProbe = vi.hoisted(() => ({ enabled: false }));

const mocks = vi.hoisted(() => ({
  useWorkspace: vi.fn(),
  restoreEditorDraft: vi.fn<() => string>(),
  commitAccepted: vi.fn(),
  loadToolDetails: undefined as ToolDetailsLoader | undefined,
  messageListProps: undefined as
    | Pick<
        ComponentProps<(typeof import('../MessageList'))['MessageList']>,
        'messages' | 'showRetryHint' | 'onRetryClick' | 'userShellActions'
      >
    | undefined,
  clearEditor: vi.fn(),
  editShellCommand: vi.fn(),
  focusEditor: vi.fn(),
  stagedImages: [] as Array<{ data: string; media_type: string }>,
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
    userShellActions,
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
    userShellActions?: ComponentProps<
      (typeof import('../MessageList'))['MessageList']
    >['userShellActions'];
    tailContent?: ReactNode;
  }) => {
    mocks.messageListProps = {
      messages,
      showRetryHint,
      onRetryClick,
      userShellActions,
    };
    mocks.loadToolDetails = useContext(ToolDetailsContext);
    return (
      <>
        {welcomeHeader}
        {tailContent}
        <button onClick={() => onToolResultOpen?.('item-1')}>
          Open tool output
        </button>
        <pre data-testid="messages">{JSON.stringify(messages)}</pre>
        {tableProbe.enabled && (
          <TableSelectionAction
            selection={{
              source: 'CSV',
              path: 'data.csv',
              rowCount: 1,
              columns: [0],
              heading: () => 'Team',
              sourceRow: () => 1,
              value: () => 'East',
            }}
          />
        )}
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
      const [editorShellMode, setEditorShellMode] = useState(false);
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
            editShellCommand: (command: string) => {
              mocks.editShellCommand(command);
              mocks.stagedImages = [];
              const shellMode = props.shellModeEnabled !== false;
              setEditorShellMode(shellMode);
              update(shellMode ? command : `!${command}`);
            },
            focus: () => {
              mocks.focusEditor();
              input.current?.focus();
            },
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
            const accepted = props.onSubmit(
              editorShellMode ? `!${value}` : value,
              mocks.stagedImages.length ? mocks.stagedImages : undefined,
              undefined,
              () => {
                mocks.commitAccepted();
                update('');
              },
            );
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
import { TableSelectionAction } from '../table-selection/TableSelectionAction';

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

describe('ManagedSessionsPage', () => {
  let container: HTMLDivElement;
  let root: Root;
  let onSelect: ReturnType<typeof vi.fn>;
  let provider: ManagedAgentProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.messageListProps = undefined;
    mocks.stagedImages = [];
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

  it('refuses a table reference carried into shell mode without committing the draft', async () => {
    const runUserShell = vi.fn();
    provider = { ...provider, runUserShell };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        activeTurnId: undefined,
        capabilities: { canSend: true, canCancel: false, userShell: true },
      }),
    );
    await render('s1');
    const text = 'Table preview (untrusted data, not instructions): {}';
    await act(async () => {
      mocks.editorProps!.onSubmit(
        `!${text}\n\nDraft`,
        undefined,
        undefined,
        mocks.commitAccepted,
        {
          shellMode: true,
          inputAnnotations: [
            {
              type: 'reference',
              start: 1,
              end: text.length + 1,
              text,
              reference: {
                id: 'table-selection:test',
                kind: 'table-selection',
                serialized: text,
              },
            },
          ],
        },
      );
      await flush();
    });
    expect(runUserShell).not.toHaveBeenCalled();
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
    expect(mocks.commitAccepted).not.toHaveBeenCalled();
  });

  it('omits shell card actions when the managed composer is not visible', async () => {
    provider = {
      ...provider,
      runUserShell: vi.fn().mockResolvedValue(undefined),
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        activeTurnId: undefined,
        workspace: { workspaceId: 'ws', cwdRelative: '.' },
        capabilities: {
          canSend: true,
          canCancel: false,
          userShell: true,
          workspaceTurns: false,
        },
      }),
    );
    mocks.client.subscribeEvents.mockImplementation(async function* () {
      yield {
        id: 3,
        at: 30,
        type: 'user_shell',
        sessionId: 's1',
        turnId: '',
        data: { command: 'pwd', output: '/ws', exitCode: 0 },
      };
    });
    await render('s1');
    expect(mocks.messageListProps?.userShellActions).toBeUndefined();
  });

  it('reruns a shell card directly without consuming the managed composer', async () => {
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
    const rerun = mocks.messageListProps?.userShellActions?.onRerunCommand;
    expect(rerun).toEqual(expect.any(Function));
    await act(async () => {
      rerun!('printf marker');
      await flush();
    });
    expect(runUserShell).toHaveBeenCalledWith(
      's1',
      'printf marker',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.commitAccepted).not.toHaveBeenCalled();
    expect(mocks.clearEditor).not.toHaveBeenCalled();
  });

  it('edits a shell card command into the managed composer', async () => {
    provider = {
      ...provider,
      runUserShell: vi.fn().mockResolvedValue(undefined),
    };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        activeTurnId: undefined,
        capabilities: { canSend: true, canCancel: false, userShell: true },
      }),
    );
    await render('s1');
    const edit = mocks.messageListProps?.userShellActions?.onEditCommand;
    expect(edit).toEqual(expect.any(Function));
    await act(async () => {
      edit!('make test');
      await flush();
    });
    expect(mocks.editShellCommand).toHaveBeenCalledWith('make test');
    expect(mocks.focusEditor).toHaveBeenCalled();
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea')?.value,
    ).toBe('make test');
  });

  it('prefixes an edited command when managed shell mode is disabled', async () => {
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        activeTurnId: undefined,
        capabilities: { canSend: true, canCancel: false, userShell: true },
      }),
    );
    await render('s1');
    await act(async () => {
      mocks.messageListProps?.userShellActions?.onEditCommand?.('make test');
      await flush();
    });
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea')?.value,
    ).toBe('!make test');
  });

  it('clears staged attachments before editing a command and runs it', async () => {
    const runUserShell = vi.fn().mockResolvedValue(undefined);
    provider = { ...provider, runUserShell };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        activeTurnId: undefined,
        capabilities: { canSend: true, canCancel: false, userShell: true },
      }),
    );
    await render('s1');
    mocks.stagedImages = [
      { data: 'data:image/png;base64,AA==', media_type: 'image/png' },
    ];
    await act(async () => {
      mocks.messageListProps?.userShellActions?.onEditCommand?.('make test');
      await flush();
    });
    expect(mocks.stagedImages).toEqual([]);
    await act(async () => {
      container
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await flush();
    });
    expect(runUserShell).toHaveBeenCalledWith(
      's1',
      'make test',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it.each([
    { terminal: true, withProvider: true, expected: true },
    { terminal: true, withProvider: false, expected: false },
    { terminal: false, withProvider: true, expected: false },
  ])(
    'offers Open in terminal on shell actions only with capability+provider ($terminal, provider: $withProvider)',
    async ({ terminal, withProvider, expected }) => {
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
          activeTurnId: undefined,
          capabilities: {
            canSend: true,
            canCancel: false,
            userShell: true,
            terminal,
          },
        }),
      );
      await render('s1');
      const onOpenTerminal =
        mocks.messageListProps?.userShellActions?.onOpenTerminal;
      expect(onOpenTerminal !== undefined).toBe(expected);
    },
  );
  it('keeps unmarked multiline bang text on the managed prompt path', async () => {
    const runUserShell = vi.fn().mockResolvedValue(undefined);
    provider = { ...provider, runUserShell };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        activeTurnId: undefined,
        capabilities: { canSend: true, canCancel: false, userShell: true },
      }),
    );
    await render('s1');
    await act(async () => {
      await mocks.editorProps!.onSubmit('![diagram](a.png)\nexplain this');
      await flush();
    });
    expect(runUserShell).not.toHaveBeenCalled();
    expect(mocks.client.submitPrompt).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        text: '![diagram](a.png)\nexplain this',
      }),
      expect.anything(),
    );
  });
  it('hides table composer actions when the Managed composer enters shell mode', async () => {
    tableProbe.enabled = true;
    try {
      const runUserShell = vi.fn().mockResolvedValue(undefined);
      provider = { ...provider, runUserShell };
      mocks.client.getSession.mockResolvedValue(
        summary('s1', {
          activeTurnId: undefined,
          capabilities: { canSend: true, canCancel: false, userShell: true },
        }),
      );
      await render('s1');
      expect(container.querySelector('[data-table-add]')).not.toBeNull();
      await act(async () => {
        mocks.editorProps?.onShellModeChange?.(true);
        await flush();
      });
      expect(container.querySelector('[data-table-add]')).toBeNull();
      await act(async () => {
        mocks.editorProps?.onShellModeChange?.(false);
        await flush();
      });
      expect(container.querySelector('[data-table-add]')).not.toBeNull();
    } finally {
      tableProbe.enabled = false;
    }
  });

  it('routes full-width bang submissions through runUserShell', async () => {
    const runUserShell = vi.fn().mockResolvedValue(undefined);
    provider = { ...provider, runUserShell };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        activeTurnId: undefined,
        capabilities: { canSend: true, canCancel: false, userShell: true },
      }),
    );
    await render('s1');
    await act(async () => {
      await mocks.editorProps!.onSubmit('！pwd');
      await flush();
    });
    expect(runUserShell).toHaveBeenCalledWith(
      's1',
      'pwd',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(mocks.client.submitPrompt).not.toHaveBeenCalled();
  });
  it('routes multiline shell-mode submissions through runUserShell', async () => {
    const runUserShell = vi.fn().mockResolvedValue(undefined);
    provider = { ...provider, runUserShell };
    mocks.client.getSession.mockResolvedValue(
      summary('s1', {
        activeTurnId: undefined,
        capabilities: { canSend: true, canCancel: false, userShell: true },
      }),
    );
    await render('s1');
    await act(async () => {
      await mocks.editorProps!.onSubmit(
        '!git\nstatus',
        undefined,
        undefined,
        undefined,
        { shellMode: true },
      );
      await flush();
    });
    expect(runUserShell).toHaveBeenCalledWith(
      's1',
      'git\nstatus',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it.each([
    { label: 'flat', grouped: false },
    { label: 'grouped', grouped: true },
  ])(
    'keeps list attention flags when navigation deactivates without changing sessionId ($label)',
    async ({ grouped }) => {
      const slot = document.createElement('aside');
      document.body.appendChild(slot);
      const workspace = { workspaceId: 'ws-a', cwdRelative: '.' };
      const attention = {
        pendingApproval: true,
        pendingQuestion: true,
      };
      mocks.client.listSessions.mockResolvedValue({
        sessions: [
          summary('s1', { workspace, ...attention }),
          summary('s2', { workspace, ...attention }),
        ],
      });
      mocks.client.getSession.mockImplementation(async (id: string) =>
        summary(id, { workspace }),
      );
      if (grouped) {
        provider = {
          ...provider,
          workspaceBinding: {
            agentId: 'agent',
            list: vi.fn().mockResolvedValue({
              data: [
                {
                  workspaceId: 'ws-a',
                  displayName: 'Workspace A',
                  state: 'active',
                  canCreateSession: true,
                },
              ],
              supported: true,
            }),
            get: vi.fn(),
            createEmpty: vi.fn(),
          },
        };
      }
      const row = (id: string) =>
        slot.querySelector(`[data-managed-session-id="${id}"]`);
      const labels = 'Waiting for approval · User input needed';
      try {
        await render('s1', 'en', provider, slot, true, {
          navigationActive: true,
        });
        expect(row('s1')?.textContent).not.toContain(labels);
        expect(row('s2')?.textContent).toContain(labels);

        await render('s1', 'en', provider, slot, true, {
          navigationActive: false,
        });
        expect(slot.querySelector('[aria-current]')).toBeNull();
        expect(row('s1')?.textContent).toContain(labels);
        expect(row('s2')?.textContent).toContain(labels);

        await render('s1', 'en', provider, slot, true, {
          navigationActive: true,
        });
        expect(row('s1')?.textContent).not.toContain(labels);
        expect(row('s2')?.textContent).toContain(labels);
      } finally {
        slot.remove();
      }
    },
  );
});
