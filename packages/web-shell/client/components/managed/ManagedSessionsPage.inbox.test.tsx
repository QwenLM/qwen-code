// @vitest-environment jsdom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type {
  ManagedAgentPendingAction,
  ManagedAgentPendingPermissionAction,
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { getManagedClientId } from './managed-session-storage';
import { stubMatchMedia } from './managed-right-panel.test-helpers';
import {
  makeManagedSessionSummary as makeSummary,
  makeManagedSessionTranscript as makeTranscript,
} from './managed-sessions-page.test-helpers';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ capabilities: { features: [] } }),
  isAgentTool: () => false,
}));

const captured = vi.hoisted(() => ({
  messageListProps: undefined as Record<string, unknown> | undefined,
  editorProps: undefined as Record<string, unknown> | undefined,
}));

vi.mock('../MessageList', () => ({
  MessageList: (props: Record<string, unknown>) => {
    captured.messageListProps = props;
    return <div data-testid="mock-message-list" />;
  },
}));

vi.mock('../ChatEditor', async () => {
  const { forwardRef } = await import('react');
  return {
    ChatEditor: forwardRef((props: Record<string, unknown>, _ref) => {
      captured.editorProps = props;
      return <div data-testid="mock-chat-editor" />;
    }),
  };
});

import { ManagedSessionsPage } from './ManagedSessionsPage';
import { ManagedGatewayContext } from './ManagedStandaloneSidebar';

const action: ManagedAgentPendingPermissionAction = {
  kind: 'permission',
  actionId: 'edit-inbox',
  sessionId: 'session-1',
  turnId: 'turn-1',
  functionCallId: 'call-1',
  toolName: 'NewEdit',
  inputRevision: 1,
  policyRevision: 'policy-1',
  expiresAt: Date.now() + 3_600_000,
  options: [{ id: 'allow', label: 'Allow' }],
};

function ownerSummary(): ManagedAgentSessionSummary {
  return makeSummary('owner', {
    phase: 'completed',
    capabilities: { actions: true, canSend: true, canCancel: false },
  });
}

function otherSummary(): ManagedAgentSessionSummary {
  return makeSummary('other', { phase: 'completed' });
}

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe('ManagedSessionsPage inbox focus recovery', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    stubMatchMedia(true);
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function makeProvider(options: {
    getSession: (sessionId: string) => Promise<ManagedAgentSessionSummary>;
    listPending: (sessionId: string) => Promise<ManagedAgentPendingAction[]>;
    owner?: ManagedAgentSessionSummary;
    getTranscript?: (sessionId: string) => Promise<
      ReturnType<typeof makeTranscript> & {
        events?: import('./managed-agent-provider').ManagedAgentSessionEvent[];
      }
    >;
    contextCompression?: ManagedAgentProvider['contextCompression'];
    approvalChange?: ManagedAgentProvider['approvalChange'];
  }) {
    return {
      storageKey: 'test-inbox-page',
      canCancel: true,
      ownerRefreshIntervalMs: 15_000,
      listSessions: vi.fn().mockResolvedValue({
        sessions: [options.owner ?? ownerSummary(), otherSummary()],
        nextCursor: undefined,
        hasMore: false,
      }),
      getSession: vi.fn(options.getSession),
      getTranscript: vi.fn(
        options.getTranscript ?? (async () => makeTranscript()),
      ),
      ...(options.contextCompression
        ? { contextCompression: options.contextCompression }
        : {}),
      ...(options.approvalChange
        ? { approvalChange: options.approvalChange }
        : {}),
      subscribeEvents: vi
        .fn()
        .mockImplementation(
          (
            _sessionId: string,
            request?: { signal?: AbortSignal; onEstablished?: () => void },
          ) => ({
            [Symbol.asyncIterator]: () => {
              request?.onEstablished?.();
              return {
                next: () =>
                  new Promise<IteratorResult<never>>((resolve) => {
                    const finish = () =>
                      resolve({ value: undefined, done: true });
                    if (request?.signal?.aborted) {
                      finish();
                      return;
                    }
                    request?.signal?.addEventListener('abort', finish, {
                      once: true,
                    });
                  }),
              };
            },
          }),
        ),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      actions: {
        listPending: vi.fn(options.listPending),
        respond: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
  }

  async function renderWithHost(
    provider: ManagedAgentProvider,
    initial = 'other',
  ) {
    const onSelect = vi.fn();
    function Host() {
      const [selected, setSelected] = useState<string | undefined>(initial);
      return (
        <ManagedSessionsPage
          sessionId={selected}
          onSelectSession={(id) => {
            onSelect(id);
            setSelected(id);
          }}
          managedAgentProvider={provider}
        />
      );
    }
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedGatewayContext.Provider value={true}>
            <Host />
          </ManagedGatewayContext.Provider>
        </I18nProvider>,
      );
      await flush();
      await vi.advanceTimersByTimeAsync(0);
    });
    return onSelect;
  }

  async function openInbox() {
    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-web-shell-pending-inbox]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
      await flush();
    });
  }

  async function openInboxAndClickAction(actionId?: string) {
    await openInbox();
    const open = document.querySelector<HTMLButtonElement>(
      actionId
        ? `[data-web-shell-managed-pending-item="${actionId}"] [data-web-shell-managed-pending-open="owner"]`
        : '[data-web-shell-managed-pending-open="owner"]',
    );
    expect(open).not.toBeNull();
    await act(async () => {
      open!.click();
      await flush();
    });
  }

  it('retires a visible approval when Inbox learns it expired without waiting for a session refresh', async () => {
    const current = { ...action, sessionId: 'owner' };
    const provider = makeProvider({
      getSession: async () => ownerSummary(),
      listPending: async () => [current],
    });
    await renderWithHost(provider, 'owner');
    const card = () =>
      container.querySelector('[data-testid="managed-approval"]');
    const editor = () =>
      container.querySelector('[data-testid="mock-chat-editor"]')!;
    expect(card()).not.toBeNull();
    expect(editor().closest('[class*="composerHidden"]')).not.toBeNull();
    vi.mocked(provider.actions!.listPending).mockResolvedValueOnce([
      { ...current, responseFailureCode: 'action_response_decision_expired' },
    ]);
    await openInbox();
    expect(card()).toBeNull();
    expect(editor().closest('[class*="composerHidden"]')).toBeNull();
    expect(provider.actions!.respond).not.toHaveBeenCalled();
  });

  it.each(['workspace_unavailable', 'invalid_action_response'])(
    'keeps the composer available when a dropped approval settles with %s',
    async (code) => {
      const current = { ...action, sessionId: 'owner' };
      const summary = ownerSummary();
      const provider = makeProvider({
        getSession: async () => ({
          ...summary,
          capabilities: { ...summary.capabilities, childAgents: true },
        }),
        listPending: async () => [current],
      });
      const op = { sessionId: 'owner', operationId: 'op-1' };
      const finish = Promise.withResolvers<void>();
      const respond = vi.mocked(provider.actions!.respond);
      respond.mockImplementationOnce(async (_, __, command) => {
        command.onAccepted?.(op);
        await finish.promise;
        const result = { ...op, status: 'failed' as const, failureCode: code };
        command.onSettlement?.(result);
        throw Object.assign(new Error(code), { code });
      });
      const listed = vi.mocked(provider.actions!.listPending);
      const hidden = () =>
        container
          .querySelector('[data-testid="mock-chat-editor"]')!
          .closest('[class*="composerHidden"]');
      await renderWithHost(provider, 'owner');
      expect(hidden()).not.toBeNull();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-option-id="allow"]')!
          .click();
        await flush();
      });
      listed.mockResolvedValueOnce([]);
      await act(async () => vi.advanceTimersByTimeAsync(3_000));
      expect(listed).toHaveBeenCalledTimes(2);
      await act(async () => finish.resolve());
      expect(hidden()).toBeNull();
      listed.mockResolvedValue([{ ...current, responseFailureCode: code }]);
      await act(async () => vi.advanceTimersByTimeAsync(3_000));
      expect(listed).toHaveBeenCalledTimes(3);
      expect(respond).toHaveBeenCalledTimes(1);
      expect(hidden()).toBeNull();
      expect(
        container.querySelector('[data-testid="managed-approval"]'),
      ).toBeNull();
    },
  );

  it('allows the original view to retry after another view confirms failed delivery', async () => {
    const current = { ...action, sessionId: 'owner' };
    const provider = makeProvider({
      getSession: async () => ownerSummary(),
      listPending: async () => [current],
    });
    const op = { sessionId: 'owner', operationId: 'op-1' };
    const respond = vi.mocked(provider.actions!.respond);
    respond
      .mockImplementationOnce(async (_, __, command) => {
        command.onAccepted?.(op);
        throw new Error('timeout');
      })
      .mockImplementationOnce(async (_, __, command) => {
        command.onAccepted?.(op);
        command.onSettlement?.({ ...op, status: 'completed' });
      });
    const actions = provider.actions!;
    const confirm = vi.fn<NonNullable<typeof actions.confirmResponse>>(
      async (_, __, command) => {
        command.onAccepted?.(op);
        command.onSettlement?.({ ...op, status: 'failed' });
        throw Object.assign(new Error('delivery'), {
          code: 'action_response_delivery_failed',
        });
      },
    );
    actions.confirmResponse = confirm;
    const show = (second: boolean) =>
      act(async () => {
        root.render(
          <I18nProvider language="en">
            {['A', ...(second ? ['B'] : [])].map((id) => (
              <ManagedSessionsPage
                key={id}
                sessionId="owner"
                onSelectSession={vi.fn()}
                managedAgentProvider={provider}
              />
            ))}
          </I18nProvider>,
        );
        await flush();
      });
    const allow = (index: number) =>
      act(async () => {
        const buttons = container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="managed-approval"] [data-option-id="allow"]',
        );
        expect(buttons[index]!.disabled).toBe(false);
        buttons[index]!.click();
        await flush();
      });
    await show(false);
    await allow(0);
    await show(true);
    await allow(1);
    expect(confirm).toHaveBeenCalledWith('owner', 'op-1', expect.anything());
    expect(respond).toHaveBeenCalledTimes(1);
    await show(false);
    expect(provider.getSession).toHaveBeenCalledTimes(2);
    await allow(0);
    expect(respond.mock.calls.map(([, , cmd]) => cmd.idempotencyKey)).toEqual([
      'edit-inbox:allow',
      'edit-inbox:allow',
    ]);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="managed-approval"]'),
    ).toBeNull();
  });

  it.each(['create_sub_session', 'NewEdit'])(
    'says who reads the result only when %s delegates to another Workspace',
    async (toolName) => {
      const provider = makeProvider({
        getSession: async () => ownerSummary(),
        listPending: async () => [{ ...action, sessionId: 'owner', toolName }],
      });
      await renderWithHost(provider, 'owner');
      const card = container.querySelector('[data-testid="managed-approval"]')!;
      const notice = [...card.querySelectorAll('p')].find((item) =>
        item.textContent?.startsWith('The result will be readable by everyone'),
      );
      const described =
        card
          .querySelector('[role="alertdialog"]')!
          .getAttribute('aria-describedby')
          ?.split(' ') ?? [];
      if (toolName === 'NewEdit') {
        expect(notice).toBeUndefined();
      } else {
        expect(notice?.textContent).toContain('only after you approve');
        expect(described).toContain(notice!.id);
      }
      for (const id of described)
        expect(document.getElementById(id)).not.toBeNull();
    },
  );

  it('explains a conflicting decision on remount without submitting it', async () => {
    const current = {
      ...action,
      sessionId: 'owner',
      options: [...action.options, { id: 'deny', label: 'Reject' }],
    };
    const provider = makeProvider({
      getSession: async () => ownerSummary(),
      listPending: async () => [current],
    });
    vi.mocked(provider.actions!.respond).mockRejectedValue(new Error('lost'));
    const choose = (option: string) =>
      act(async () => {
        container
          .querySelector<HTMLButtonElement>(`[data-option-id="${option}"]`)!
          .click();
        await flush();
      });
    await renderWithHost(provider, 'owner');
    await choose('allow');
    await renderWithHost(provider, 'owner');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await choose('deny');
    expect(provider.actions!.respond).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[role="alert"]')?.textContent ?? '',
    ).toContain('Retry the same option');
  });

  it('focuses the current owner without reopening it or sending any decision', async () => {
    const first = { ...action, sessionId: 'owner' };
    const second = {
      ...first,
      actionId: 'edit-second',
      functionCallId: 'call-2',
      options: [{ id: 'allow-second', label: 'Allow second edit' }],
    };
    const provider = makeProvider({
      getSession: async () => ownerSummary(),
      listPending: async () => [first, second],
    });
    const selectedOption = () =>
      document
        .querySelector(
          '[data-testid="managed-approval"] [data-web-shell-permission-option]',
        )
        ?.getAttribute('data-option-id');
    const onSelect = await renderWithHost(provider, 'owner');
    expect(selectedOption()).toBe('allow');
    onSelect.mockClear();
    await openInboxAndClickAction(second.actionId);
    expect(selectedOption()).toBe('allow-second');
    expect(onSelect).not.toHaveBeenCalled();
    expect(
      document.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();
    expect(provider.actions!.respond).not.toHaveBeenCalled();
  });

  it('keeps the inbox focus through a transient owner bootstrap failure and its recovery', async () => {
    let getSessionCalls = 0;
    const provider = makeProvider({
      getSession: async (id) => {
        if (id === 'other') return otherSummary();
        getSessionCalls += 1;
        if (getSessionCalls === 1) throw new Error('temporary summary gap');
        return ownerSummary();
      },
      listPending: async (id) => (id === 'owner' ? [action] : []),
    });
    const onSelect = await renderWithHost(provider);
    await openInboxAndClickAction();
    expect(onSelect.mock.calls[0]?.[0]).toBe('owner');
    expect(document.body.textContent).not.toContain(
      'The request you opened is unavailable.',
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    await act(async () => flush());
    expect(document.body.textContent).not.toContain(
      'The request you opened is unavailable.',
    );
    const selected = document.querySelector<HTMLButtonElement>(
      '[aria-label="Pending requests"] button[aria-pressed="true"]',
    );
    expect(selected?.textContent).toContain('NewEdit');
    expect(
      document.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();
  });

  it('does not consume inbox focus for a transcript-leg terminal verdict', async () => {
    const deferred = Promise.withResolvers<ManagedAgentSessionSummary>();
    let summaryRequested = false;
    let ownerTranscriptCalls = 0;
    const provider = makeProvider({
      getSession: async (id) => {
        if (id === 'other') return otherSummary();
        if (!summaryRequested) {
          summaryRequested = true;
          return deferred.promise;
        }
        return ownerSummary();
      },
      listPending: async (id) => (id === 'owner' ? [action] : []),
      getTranscript: async (id) => {
        if (id !== 'owner') return makeTranscript();
        ownerTranscriptCalls += 1;
        if (ownerTranscriptCalls === 1)
          throw Object.assign(new Error('history pruned'), { status: 404 });
        return makeTranscript();
      },
    });
    await renderWithHost(provider);
    await openInboxAndClickAction();
    await act(async () => {
      deferred.resolve(ownerSummary());
      await flush();
    });
    expect(document.body.textContent).not.toContain(
      'The request you opened is unavailable.',
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    await act(async () => flush());
    expect(document.body.textContent).not.toContain(
      'The request you opened is unavailable.',
    );
    const selected = document.querySelector<HTMLButtonElement>(
      '[aria-label="Pending requests"] button[aria-pressed="true"]',
    );
    expect(selected?.textContent).toContain('NewEdit');
    expect(
      document.querySelector('[data-testid="managed-approval"]'),
    ).not.toBeNull();
  });

  it('reports unavailable when summary and transcript fail terminally', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let sessionCalls = 0;
    const provider = makeProvider({
      getSession: async (id) => {
        if (id === 'other') return otherSummary();
        sessionCalls += 1;
        if (sessionCalls === 1)
          throw Object.assign(new Error('busy'), { status: 503 });
        throw Object.assign(new Error('gone'), { status: 404 });
      },
      listPending: async (id) => (id === 'owner' ? [action] : []),
      getTranscript: async (id) => {
        if (id !== 'owner') return makeTranscript();
        throw Object.assign(new Error('history pruned'), { status: 404 });
      },
    });
    await renderWithHost(provider);
    await openInboxAndClickAction();
    await act(async () => flush());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    await act(async () => flush());
    expect(document.body.textContent).toContain(
      'The request you opened is unavailable.',
    );
  });

  it('keeps guards and hides the composer while the owner list is loading', async () => {
    const deferred = Promise.withResolvers<ManagedAgentPendingAction[]>();
    let reads = 0;
    const loadingOwner = makeSummary('owner', {
      phase: 'completed',
      capabilities: {
        actions: true,
        canSend: true,
        canCancel: false,
        contextCompression: true,
      },
    });
    const provider = makeProvider({
      owner: loadingOwner,
      getSession: async (id) =>
        id === 'other' ? otherSummary() : loadingOwner,
      listPending: async (id) => {
        if (id !== 'owner') return [];
        reads += 1;
        return reads === 1 ? [action] : deferred.promise;
      },
      contextCompression: { submit: vi.fn(), query: vi.fn() },
    });
    await renderWithHost(provider);
    await openInboxAndClickAction();
    await act(async () => flush());
    expect(captured.editorProps?.contextUsageControls).toMatchObject({
      canCompress: false,
    });
    expect(
      document
        .querySelector('[data-testid="mock-chat-editor"]')
        ?.closest('[class*="composerHidden"]'),
    ).not.toBeNull();
    await act(async () => {
      deferred.resolve([action]);
      await flush();
    });
  });

  it('clears unavailable feedback when the owner enters a new turn', async () => {
    let turn = 'turn-1';
    let reads = 0;
    const late = Promise.withResolvers<ManagedAgentPendingAction[]>();
    const sameTurnAction = {
      ...action,
      actionId: 'same-turn',
      toolName: 'SameTurn',
    };
    const nextTurnAction = {
      ...action,
      actionId: 'new-edit',
      toolName: 'NewEdit',
      turnId: 'turn-2',
    };
    const provider = makeProvider({
      getSession: async (id) =>
        id === 'other'
          ? otherSummary()
          : makeSummary('owner', {
              phase: 'tool_running',
              activeTurnId: turn,
              capabilities: { actions: true, canSend: true, canCancel: false },
            }),
      listPending: async (id) => {
        if (id !== 'owner') return [];
        reads += 1;
        if (reads === 1) return [action];
        if (turn === 'turn-2') return late.promise;
        return [sameTurnAction];
      },
    });
    await renderWithHost(provider);
    await openInboxAndClickAction();
    await act(async () => flush());
    expect(document.body.textContent).toContain(
      'The request you opened is unavailable.',
    );
    expect(document.body.textContent).toContain('SameTurn');

    const refresh = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh"]',
    );
    expect(refresh).not.toBeNull();
    await act(async () => {
      refresh!.click();
      await flush();
    });
    expect(document.body.textContent).toContain(
      'The request you opened is unavailable.',
    );
    expect(document.body.textContent).toContain('SameTurn');

    turn = 'turn-2';
    await act(async () => {
      refresh!.click();
      await flush();
    });
    expect(document.body.textContent).not.toContain('SameTurn');
    await act(async () => {
      late.resolve([nextTurnAction]);
      await flush();
    });
    expect(document.body.textContent).not.toContain(
      'The request you opened is unavailable.',
    );
    const selected = document.querySelector<HTMLButtonElement>(
      '[aria-label="Pending requests"] button[aria-pressed="true"]',
    );
    expect(selected?.textContent).toContain('NewEdit');
  });

  it('keeps pending-action guards and hides the composer when selection is unavailable', async () => {
    const gone = { ...action, actionId: 'gone', toolName: 'GoneEdit' };
    const remaining = {
      ...action,
      actionId: 'remaining',
      toolName: 'NewEdit',
    };
    let phase = 0;
    const failedOwner = makeSummary('owner', {
      phase: 'failed',
      approvalMode: 'default',
      approvalRevision: 0,
      planModeSupported: true,
      capabilities: {
        actions: true,
        canSend: true,
        canCancel: false,
        approvalModeChange: true,
        contextCompression: true,
      },
      failure: {
        code: 'model_request_timeout',
        message: 'Upstream model timed out',
      },
    });
    const approvalSubmit = vi.fn();
    const provider = makeProvider({
      owner: failedOwner,
      getSession: async (id) => (id === 'other' ? otherSummary() : failedOwner),
      listPending: async (id) => {
        if (id !== 'owner') return [];
        if (!phase) {
          phase = 1;
          return [gone];
        }
        return [remaining];
      },
      getTranscript: async () => ({
        ...makeTranscript('owner'),
        events: [
          {
            id: 1,
            sessionId: 'owner',
            turnId: 'turn-1',
            type: 'accepted',
            at: 1000,
            data: { prompt: [{ type: 'text', text: 'Verify release build' }] },
          },
          {
            id: 2,
            sessionId: 'owner',
            turnId: 'turn-1',
            type: 'failed',
            at: 2000,
            data: { message: 'Upstream model timed out' },
          },
        ],
      }),
      contextCompression: { submit: vi.fn(), query: vi.fn() },
      approvalChange: {
        queryOptions: vi.fn(async () => ({
          supported: true,
          approvalMode: 'default',
          approvalRevision: 0,
          availableApprovalModes: ['default', 'yolo'],
          planModeSupported: true,
          permissionRulesSupported: true,
          permissionRules: { allow: ['Read'], ask: [], deny: [] },
        })),
        submit: approvalSubmit,
      },
    });
    await renderWithHost(provider);
    await openInboxAndClickAction();
    await act(async () => flush());
    expect(document.body.textContent).toContain(
      'The request you opened is unavailable.',
    );
    const remainingButton = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Pending requests"] button',
      ),
    ].find((button) => button.textContent?.includes('NewEdit'));
    expect(remainingButton).toBeDefined();
    expect(remainingButton!.className).toContain('flex-col');
    expect(
      document.querySelector(
        '[aria-label="Pending requests"] button[aria-pressed="true"]',
      ),
    ).toBeNull();
    expect(captured.editorProps?.contextUsageControls).toMatchObject({
      canCompress: false,
    });
    expect(captured.messageListProps?.showRetryHint).toBe(false);
    expect(captured.editorProps?.planControlsDisabled).toBe(true);
    expect(captured.editorProps?.modeControlsDisabled).toBe(true);
    act(() => {
      captured.editorProps?.onTogglePlan?.();
      captured.editorProps?.onSelectMode?.('yolo');
    });
    expect(approvalSubmit).not.toHaveBeenCalled();
    expect(
      [...document.querySelectorAll('button')].find(
        (button) => button.textContent === 'Permission rules',
      ),
    ).toBeUndefined();
    expect(captured.editorProps?.approvalMenuAction).toMatchObject({
      label: 'Permission rules',
      badge: 1,
      disabled: true,
    });
    expect(
      document
        .querySelector('[data-testid="mock-chat-editor"]')
        ?.closest('[class*="composerHidden"]'),
    ).not.toBeNull();
  });

  it('blocks Escape cancellation while an unavailable selection still has pending actions', async () => {
    const gone = { ...action, actionId: 'gone', toolName: 'GoneEdit' };
    const remaining = { ...action, actionId: 'remaining', toolName: 'NewEdit' };
    let phase = 0;
    const runningOwner = makeSummary('owner', {
      phase: 'agent_running',
      activeTurnId: 'turn-1',
      workspace: { workspaceId: 'lab', cwdRelative: '.' },
      capabilities: { actions: true, canSend: true, canCancel: true },
    });
    const provider = makeProvider({
      owner: runningOwner,
      getSession: async (id) =>
        id === 'other' ? otherSummary() : runningOwner,
      listPending: async (id) => {
        if (id !== 'owner') return [];
        if (!phase) {
          phase = 1;
          return [gone];
        }
        return [remaining];
      },
    });
    await renderWithHost(provider);
    await openInboxAndClickAction();
    await act(async () => flush());
    expect(document.body.textContent).toContain(
      'The request you opened is unavailable.',
    );
    expect(
      [...document.querySelectorAll('button')].filter(
        (button) => button.textContent === 'Cancel turn',
      ),
    ).toHaveLength(0);
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await flush();
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await flush();
    });
    expect(provider.cancel).not.toHaveBeenCalled();
  });

  it('blocks Ctrl+Y pending retry while an unavailable selection still has pending actions', async () => {
    const gone = { ...action, actionId: 'gone', toolName: 'GoneEdit' };
    const remaining = { ...action, actionId: 'remaining', toolName: 'NewEdit' };
    let phase = 0;
    const provider = makeProvider({
      getSession: async (id) =>
        id === 'other' ? otherSummary() : ownerSummary(),
      listPending: async (id) => {
        if (id !== 'owner') return [];
        if (!phase) {
          phase = 1;
          return [gone];
        }
        return [remaining];
      },
    });
    const clientId = getManagedClientId(provider.storageKey);
    sessionStorage.setItem(
      `qwen-managed-pending:${provider.storageKey}:${clientId}`,
      JSON.stringify({
        idempotencyKey: 'pending-1',
        text: 'Restore me',
        sessionId: 'owner',
      }),
    );
    await renderWithHost(provider);
    await openInboxAndClickAction();
    await act(async () => flush());
    expect(captured.messageListProps?.showRetryHint).toBe(false);
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'y',
          ctrlKey: true,
          bubbles: true,
        }),
      );
      captured.messageListProps?.onRetryClick?.();
      captured.editorProps?.onSubmit?.(
        'blocked prompt',
        undefined,
        undefined,
        vi.fn(),
      );
      await flush();
    });
    expect(provider.submitPrompt).not.toHaveBeenCalled();
  });
});
