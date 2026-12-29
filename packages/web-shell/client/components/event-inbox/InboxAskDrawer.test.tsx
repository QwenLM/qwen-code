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
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonInboxAnalysis } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import {
  dispatchOverlayEscape,
  overlayStack,
  registerOverlay,
} from '../overlays/overlay-stack';
import { InboxAskDrawer } from './InboxAskDrawer';
import styles from './InboxAskDrawer.module.css';
import { buildInboxAskPrompt } from './inbox-ask-context';
import { INBOX_BUSY_RETRY_DELAYS_MS } from './inbox-ask-request';
import {
  makeAnalysis,
  makeClient,
  makeInitial,
  renderDrawer,
  T0,
  TARGET_WITH_SELECTION,
  TRUSTED_WORKSPACES,
} from './InboxAskDrawer.test-helpers';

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
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

const inboxBusyError = () =>
  Object.assign(
    new Error('POST /daemon/inbox/agent: Inbox analysis in progress'),
    {
      status: 429,
      body: { error: 'Inbox analysis in progress' },
    },
  );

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

    const bodyEl = screen
      .getByTestId('inbox-ask-scope-all')
      .closest('[data-vaul-no-drag]') as HTMLElement;
    const footerEl = screen
      .getByTestId('inbox-ask-input')
      .closest('footer') as HTMLElement;
    expect(bodyEl.classList.contains(styles.hidden)).toBe(false);
    expect(footerEl.classList.contains(styles.hidden)).toBe(false);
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
    expect(bodyEl.classList.contains(styles.hidden)).toBe(true);
    expect(footerEl.classList.contains(styles.hidden)).toBe(true);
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
    expect(bodyEl.classList.contains(styles.hidden)).toBe(false);
    expect(footerEl.classList.contains(styles.hidden)).toBe(false);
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
    const actionInspect = within(actionsSection).getByTestId(
      'inbox-ask-action-inspect-act-archive',
    );
    expect(
      within(actionsSection).queryByTestId(
        'inbox-ask-action-inspect-act-escalate',
      ),
    ).toBeTruthy();
    fireEvent.click(actionInspect);
    await waitFor(() =>
      expect(screen.getByText('Readonly session transcript body')).toBeTruthy(),
    );
    expect(client.getSessionTranscriptPage).toHaveBeenLastCalledWith(
      'sess-9',
      expect.objectContaining({ direction: 'backward', limit: 250 }),
    );
    fireEvent.click(screen.getByTestId('inbox-source-back'));
    expect(screen.getByTestId('inbox-ask-actions')).toBeTruthy();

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
              eventNumber: 77,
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
          actions: [
            {
              actionId: 'act-untrusted',
              kind: 'archive_session',
              risk: 'low',
              title: 'Untrusted action',
              reason: 'Not inspectable',
              workspaceId: 'ws-beta',
              sessionId: 'sess-untrusted',
              eventId: 'evt-untrusted',
              eventVersion: 'v1',
              executable: true,
            },
          ],
        }),
      ),
    });
    const { onClose } = renderDrawer({
      client: client as unknown as DaemonClient,
      workspaces: TRUSTED_WORKSPACES,
      allowNumberLink: true,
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
    expect(
      within(eventNode.parentElement!).getByRole('button', {
        name: 'Copy number E77',
      }),
    ).toBeTruthy();
    const actionCard = screen.getByTestId('inbox-ask-action-act-untrusted');
    expect(
      within(actionCard).getByRole('button', { name: 'Copy number E77' }),
    ).toBeTruthy();
    expect(
      within(actionCard).queryByRole('button', { name: 'Copy link E77' }),
    ).toBeNull();
    expect(
      screen.queryByTestId('inbox-ask-action-inspect-act-untrusted'),
    ).toBeNull();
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

  it('retries the latest question when the cancelled request still holds the daemon busy', async () => {
    vi.useFakeTimers();
    const first = Promise.withResolvers<DaemonInboxAnalysis>();
    const seen: string[] = [];
    const signals: AbortSignal[] = [];
    const client = makeClient({
      analyzeInbox: vi.fn(
        (request: { question?: string }, signal?: AbortSignal) => {
          seen.push(request.question ?? '');
          if (signal) signals.push(signal);
          if (seen.length === 1) return first.promise;
          if (seen.length === 2) return Promise.reject(inboxBusyError());
          return Promise.resolve(
            makeAnalysis({ answer: 'Latest retried answer' }),
          );
        },
      ),
    });
    renderDrawer({ client: client as unknown as DaemonClient });

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'First question' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Latest question' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));

    expect(signals[0]?.aborted).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(seen).toHaveLength(2);
    expect(screen.getByTestId('inbox-ask-loading')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INBOX_BUSY_RETRY_DELAYS_MS[0]);
    });
    expect(seen).toHaveLength(3);
    expect(screen.getByText('Latest retried answer')).toBeTruthy();
    expect(seen[1]).toContain('Latest question');
    expect(seen[2]).toBe(seen[1]);
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      first.resolve(makeAnalysis({ answer: 'Stale first answer' }));
      await Promise.resolve();
    });
    expect(screen.getByText('Latest retried answer')).toBeTruthy();
    expect(screen.queryByText('Stale first answer')).toBeNull();
  });

  it('cancels a busy retry wait when the drawer stops', async () => {
    vi.useFakeTimers();
    const client = makeClient({
      analyzeInbox: vi
        .fn()
        .mockRejectedValueOnce(inboxBusyError())
        .mockResolvedValue(makeAnalysis({ answer: 'Late retry answer' })),
    });
    renderDrawer({ client: client as unknown as DaemonClient });

    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Stop during backoff' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(client.analyzeInbox).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('inbox-ask-loading')).toBeTruthy();
    fireEvent.click(screen.getByTestId('inbox-ask-stop'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(client.analyzeInbox).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Late retry answer')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-loading')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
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

  it('shows copyable numbers on numbered sources and in the read-only preview header', async () => {
    window.history.replaceState(null, '', '/event-inbox');
    const analysis = makeAnalysis({
      events: [{ ...makeAnalysis().events[0]!, eventNumber: 77 }],
      groups: [
        {
          title: 'Numbered issue',
          reason: 'Inspect the original event',
          disposition: 'human',
          eventIds: ['evt-1'],
        },
      ],
      actions: [
        {
          actionId: 'act-inspect',
          kind: 'escalate_human',
          risk: 'high',
          title: 'Review numbered issue',
          reason: 'Inspect the original event',
          workspaceId: 'ws-alpha',
          sessionId: 'sess-7',
          eventId: 'evt-1',
          eventVersion: 'v1',
          executable: false,
        },
      ],
    });
    const client = makeClient({
      analyzeInbox: vi.fn().mockResolvedValue(analysis),
    });
    const { rerenderDrawer } = renderDrawer({
      client: client as unknown as DaemonClient,
      workspaces: TRUSTED_WORKSPACES,
      allowNumberLink: true,
    });
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Show numbered source' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    const actionCard = await screen.findByTestId(
      'inbox-ask-action-act-inspect',
    );
    expect(
      within(actionCard).getByRole('button', { name: 'Copy number E77' }),
    ).toBeTruthy();
    const eventRow = await screen.findByTestId('inbox-ask-event-evt-1');
    expect(
      within(eventRow.parentElement!).getByRole('button', {
        name: 'Copy number E77',
      }),
    ).toBeTruthy();
    fireEvent.click(eventRow);
    await screen.findByText('Readonly session transcript body');
    const header = screen.getByTestId('inbox-source-back').parentElement!;
    expect(
      within(header).getByRole('button', { name: 'Copy number E77' }),
    ).toBeTruthy();
    expect(
      within(header).getByRole('button', { name: 'Copy link E77' }),
    ).toBeTruthy();
    rerenderDrawer({ allowNumberLink: false });
    expect(
      within(header).getByRole('button', { name: 'Copy number E77' }),
    ).toBeTruthy();
    expect(
      within(header).queryByRole('button', { name: 'Copy link E77' }),
    ).toBeNull();
  });
});
