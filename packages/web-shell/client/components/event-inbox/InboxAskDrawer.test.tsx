// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonInboxAgentState,
  DaemonInboxAnalysis,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  dispatchOverlayEscape,
  overlayStack,
  registerOverlay,
} from '../overlays/overlay-stack';
import { InboxAskDrawer, type InboxAskDrawerProps } from './InboxAskDrawer';
import { buildInboxAskPrompt, type InboxAskTarget } from './inbox-ask-context';
import { askMessages } from './inbox-ask-messages';

vi.mock('./event-inbox-messages', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('./event-inbox-messages')>();
  const { askMessages: loadAskMessages } = await import('./inbox-ask-messages');
  return {
    ...original,
    EVENT_INBOX_MESSAGES_EN: {
      ...original.EVENT_INBOX_MESSAGES_EN,
      ...loadAskMessages(0),
    },
    EVENT_INBOX_MESSAGES_ZH: {
      ...original.EVENT_INBOX_MESSAGES_ZH,
      ...loadAskMessages(1),
    },
    EVENT_INBOX_MESSAGES_ZH_TW: {
      ...original.EVENT_INBOX_MESSAGES_ZH_TW,
      ...loadAskMessages(2),
    },
    EVENT_INBOX_MESSAGES_RU: {
      ...original.EVENT_INBOX_MESSAGES_RU,
      ...loadAskMessages(3),
    },
    EVENT_INBOX_MESSAGES_AR: {
      ...original.EVENT_INBOX_MESSAGES_AR,
      ...loadAskMessages(4),
    },
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const T0 = 1_700_000_000_000;

const TARGET_WITH_SELECTION: InboxAskTarget = {
  view: 'Needs my decision',
  filter: 'PR',
  workspaceId: 'ws-alpha',
  visibleCount: 3,
  selected: {
    kind: 'case',
    id: 'case-7',
    title: 'Fix PR #7 CI',
    summary: 'Lint failed on worker',
    state: 'awaiting_user',
    workspaceId: 'ws-alpha',
    sessionId: 'sess-7',
    eventIds: ['evt-1'],
  },
};

const TRUSTED_WORKSPACES: DaemonWorkspaceCapability[] = [
  { id: 'ws-alpha', cwd: '/repo/alpha', primary: true, trusted: true },
  { id: 'ws-beta', cwd: '/repo/beta', primary: false, trusted: false },
];

function makeClient(overrides: Record<string, unknown> = {}) {
  const getSessionTranscriptPage = vi.fn().mockResolvedValue({
    events: [
      {
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Readonly session transcript body' },
        },
      },
    ],
    hasMore: false,
  });
  return {
    analyzeInbox: vi.fn(),
    executeInboxActions: vi.fn(),
    undoInboxAction: vi.fn(),
    decideInboxCase: vi.fn(),
    updateInboxAgentSettings: vi.fn(),
    setInboxAutopilot: vi.fn(),
    workspaceById: vi.fn(() => ({ getSessionTranscriptPage })),
    getSessionTranscriptPage,
    ...overrides,
  };
}

function makeInitial(
  overrides: Partial<DaemonInboxAgentState> = {},
): DaemonInboxAgentState {
  return {
    models: [
      { id: 'model-a', label: 'Model A' },
      { id: 'model-b', label: 'Model B' },
    ],
    messages: [],
    defaultModelId: 'model-b',
    ...overrides,
  };
}

function makeAnalysis(
  overrides: Partial<DaemonInboxAnalysis> = {},
): DaemonInboxAnalysis {
  return {
    answer:
      'Focus on PR #7 first.\n<script>alert("xss")</script> [click](https://example.invalid)',
    events: [
      {
        id: 'evt-1',
        version: 'v1',
        kind: 'permission_requested',
        workspaceId: 'ws-alpha',
        sessionId: 'sess-7',
        summary: 'PR #7 waiting for shell approval',
        occurredAt: T0,
      },
      {
        id: 'evt-2',
        version: 'v1',
        kind: 'pr_attention',
        workspaceId: 'ws-alpha',
        sessionId: 'sess-8',
        summary: 'PR #8 CI still running',
        occurredAt: T0 + 1000,
      },
      {
        id: 'evt-3',
        version: 'v1',
        kind: 'pr_merged_cleanup',
        workspaceId: 'ws-alpha',
        sessionId: 'sess-9',
        summary: 'PR #9 merged and idle',
        occurredAt: T0 + 2000,
      },
    ],
    groups: [
      {
        title: 'Merged PRs',
        reason: 'Can be archived later',
        disposition: 'info',
        eventIds: ['evt-3', 'evt-hallucinated'],
      },
      {
        title: 'Blocking approvals',
        reason: 'Needs human review now',
        disposition: 'human',
        eventIds: ['evt-1', 'evt-1'],
      },
      {
        title: 'In-flight checks',
        reason: 'Keep an eye on CI',
        disposition: 'watch',
        eventIds: ['evt-2'],
      },
    ],
    stats: {
      totalEvents: 12,
      clusteredCount: 3,
      autoCleanCandidates: 1,
      suppressedActiveCount: 2,
    },
    actions: [
      {
        actionId: 'act-archive',
        kind: 'archive_session',
        risk: 'low',
        title: 'Archive PR #9 session',
        reason: 'PR #9 is already merged',
        workspaceId: 'ws-alpha',
        sessionId: 'sess-9',
        eventId: 'evt-3',
        eventVersion: 'v1',
        executable: true,
      },
      {
        actionId: 'act-escalate',
        kind: 'escalate_human',
        risk: 'high',
        title: 'Review shell command',
        reason: 'Requires human decision',
        workspaceId: 'ws-alpha',
        sessionId: 'sess-7',
        eventId: 'evt-1',
        eventVersion: 'v1',
        executable: false,
      },
    ],
    ...overrides,
  };
}

function renderDrawer(
  props: Partial<InboxAskDrawerProps> = {},
  options: {
    language?: WebShellLanguage;
    portalRoot?: HTMLElement | null;
    strict?: boolean;
  } = {},
) {
  const client = (props.client ?? makeClient()) as ReturnType<
    typeof makeClient
  >;
  const onClose = (props.onClose ?? vi.fn()) as ReturnType<typeof vi.fn>;
  const initial = props.initial ?? makeInitial();
  const language = options.language ?? 'en';

  const buildTree = (nextProps: Partial<InboxAskDrawerProps> = {}) => {
    const merged: InboxAskDrawerProps = {
      open: true,
      onClose,
      client: client as unknown as DaemonClient,
      initial,
      narrow: false,
      ...props,
      ...nextProps,
    };
    const content = (
      <I18nProvider language={language}>
        <InboxAskDrawer {...merged} />
      </I18nProvider>
    );
    const wrapped =
      options.portalRoot !== undefined ? (
        <WebShellPortalRootContext.Provider value={options.portalRoot}>
          {content}
        </WebShellPortalRootContext.Provider>
      ) : (
        content
      );
    return options.strict ? <StrictMode>{wrapped}</StrictMode> : wrapped;
  };

  const view = render(buildTree());
  return {
    ...view,
    client,
    onClose,
    rerenderDrawer: (nextProps: Partial<InboxAskDrawerProps>) =>
      view.rerender(buildTree(nextProps)),
  };
}

describe('InboxAskDrawer', () => {
  it('makes zero requests on open and renders nothing when closed', () => {
    const { client, rerenderDrawer } = renderDrawer({ open: false });
    expect(screen.queryByTestId('inbox-ask-drawer')).toBeNull();
    expect(client.analyzeInbox).not.toHaveBeenCalled();

    rerenderDrawer({ open: true, target: TARGET_WITH_SELECTION });
    expect(screen.getByTestId('inbox-ask-drawer')).toBeTruthy();
    expect(client.analyzeInbox).not.toHaveBeenCalled();
    expect(client.executeInboxActions).not.toHaveBeenCalled();
    expect(client.decideInboxCase).not.toHaveBeenCalled();
  });

  it('disables Selected item scope when no selection exists and falls back cleanly', async () => {
    const client = makeClient({
      analyzeInbox: vi.fn().mockResolvedValue(makeAnalysis()),
    });
    const { rerenderDrawer } = renderDrawer({
      client: client as unknown as DaemonClient,
      scopeDefault: 'selected',
      target: { view: 'Needs my decision', visibleCount: 2 },
    });

    const selectedBtn = screen.getByTestId(
      'inbox-ask-scope-selected',
    ) as HTMLButtonElement;
    const viewBtn = screen.getByTestId(
      'inbox-ask-scope-view',
    ) as HTMLButtonElement;
    expect(selectedBtn.disabled).toBe(true);
    expect(viewBtn.getAttribute('aria-pressed')).toBe('true');

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'What is urgent?' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));

    await waitFor(() => expect(client.analyzeInbox).toHaveBeenCalledTimes(1));
    expect(client.analyzeInbox.mock.calls[0]?.[0]).toEqual({
      modelServiceId: 'model-b',
      question: buildInboxAskPrompt('What is urgent?', 'view', {
        view: 'Needs my decision',
        visibleCount: 2,
      }),
    });

    rerenderDrawer({ target: undefined });
    expect(
      (screen.getByTestId('inbox-ask-scope-selected') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it('sends scoped prompts for selected, view, and all scopes and falls back if selection clears', async () => {
    const client = makeClient({
      analyzeInbox: vi.fn().mockResolvedValue(makeAnalysis()),
    });
    const { rerenderDrawer } = renderDrawer({
      client: client as unknown as DaemonClient,
      scopeDefault: 'selected',
      target: TARGET_WITH_SELECTION,
    });

    const selectedBtn = screen.getByTestId(
      'inbox-ask-scope-selected',
    ) as HTMLButtonElement;
    expect(selectedBtn.disabled).toBe(false);
    expect(selectedBtn.getAttribute('aria-pressed')).toBe('true');

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Explain this case' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() => expect(client.analyzeInbox).toHaveBeenCalledTimes(1));
    expect(client.analyzeInbox.mock.calls[0]?.[0]).toEqual({
      modelServiceId: 'model-b',
      question: buildInboxAskPrompt(
        'Explain this case',
        'selected',
        TARGET_WITH_SELECTION,
      ),
    });

    fireEvent.click(screen.getByTestId('inbox-ask-scope-all'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Everything urgent' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() => expect(client.analyzeInbox).toHaveBeenCalledTimes(2));
    expect(client.analyzeInbox.mock.calls[1]?.[0]).toEqual({
      modelServiceId: 'model-b',
      question: buildInboxAskPrompt(
        'Everything urgent',
        'all',
        TARGET_WITH_SELECTION,
      ),
    });

    fireEvent.click(screen.getByTestId('inbox-ask-scope-selected'));
    rerenderDrawer({ target: { view: 'Needs my decision' } });
    expect(
      (screen.getByTestId('inbox-ask-scope-selected') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      screen.getByTestId('inbox-ask-scope-view').getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('follows defaultModelId logic, ignores unmatched defaults, preserves manual selection, and handles empty models', () => {
    const { rerenderDrawer } = renderDrawer({
      initial: makeInitial({ defaultModelId: 'model-b' }),
    });
    const select = screen.getByTestId('inbox-ask-model') as HTMLSelectElement;
    expect(select.value).toBe('model-b');

    fireEvent.change(select, { target: { value: 'model-a' } });
    expect(select.value).toBe('model-a');

    rerenderDrawer({ initial: makeInitial({ defaultModelId: 'model-b' }) });
    expect(select.value).toBe('model-a');

    cleanup();
    renderDrawer({
      initial: makeInitial({ defaultModelId: 'missing-model' }),
    });
    const unmatchedSelect = screen.getByTestId(
      'inbox-ask-model',
    ) as HTMLSelectElement;
    expect(unmatchedSelect.value).toBe('');
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Hello?' },
    });
    expect(
      (screen.getByTestId('inbox-ask-submit') as HTMLButtonElement).disabled,
    ).toBe(true);

    cleanup();
    renderDrawer({
      initial: makeInitial({ models: [], defaultModelId: undefined }),
    });
    expect(screen.getByTestId('inbox-ask-no-models')).toBeTruthy();
    expect(screen.queryByTestId('inbox-ask-model')).toBeNull();
  });

  it('provides 4 quick prompt suggestions that populate input without auto-sending and guards whitespace submit', async () => {
    const client = makeClient({
      analyzeInbox: vi.fn().mockResolvedValue(makeAnalysis()),
    });
    renderDrawer({ client: client as unknown as DaemonClient });

    const quickIds = [
      'inbox-ask-quick-promptPriority',
      'inbox-ask-quick-promptBlockers',
      'inbox-ask-quick-promptPrs',
      'inbox-ask-quick-promptCleanup',
    ];
    for (const id of quickIds) {
      expect(screen.getByTestId(id)).toBeTruthy();
    }

    const input = screen.getByTestId('inbox-ask-input') as HTMLInputElement;
    const submitBtn = screen.getByTestId(
      'inbox-ask-submit',
    ) as HTMLButtonElement;
    fireEvent.change(input, { target: { value: '    ' } });
    expect(submitBtn.disabled).toBe(true);
    fireEvent.submit(input.closest('form')!);
    expect(client.analyzeInbox).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId(quickIds[0]!));
    expect(input.value).toBe('What needs my attention first?');
    expect(client.analyzeInbox).not.toHaveBeenCalled();
    expect(submitBtn.disabled).toBe(false);

    fireEvent.click(submitBtn);
    await waitFor(() => expect(client.analyzeInbox).toHaveBeenCalledTimes(1));
  });

  it('renders plain-text answer, human/watch/info groups with in-drawer read-only source preview, and passes analysis plus model to manual handoff', async () => {
    const analysis = makeAnalysis();
    const client = makeClient({
      analyzeInbox: vi.fn().mockResolvedValue(analysis),
    });
    const onOpenManual = vi.fn();
    const { onClose, rerenderDrawer } = renderDrawer({
      client: client as unknown as DaemonClient,
      workspaces: TRUSTED_WORKSPACES,
      onOpenManual,
    });

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Triage all' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('inbox-ask-answer')).toBeTruthy(),
    );

    const answerCard = screen.getByTestId('inbox-ask-answer');
    expect(answerCard.textContent).toContain('<script>alert("xss")</script>');
    expect(answerCard.querySelector('script')).toBeNull();
    expect(answerCard.querySelector('a')).toBeNull();

    const drawer = screen.getByTestId('inbox-ask-drawer');
    const dispositions = Array.from(
      drawer.querySelectorAll('[data-testid^="inbox-ask-disposition-"]'),
    ).map((node) => node.getAttribute('data-testid'));
    expect(dispositions).toEqual([
      'inbox-ask-disposition-human',
      'inbox-ask-disposition-watch',
      'inbox-ask-disposition-info',
    ]);

    expect(screen.queryByTestId('inbox-ask-event-evt-hallucinated')).toBeNull();
    fireEvent.click(screen.getByTestId('inbox-ask-event-evt-1'));
    await waitFor(() =>
      expect(screen.getByText('Readonly session transcript body')).toBeTruthy(),
    );
    expect(client.workspaceById).toHaveBeenCalledWith('ws-alpha');
    expect(client.getSessionTranscriptPage).toHaveBeenCalledWith(
      'sess-7',
      expect.objectContaining({ direction: 'backward', limit: 250 }),
    );
    expect(
      screen.getByTestId('inbox-source-back').closest('[data-vaul-no-drag]'),
    ).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByTestId('inbox-source-back'), {
      key: 'Escape',
      code: 'Escape',
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByTestId('inbox-source-back')).toBeNull();
    expect(screen.getByTestId('inbox-ask-answer')).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId('inbox-ask-input'),
      ),
    );
    fireEvent.click(screen.getByTestId('inbox-ask-event-evt-1'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-source-back')).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId('inbox-source-back'));
    expect(screen.getByTestId('inbox-ask-answer')).toBeTruthy();
    expect(screen.queryByTestId('inbox-source-back')).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId('inbox-ask-input'),
      ),
    );
    fireEvent.click(screen.getByTestId('inbox-ask-event-evt-1'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-source-back')).toBeTruthy(),
    );
    rerenderDrawer({ workspaces: [] });
    await waitFor(() =>
      expect(screen.queryByTestId('inbox-source-back')).toBeNull(),
    );
    rerenderDrawer({ workspaces: TRUSTED_WORKSPACES });
    expect(screen.queryByTestId('inbox-source-back')).toBeNull();

    const actionsSection = screen.getByTestId('inbox-ask-actions');
    expect(within(actionsSection).queryByRole('checkbox')).toBeNull();
    expect(
      within(actionsSection).getByTestId('inbox-ask-action-act-archive'),
    ).toBeTruthy();
    expect(
      within(actionsSection).getByTestId('inbox-ask-action-act-escalate'),
    ).toBeTruthy();

    fireEvent.click(screen.getByTestId('inbox-ask-open-manual'));
    expect(onOpenManual).toHaveBeenCalledTimes(1);
    expect(onOpenManual).toHaveBeenCalledWith({
      result: analysis,
      model: 'model-b',
    });
    expect(client.executeInboxActions).not.toHaveBeenCalled();
    expect(client.decideInboxCase).not.toHaveBeenCalled();
  });

  it('keeps unresolvable or untrusted source references as inert text inside the drawer', async () => {
    const client = makeClient({
      analyzeInbox: vi.fn().mockResolvedValue(
        makeAnalysis({
          events: [
            {
              id: 'evt-untrusted',
              version: 'v1',
              kind: 'pr_attention',
              workspaceId: 'ws-beta',
              sessionId: 'sess-untrusted',
              summary: 'Untrusted workspace event',
              occurredAt: T0,
            },
          ],
          groups: [
            {
              title: 'Untrusted group',
              reason: 'Not inspectable',
              disposition: 'watch',
              eventIds: ['evt-untrusted'],
            },
          ],
          actions: [],
        }),
      ),
    });
    const { onClose } = renderDrawer({
      client: client as unknown as DaemonClient,
      workspaces: TRUSTED_WORKSPACES,
    });

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Check untrusted' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('inbox-ask-answer')).toBeTruthy(),
    );
    const eventNode = screen.getByTestId('inbox-ask-event-evt-untrusted');
    expect(eventNode.tagName).toBe('DIV');
    expect(eventNode.textContent).toContain('Untrusted workspace event');
    expect(client.workspaceById).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('inbox-ask-input')).toBeTruthy();
  });

  it('omits onOpenManual handoff when no executable actions exist', async () => {
    const client = makeClient({
      analyzeInbox: vi.fn().mockResolvedValue(
        makeAnalysis({
          actions: [
            {
              actionId: 'act-only-human',
              kind: 'escalate_human',
              risk: 'high',
              title: 'Needs manual approval',
              reason: 'Policy requires a human',
              eventId: 'evt-1',
              eventVersion: 'v1',
              executable: false,
            },
          ],
        }),
      ),
    });
    renderDrawer({
      client: client as unknown as DaemonClient,
      onOpenManual: vi.fn(),
    });

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Check actions' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('inbox-ask-actions')).toBeTruthy(),
    );
    expect(screen.queryByTestId('inbox-ask-open-manual')).toBeNull();
  });

  it('aborts in-flight requests on re-submit, close, and unmount, and ignores stale responses', async () => {
    const signals: AbortSignal[] = [];
    const resolvers: Array<(value: DaemonInboxAnalysis) => void> = [];
    const client = makeClient({
      analyzeInbox: vi.fn(
        (_req: unknown, signal?: AbortSignal) =>
          new Promise<DaemonInboxAnalysis>((resolve) => {
            if (signal) signals.push(signal);
            resolvers.push(resolve);
          }),
      ),
    });

    const { rerenderDrawer, unmount } = renderDrawer({
      client: client as unknown as DaemonClient,
    });

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'First question' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    expect(screen.getByTestId('inbox-ask-loading')).toBeTruthy();

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Second question' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    expect(signals).toHaveLength(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);

    await act(async () => {
      resolvers[0]!(makeAnalysis({ answer: 'Stale first answer' }));
      await Promise.resolve();
    });
    expect(screen.queryByText('Stale first answer')).toBeNull();
    expect(screen.getByTestId('inbox-ask-loading')).toBeTruthy();

    await act(async () => {
      resolvers[1]!(makeAnalysis({ answer: 'Fresh second answer' }));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByText('Fresh second answer')).toBeTruthy(),
    );
    expect(screen.queryByTestId('inbox-ask-loading')).toBeNull();

    // Abort immediately when user clicks Close while request is in flight.
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Close click question' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    expect(signals).toHaveLength(3);
    expect(signals[2]!.aborted).toBe(false);
    fireEvent.click(screen.getByTestId('inbox-ask-close'));
    expect(signals[2]!.aborted).toBe(true);

    // Abort on close (`open` -> false).
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Third question' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    expect(signals).toHaveLength(4);
    expect(signals[3]!.aborted).toBe(false);
    rerenderDrawer({ open: false });
    expect(signals[3]!.aborted).toBe(true);

    // Abort on unmount.
    rerenderDrawer({ open: true });
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Fourth question' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    expect(signals).toHaveLength(5);
    expect(signals[4]!.aborted).toBe(false);
    unmount();
    expect(signals[4]!.aborted).toBe(true);
  });

  it('closes only the drawer on Escape without leaving the inbox and ignores IME Escape', () => {
    const parentKeyDown = vi.fn();
    const pageEscape = vi.fn();
    const onClose = vi.fn();
    const unregisterPage = registerOverlay({
      id: 'test-inbox-page',
      band: 'page',
      onEscape: pageEscape,
    });

    try {
      const windowKeyDown = vi.fn();
      window.addEventListener('keydown', windowKeyDown);
      try {
        render(
          <div onKeyDown={parentKeyDown}>
            <I18nProvider language="en">
              <InboxAskDrawer
                open
                onClose={onClose}
                client={makeClient() as unknown as DaemonClient}
                initial={makeInitial()}
                narrow={false}
              />
            </I18nProvider>
          </div>,
        );

        expect(overlayStack.getTopEntry()?.band).toBe('drawer');

        const input = screen.getByTestId('inbox-ask-input');
        const composing = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(composing, 'isComposing', { value: true });
        fireEvent(input, composing);
        expect(onClose).not.toHaveBeenCalled();
        expect(parentKeyDown).not.toHaveBeenCalled();

        const webkitIme = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(webkitIme, 'keyCode', { value: 229 });
        fireEvent(input, webkitIme);
        expect(onClose).not.toHaveBeenCalled();
        expect(parentKeyDown).not.toHaveBeenCalled();

        windowKeyDown.mockClear();
        const escapeEvent = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        });
        fireEvent(input, escapeEvent);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(parentKeyDown).not.toHaveBeenCalled();
        expect(windowKeyDown).not.toHaveBeenCalled();
        expect(dispatchOverlayEscape(escapeEvent)).toBe(false);
        expect(pageEscape).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('keydown', windowKeyDown);
      }
    } finally {
      unregisterPage();
    }
  });

  it('aborts on Stop button, model change, and client change, and resets removed models', async () => {
    const signals: AbortSignal[] = [];
    const clientA = makeClient({
      analyzeInbox: vi.fn(
        (_req: unknown, signal?: AbortSignal) =>
          new Promise<DaemonInboxAnalysis>((resolve) => {
            if (signal) signals.push(signal);
            if (signals.length === 1) {
              // Keep pending until Stop aborts it.
              return;
            }
            if (signals.length === 2) {
              // Keep pending until model switch aborts it.
              return;
            }
            resolve(makeAnalysis({ answer: 'Client A answer' }));
          }),
      ),
    });
    const clientB = makeClient({
      analyzeInbox: vi.fn(),
    });

    const { rerenderDrawer } = renderDrawer({
      client: clientA as unknown as DaemonClient,
    });

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Stop me' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    expect(signals[0]!.aborted).toBe(false);
    fireEvent.click(screen.getByTestId('inbox-ask-stop'));
    expect(signals[0]!.aborted).toBe(true);
    expect(screen.queryByTestId('inbox-ask-loading')).toBeNull();

    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    expect(signals[1]!.aborted).toBe(false);
    fireEvent.change(screen.getByTestId('inbox-ask-model'), {
      target: { value: 'model-a' },
    });
    expect(signals[1]!.aborted).toBe(true);

    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(screen.getByText('Client A answer')).toBeTruthy(),
    );

    rerenderDrawer({
      client: clientB as unknown as DaemonClient,
      initial: makeInitial({
        models: [{ id: 'model-c', label: 'Model C' }],
        defaultModelId: 'model-c',
      }),
    });
    expect(screen.queryByText('Client A answer')).toBeNull();
    expect(
      (screen.getByTestId('inbox-ask-model') as HTMLSelectElement).value,
    ).toBe('model-c');
    expect(clientB.analyzeInbox).not.toHaveBeenCalled();
  });

  it('clears a result when the selected model changes so handoff cannot attribute it to another model', async () => {
    const client = makeClient({
      analyzeInbox: vi
        .fn()
        .mockResolvedValue(makeAnalysis({ answer: 'Model B answer' })),
    });
    renderDrawer({
      client: client as unknown as DaemonClient,
      onOpenManual: vi.fn(),
    });

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Archive recommendation?' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(screen.getByText('Model B answer')).toBeTruthy(),
    );
    expect(screen.getByTestId('inbox-ask-open-manual')).toBeTruthy();

    fireEvent.change(screen.getByTestId('inbox-ask-model'), {
      target: { value: 'model-a' },
    });
    expect(screen.queryByText('Model B answer')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-answer')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-open-manual')).toBeNull();
    expect(client.executeInboxActions).not.toHaveBeenCalled();
    expect(client.analyzeInbox).toHaveBeenCalledTimes(1);
  });

  it('renders inert static events without trusted workspaces and paginates large groups/actions', async () => {
    const manyEvents = Array.from({ length: 12 }, (_, i) => ({
      id: `evt-${i}`,
      version: 'v1',
      kind: 'pr_attention',
      summary: `Event summary ${i}`,
      occurredAt: T0 + i * 1000,
    }));
    const manyActions = Array.from({ length: 10 }, (_, i) => ({
      actionId: `act-${i}`,
      kind: 'archive_session' as const,
      risk: 'low' as const,
      title: `Action ${i}`,
      reason: `Reason ${i}`,
      eventId: `evt-${i}`,
      eventVersion: 'v1',
      executable: true,
    }));
    const client = makeClient({
      analyzeInbox: vi.fn().mockResolvedValue({
        answer: 'Large response',
        events: manyEvents,
        groups: [
          {
            title: 'Many items',
            reason: 'Grouped',
            disposition: 'watch',
            eventIds: manyEvents.map((e) => e.id),
          },
        ],
        actions: manyActions,
      }),
    });

    renderDrawer({ client: client as unknown as DaemonClient });
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Show everything' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('inbox-ask-answer')).toBeTruthy(),
    );

    const firstEvent = screen.getByTestId('inbox-ask-event-evt-0');
    expect(firstEvent.tagName).toBe('DIV');
    expect(screen.queryByTestId('inbox-ask-event-evt-11')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-action-act-9')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-open-manual')).toBeNull();

    const showMoreButtons = screen.getAllByRole('button', {
      name: /Show 2 more/,
    });
    expect(showMoreButtons).toHaveLength(2);
    for (const button of showMoreButtons) {
      fireEvent.click(button);
    }
    expect(screen.getByTestId('inbox-ask-event-evt-11')).toBeTruthy();
    expect(screen.getByTestId('inbox-ask-action-act-9')).toBeTruthy();
  });

  it('clears a stale answer when the selection target changes while keeping it across visible count updates', async () => {
    const client = makeClient({
      analyzeInbox: vi
        .fn()
        .mockResolvedValue(makeAnalysis({ answer: 'Answer for case-7' })),
    });
    const { rerenderDrawer } = renderDrawer({
      client: client as unknown as DaemonClient,
      scopeDefault: 'selected',
      target: TARGET_WITH_SELECTION,
    });

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'What is waiting?' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(screen.getByText('Answer for case-7')).toBeTruthy(),
    );

    rerenderDrawer({
      target: { ...TARGET_WITH_SELECTION, visibleCount: 9 },
    });
    expect(screen.getByText('Answer for case-7')).toBeTruthy();

    rerenderDrawer({ open: false });
    rerenderDrawer({
      open: true,
      target: {
        ...TARGET_WITH_SELECTION,
        selected: { ...TARGET_WITH_SELECTION.selected, id: 'case-8' },
      },
    });
    await waitFor(() =>
      expect(screen.queryByText('Answer for case-7')).toBeNull(),
    );
    expect(screen.queryByText('What is waiting?')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-answer')).toBeNull();
  });

  it('preserves a draft typed while the submitted question is in flight', async () => {
    let resolveReply: ((value: DaemonInboxAnalysis) => void) | undefined;
    const client = makeClient({
      analyzeInbox: vi.fn(
        () =>
          new Promise<DaemonInboxAnalysis>((resolve) => {
            resolveReply = resolve;
          }),
      ),
    });
    renderDrawer({ client: client as unknown as DaemonClient });

    const input = screen.getByTestId('inbox-ask-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'First question' } });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    expect(screen.getByTestId('inbox-ask-loading')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'Second question draft' } });
    await act(async () => {
      resolveReply?.(makeAnalysis({ answer: 'First answer' }));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText('First answer')).toBeTruthy());
    expect(input.value).toBe('Second question draft');
  });

  it('syncs completed turns into manual history with append or reset', async () => {
    const append = vi.fn();
    const replace = vi.fn();
    const client = makeClient({
      analyzeInbox: vi
        .fn()
        .mockResolvedValueOnce(makeAnalysis({ answer: 'First answer' }))
        .mockResolvedValueOnce(
          makeAnalysis({ answer: 'Fresh answer', reset: true }),
        ),
    });
    renderDrawer({
      client: client as unknown as DaemonClient,
      initial: { ...makeInitial(), append, replace },
    });

    const input = screen.getByTestId('inbox-ask-input');
    fireEvent.change(input, { target: { value: 'First question' } });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() => expect(screen.getByText('First answer')).toBeTruthy());
    expect(append).toHaveBeenCalledWith([
      { role: 'user', text: 'First question' },
      { role: 'assistant', text: 'First answer' },
    ]);
    expect(replace).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: 'Fresh question' } });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() => expect(screen.getByText('Fresh answer')).toBeTruthy());
    expect(replace).toHaveBeenCalledWith([
      { role: 'user', text: 'Fresh question' },
      { role: 'assistant', text: 'Fresh answer' },
    ]);
  });

  it('shows an error alert on failed submit, keeps the question for retry, and clears stale errors on reopen', async () => {
    const client = makeClient({
      analyzeInbox: vi.fn().mockRejectedValue(new Error('network down')),
    });
    const { rerenderDrawer } = renderDrawer({
      client: client as unknown as DaemonClient,
    });

    const input = screen.getByTestId('inbox-ask-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Retry me' } });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));

    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(input.value).toBe('Retry me');

    rerenderDrawer({ open: false });
    rerenderDrawer({ open: true });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('portals into WebShellPortalRootContext, supports narrow/RTL/StrictMode, and passes five-locale parity checks', () => {
    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);
    try {
      renderDrawer(
        { narrow: true },
        { language: 'ar', portalRoot, strict: true },
      );
      const drawer = portalRoot.querySelector(
        '[data-testid="inbox-ask-drawer"]',
      );
      expect(drawer).not.toBeNull();
      expect(drawer?.getAttribute('data-narrow')).toBe('true');
      expect(drawer?.getAttribute('data-vaul-drawer-direction')).toBe('left');
    } finally {
      portalRoot.remove();
    }

    const en = askMessages(0);
    const keys = Object.keys(en).sort();
    expect(keys.length).toBeGreaterThan(15);
    for (const index of [1, 2, 3, 4, 5] as const) {
      const locale = askMessages(index);
      expect(Object.keys(locale).sort()).toEqual(keys);
      for (const key of keys) {
        const value = locale[key]!;
        expect(value.trim(), `${index}:${key}`).not.toBe('');
        expect(value, `${index}:${key}`).not.toBe(en[key]);
        if (index === 2) {
          expect(`${key}: ${value}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });
});
