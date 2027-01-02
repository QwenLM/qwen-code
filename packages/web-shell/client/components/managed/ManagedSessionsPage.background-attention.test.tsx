// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import { startManagedBackgroundPoll } from './managed-sidebar-bridge';
import { ManagedGatewayContext } from './ManagedStandaloneSidebar';
import { stubMatchMedia } from './managed-right-panel.test-helpers';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary as summary,
  makeManagedSessionTranscript as transcript,
} from './managed-sessions-page.test-helpers';

const mockDraft = vi.hoisted(() => ({
  text: 'unfinished',
  setText: vi.fn(),
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ capabilities: { features: [] } }),
  isAgentTool: () => false,
}));
vi.mock('../MessageList', () => ({ MessageList: () => null }));
vi.mock('../ChatEditor', async () => {
  const React = await import('react');
  return {
    ChatEditor: React.forwardRef(function MockChatEditor(_props, ref) {
      React.useImperativeHandle(
        ref,
        () =>
          ({
            focus: () => {},
            getInlineTagPlacements: () => [],
            getInlineTags: () => [],
            getReplyQuotes: () => [],
            getTags: () => [],
            getText: () => mockDraft.text,
            hasAttachments: () => false,
            hasInput: () => false,
            setText: (text: string) => {
              mockDraft.setText(text);
              mockDraft.text = text;
            },
          }) as never,
      );
      return <textarea data-draft defaultValue={mockDraft.text} />;
    }),
  };
});

const local = 'ws-local';
const external = 'pw_0123456789abcdef';
const approval = 'Waiting for approval';
const question = 'User input needed';
let root: Root;
let container: HTMLDivElement;
let nav: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  mockDraft.text = 'unfinished';
  mockDraft.setText.mockClear();
  localStorage.clear();
  sessionStorage.clear();
  stubMatchMedia(true);
  container = document.body.appendChild(document.createElement('div'));
  nav = document.body.appendChild(document.createElement('aside'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  nav.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function tick(ms = 3000) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function fixture(workspaceId = local, unified = false) {
  const selected = summary('here', {
    workspace: { workspaceId, cwdRelative: '.' },
    capabilities: { workspaceTurns: true, canSend: true, canCancel: false },
  });
  const running = summary('there', {
    workspace: {
      workspaceId: workspaceId === local ? external : local,
      cwdRelative: '.',
    },
    phase: 'agent_running',
    updatedAt: 100,
  });
  const done = summary('there', {
    workspace: running.workspace,
    updatedAt: 200,
    lastSequence: 7,
  });
  const list = vi.fn<ManagedAgentProvider['listSessions']>().mockResolvedValue({
    sessions: [selected, { ...running, pendingApproval: true }],
  });
  const detail = vi.fn<ManagedAgentProvider['getSession']>(async (id) =>
    id === 'here' ? selected : running,
  );
  const provider: ManagedAgentProvider = {
    storageKey: 'background-attention',
    titleSearch: true,
    canCancel: false,
    listSessions: list,
    getSession: detail,
    getTranscript: vi.fn().mockResolvedValue(transcript()),
    subscribeEvents: emptyManagedEventStream,
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    queryCancelOperation: vi.fn(),
    cancel: vi.fn(),
    ...(unified && {
      workspaceBinding: {
        agentId: 'agent',
        list: vi.fn().mockResolvedValue({ supported: true, data: [] }),
        get: vi.fn(),
        createEmpty: vi.fn(),
      },
    }),
  };
  const snapshot = vi.fn();
  const mount = async (navigationSearch = '', navigationActive = true) => {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedGatewayContext.Provider value={!unified}>
            <ManagedSessionsPage
              sessionId="here"
              managedAgentProvider={provider}
              onSelectSession={vi.fn()}
              navigationTarget={unified ? nav : undefined}
              onSidebarSnapshotChange={unified ? snapshot : undefined}
              navigationSearch={navigationSearch}
              navigationActive={navigationActive}
            />
          </ManagedGatewayContext.Provider>
        </I18nProvider>,
      );
    });
    await tick(0);
  };
  const row = (id = 'there') =>
    (unified ? nav : container).querySelector(
      `[data-managed-session-id="${id}"]`,
    )!;
  return { selected, running, done, list, detail, mount, row, snapshot };
}

it.each([local, external])(
  'clears the other workspace’s approval when it completes (foreground: %s)',
  async (workspaceId) => {
    const { mount, list, detail, selected, done, row } = fixture(workspaceId);
    await mount();
    expect(row().textContent).toContain(approval);
    detail.mockImplementation(async (id) => (id === 'here' ? selected : done));
    list.mockResolvedValue({
      sessions: [selected, { ...done, pendingApproval: false }],
    });
    await tick();
    expect(row().textContent).toBe(done.title);
    expect(row().querySelector('[data-web-shell-session-running]')).toBeNull();
    await tick(30_000);
    expect(detail.mock.calls.filter(([id]) => id === 'there')).toHaveLength(1);
    expect(row().textContent).toBe(done.title);
    expect(list).toHaveBeenCalledTimes(2);
  },
);

it.each([false, true])(
  'finds the completed 50th row after a concurrent insert: %s',
  async (inserted) => {
    const { mount, list, detail, selected, running, done, row } = fixture();
    const rows = [
      { ...selected, createdAt: 100 },
      ...Array.from({ length: 48 }, (_, i) =>
        summary(`idle-${i}`, {
          createdAt: 99 - i,
          workspace: selected.workspace,
        }),
      ),
      { ...running, createdAt: 51, pendingApproval: true },
      summary('older', { createdAt: 50 }),
    ];
    const completed = { ...done, createdAt: 51 };
    list.mockImplementation(async ({ cursor, limit = 50 }) => {
      const start = cursor
        ? rows.findIndex((s) => `after:${s.sessionId}` === cursor) + 1
        : 0;
      const sessions = rows.slice(start, start + limit);
      return {
        sessions,
        nextCursor:
          start + limit < rows.length
            ? `after:${sessions.at(-1)!.sessionId}`
            : undefined,
      };
    });
    await mount();
    expect(row().textContent).toContain(approval);
    detail.mockImplementation(async (id) =>
      id === 'here' ? selected : completed,
    );
    rows[49] = { ...completed, pendingApproval: false, pendingQuestion: false };
    if (inserted) rows.unshift(summary('other-tab', { createdAt: 101 }));
    await tick();
    expect(list).toHaveBeenCalledTimes(2);
    expect(row().textContent).toBe(done.title + (inserted ? approval : ''));
    await tick();
    expect(row().textContent).toBe(done.title);
    expect(list).toHaveBeenCalledTimes(inserted ? 3 : 2);
    await tick(27_000);
    expect(row().textContent).toBe(done.title);
    expect(list.mock.calls.map(([request]) => request.cursor)).toEqual(
      inserted
        ? [undefined, undefined, 'after:idle-47']
        : [undefined, undefined],
    );
    expect(list.mock.calls.every(([request]) => request.limit === 50)).toBe(
      true,
    );
    expect(detail.mock.calls.filter(([id]) => id === 'there')).toHaveLength(1);
    expect(row('other-tab')).toBeNull();
    expect(row('older')).toBeNull();
  },
);

it('relocates a running row by the session ID tie-breaker but never follows a repeated cursor', async () => {
  const { mount, list, selected, running, row } = fixture();
  list.mockResolvedValueOnce({ sessions: [selected, running] });
  await mount();
  const newer = summary('zzz');
  const checkPage = async (tail: typeof running, nextCursor?: string) => {
    list.mockResolvedValueOnce({ sessions: [tail], nextCursor });
    await tick();
    return list.mock.lastCall![0].cursor;
  };
  expect(await checkPage(summary('aaa'), 'older')).toBeUndefined();
  expect(await checkPage(newer, '  ')).toBeUndefined();
  expect(await checkPage(newer, 'adjacent')).toBeUndefined();
  expect(await checkPage({ ...running, pendingQuestion: true })).toBe(
    'adjacent',
  );
  expect(row().textContent).toContain(question);
  expect(await checkPage(newer, 'adjacent')).toBe('adjacent');
  expect(await checkPage(newer, 'next')).toBe('adjacent');
  expect(row().textContent).toContain(question);
  expect(await checkPage({ ...running, pendingQuestion: false })).toBe('next');
  expect(row().textContent).toBe(running.title);
});

it('bounds neighbour misses and denials without starving another loaded page or changing Load more', async () => {
  const { mount, list, selected, running, done, row } = fixture(local, true);
  const waiting = {
    ...done,
    sessionId: 'waiting',
    createdAt: 5,
    agentId: 'owner',
    pendingApproval: true,
  };
  const displaced = {
    sessions: [summary('newer', { createdAt: 6 })],
    nextCursor: 'probe',
  };
  list.mockResolvedValueOnce({
    sessions: [selected, running],
    nextCursor: 'second',
  });
  await mount();
  const more = () =>
    nav.querySelector<HTMLButtonElement>(
      '[aria-label="Load more Managed sessions"]',
    )!;
  list.mockResolvedValueOnce({ sessions: [waiting], nextCursor: 'foreground' });
  await act(async () => more().click());
  const cleared = { ...waiting, pendingApproval: false };
  const first = { sessions: [{ ...running, pendingQuestion: true }] };
  for (const result of [
    summary('missing', { createdAt: 6 }),
    new Error('403'),
    { ...cleared, workspace: selected.workspace },
    { ...cleared, agentId: 'other' },
    { ...cleared, createdAt: 4 },
    { ...cleared, lifecycleStatus: 'archived' },
    cleared,
  ]) {
    list
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(displaced)
      .mockResolvedValueOnce(first);
    if (result instanceof Error) list.mockRejectedValueOnce(result);
    else
      list.mockResolvedValueOnce({ sessions: [result], nextCursor: 'no-scan' });
    const before = list.mock.calls.length;
    for (const cursor of [undefined, 'second', undefined, 'probe']) {
      expect(row('waiting').textContent).toContain(approval);
      await tick();
      expect(list.mock.lastCall![0].cursor).toBe(cursor);
      expect(row().textContent).toContain(question);
    }
    expect(list).toHaveBeenCalledTimes(before + 4);
  }
  expect(row('waiting').textContent).not.toContain(approval);
  expect(row('missing')).toBeNull();
  list.mockResolvedValueOnce({ sessions: [] });
  await act(async () => more().click());
  expect(list.mock.lastCall![0].cursor).toBe('foreground');
});

it.each([true, false])(
  'refreshes both reasons independently without a timestamp change (unified: %s)',
  async (unified) => {
    const { mount, list, selected, running, row } = fixture(local, unified);
    list.mockResolvedValue({ sessions: [selected, running] });
    await mount();
    const draft = container.querySelector<HTMLTextAreaElement>('[data-draft]')!;
    draft.value = 'unfinished';
    mockDraft.setText.mockClear();
    expect(row().textContent).toBe(running.title);
    for (const [pendingApproval, pendingQuestion, label] of [
      [true, false, approval],
      [true, true, `${approval} · ${question}`],
      [false, true, question],
      [false, false, ''],
    ] as const) {
      list.mockResolvedValue({
        sessions: [selected, { ...running, pendingApproval, pendingQuestion }],
      });
      await tick();
      expect(row().textContent).toBe(running.title + label);
      expect(row('here').getAttribute('aria-current')).toBe('page');
      expect(
        container.querySelector<HTMLTextAreaElement>('[data-draft]')?.value,
      ).toBe('unfinished');
      expect(mockDraft.setText).not.toHaveBeenCalled();
    }
  },
);

it('closes selected details only after an unfiltered reload omits the cached row', async () => {
  const { mount, list, detail, selected, row } = fixture(local, true);
  list.mockResolvedValueOnce({ sessions: [selected] });
  await mount();
  const trigger = nav.querySelector<HTMLButtonElement>(
    '[aria-label="Session actions: Task here"]',
  )!;
  await act(async () => {
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  const item = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((el) => el.textContent === 'Session details')!;
  await act(async () => item.click());
  const dialog = () =>
    document.querySelector('[data-web-shell-session-details-dialog]');
  expect(dialog()).not.toBeNull();

  list.mockResolvedValue({ sessions: [] });
  await mount('unmatched');
  await tick(300);
  expect(list.mock.lastCall?.[0].titleQuery).toBe('unmatched');
  await tick(9000);
  expect(dialog()).not.toBeNull();

  const pending = Promise.withResolvers<never>();
  detail.mockReturnValue(pending.promise);
  await mount();
  expect(list.mock.lastCall?.[0].titleQuery).toBeUndefined();
  await tick(7900);
  expect(dialog()).not.toBeNull();
  await tick(200);
  expect(dialog()).toBeNull();
  const sidebar = nav.querySelector('[data-managed-sessions-nav]');
  expect(row('here')).not.toBeNull();
  expect(document.activeElement).toBe(sidebar);

  await act(async () => {
    pending.reject(Object.assign(new Error('gone'), { status: 404 }));
  });
  expect(row('here')).toBeNull();
  expect(document.activeElement).toBe(sidebar);
});

it.each([
  { status: 503, listed: false },
  { status: 404, listed: true },
])(
  'keeps the selection when only one source fails: %o',
  async ({ status, listed }) => {
    const { mount, list, detail, selected, row } = fixture(local, true);
    list.mockResolvedValueOnce({ sessions: [selected] });
    await mount();
    detail.mockRejectedValue(
      Object.assign(new Error('unavailable'), { status }),
    );
    list.mockResolvedValue({ sessions: listed ? [selected] : [] });
    await mount('unmatched');
    await tick(300);
    await mount();
    const reads = detail.mock.calls.length;
    await tick(9000);
    expect(detail.mock.calls.length).toBeGreaterThan(reads);
    expect(row('here')).not.toBeNull();
  },
);

it('ignores a poll superseded by clearing search at the same list version', async () => {
  const { mount, list, running, row } = fixture(local, true);
  await mount();
  expect(row().textContent).toContain(approval);
  const slow = Promise.withResolvers<Awaited<ReturnType<typeof list>>>();
  list.mockReturnValueOnce(slow.promise);
  await tick();
  expect(list).toHaveBeenCalledTimes(2);
  list.mockResolvedValueOnce({ sessions: [] });
  await mount('unmatched');
  await tick(300);
  list.mockResolvedValueOnce({
    sessions: [{ ...running, pendingApproval: false }],
  });
  await mount();
  expect(row().textContent).toBe(running.title);
  await act(async () =>
    slow.resolve({ sessions: [{ ...running, pendingApproval: true }] }),
  );
  expect(row().textContent).toBe(running.title);
  await tick();
  expect(row().textContent).toContain(approval);
});

it('rejects an older list result even if the detail still lags both pages', async () => {
  const { mount, list, running, row } = fixture();
  await mount();
  list.mockResolvedValueOnce({
    sessions: [{ ...running, pendingQuestion: true, updatedAt: 120 }],
  });
  await tick();
  expect(row().textContent).toContain(question);
  list.mockResolvedValueOnce({
    sessions: [{ ...running, pendingQuestion: false, updatedAt: 110 }],
  });
  await tick();
  expect(row().textContent).toContain(question);
  list.mockResolvedValueOnce({
    sessions: [{ ...running, pendingQuestion: false, updatedAt: 120 }],
  });
  await tick();
  expect(row().textContent).toBe(running.title + approval);
});

it('keeps unresolved evidence through errors, omissions and stale pages after the detail polling stops', async () => {
  const { mount, list, detail, selected, running, done, row } = fixture();
  await mount();
  detail.mockImplementation(async (id) => (id === 'here' ? selected : done));
  list.mockRejectedValueOnce(new Error('403'));
  await tick();
  expect(row().querySelector('[data-web-shell-session-running]')).toBeNull();
  expect(row().textContent).toContain(approval);
  const cleared = { ...done, pendingApproval: false, pendingQuestion: false };
  for (const sessions of [
    [],
    [done],
    [{ ...running, pendingApproval: false }],
    [{ ...cleared, lastSequence: 6 }],
    [{ ...cleared, workspace: selected.workspace }],
  ]) {
    list.mockResolvedValueOnce({ sessions });
    await tick();
    expect(row().textContent).toBe(done.title + approval);
  }
  list.mockResolvedValueOnce({
    sessions: [{ ...done, pendingQuestion: true }],
  });
  await tick();
  expect(row().textContent).toContain(`${approval} · ${question}`);
  list.mockResolvedValue({ sessions: [cleared] });
  await tick();
  expect(row().textContent).toBe(done.title);
  await tick(9000);
  expect(list).toHaveBeenCalledTimes(9);
  expect(detail.mock.calls.filter(([id]) => id === 'there')).toHaveLength(1);
});

it('drops a pre-hide response, pauses both reads and catches up immediately on restore', async () => {
  const { mount, list, detail, running, row } = fixture(local, true);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  await mount();
  const late = Promise.withResolvers<Awaited<ReturnType<typeof list>>>();
  list.mockReturnValueOnce(late.promise);
  await tick();
  const signal = list.mock.lastCall![0].signal;
  const visibility = async (value: boolean) => {
    hidden.mockReturnValue(value);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  };
  await visibility(true);
  expect(signal?.aborted).toBe(true);
  await tick(12_000);
  expect(list).toHaveBeenCalledTimes(2);
  expect(detail.mock.calls.filter(([id]) => id === 'there')).toHaveLength(1);
  list.mockResolvedValue({
    sessions: [{ ...running, pendingApproval: false, pendingQuestion: true }],
  });
  await visibility(false);
  expect(row().textContent).toBe(running.title + question);
  await act(async () => {
    late.resolve({
      sessions: [{ ...running, pendingApproval: true, pendingQuestion: false }],
    });
  });
  expect(row().textContent).toBe(running.title + question);
});

it('refreshes just one loaded page per tick, retaining both pagination and the unfiltered sidebar during search', async () => {
  const { mount, list, detail, selected, running, row, snapshot } = fixture(
    local,
    true,
  );
  const second = { ...running, sessionId: 'second', title: 'Second' };
  const third = { ...running, sessionId: 'third', title: 'Third' };
  list.mockResolvedValueOnce({
    sessions: [selected, running],
    nextCursor: 'page-2',
  });
  await mount();
  const more = () =>
    nav.querySelector<HTMLButtonElement>(
      '[aria-label="Load more Managed sessions"]',
    )!;
  list.mockResolvedValueOnce({
    sessions: [second, third],
    nextCursor: 'page-3',
  });
  await act(async () => more().click());
  detail.mockImplementation(
    async (id) =>
      [running, second, third, selected].find((s) => s.sessionId === id)!,
  );
  list.mockImplementation(async ({ cursor, titleQuery }) => ({
    sessions: titleQuery
      ? [summary('remote-hit', { title: 'Here too' })]
      : (cursor ? [second, third] : [running]).map((s) => ({
          ...s,
          pendingQuestion: true,
        })),
    nextCursor: 'not-a-navigation-cursor',
  }));
  await tick();
  expect(list).toHaveBeenCalledTimes(3);
  await tick();
  expect(list.mock.calls.map(([req]) => req.cursor)).toEqual([
    undefined,
    'page-2',
    undefined,
    'page-2',
  ]);
  for (const id of ['there', 'second', 'third']) {
    expect(row(id).textContent).toContain(question);
  }
  list.mockResolvedValueOnce({ sessions: [summary('older')] });
  await act(async () => more().click());
  expect(list.mock.lastCall![0].cursor).toBe('page-3');
  await mount('here');
  await tick(300);
  expect(list.mock.lastCall![0].titleQuery).toBe('here');
  expect(row('older')).not.toBeNull();
  detail.mockClear();
  list.mockImplementation(async ({ cursor }) => ({
    sessions: (cursor ? [second, third] : [running]).map((s) => ({
      ...s,
      pendingQuestion: false,
    })),
  }));
  await tick();
  await tick();
  expect(row('there').textContent).toBe(running.title);
  expect(row('second').textContent).toBe(second.title);
  expect(detail.mock.calls.filter(([id]) => id !== 'here')).toHaveLength(0);
  expect(row('older')).not.toBeNull();
  expect(snapshot.mock.lastCall![0].searchCandidates).toContainEqual(
    expect.objectContaining({ sessionId: 'remote-hit' }),
  );
  expect(
    list.mock.calls.slice(-2).map(([req]) => [req.titleQuery, req.cursor]),
  ).toEqual([
    [undefined, undefined],
    [undefined, 'page-2'],
  ]);
});

it.each(['completed', 'agent_running'] as const)(
  'only polls the last selected session’s list flags while the host is showing another surface (%s)',
  async (phase) => {
    const { mount, list, detail, selected, row } = fixture(local, true);
    selected.phase = phase;
    list.mockResolvedValue({
      sessions: [{ ...selected, pendingQuestion: true }],
    });
    await mount();
    await tick();
    expect(list).toHaveBeenCalledOnce();
    await mount('', false);
    expect(row('here').textContent).toContain(question);
    list.mockResolvedValue({
      sessions: [
        {
          ...selected,
          phase: 'completed',
          updatedAt: selected.updatedAt + 1,
          pendingQuestion: false,
        },
      ],
    });
    const selectedSignal = detail.mock.calls[0]![1].signal;
    await tick(9000);
    expect(row('here').textContent).toBe(selected.title);
    expect(
      detail.mock.calls.every(
        ([, options]) => options.signal === selectedSignal,
      ),
    ).toBe(true);
  },
);

it('does not repeat a regular detail read when the list reports completion later in the same tick', async () => {
  const { mount, list, detail, selected, done, row } = fixture();
  await mount();
  const slow = Promise.withResolvers<Awaited<ReturnType<typeof list>>>();
  list.mockReturnValueOnce(slow.promise);
  await tick();
  await act(async () => {
    slow.resolve({ sessions: [{ ...done, pendingApproval: false }] });
  });
  expect(row().textContent).toBe(done.title);
  expect(detail.mock.calls.filter(([id]) => id === 'there')).toHaveLength(1);
  detail.mockImplementation(async (id) => (id === 'here' ? selected : done));
  await tick();
  expect(row().querySelector('[data-web-shell-session-running]')).toBeNull();
  expect(detail.mock.calls.filter(([id]) => id === 'there')).toHaveLength(2);
});

it('confirms an ended background row from the list projection while search hides it, then stops polling', async () => {
  const { mount, list, detail, selected, running, done, row } = fixture(
    local,
    true,
  );
  let completed = false;
  list.mockImplementation(async ({ titleQuery }) => {
    if (titleQuery) return { sessions: [] };
    return {
      sessions: [
        selected,
        completed
          ? { ...done, pendingApproval: false, pendingQuestion: false }
          : { ...running, pendingApproval: true },
      ],
    };
  });
  detail.mockImplementation(async (id) =>
    id === 'here' ? selected : completed ? done : running,
  );
  await mount();
  await mount('unmatched');
  await tick(300);
  completed = true;
  await tick();
  expect(
    row('there').querySelector('[data-web-shell-session-running]'),
  ).toBeNull();
  expect(row('there').textContent).toBe(done.title);
  expect(detail.mock.calls.filter(([id]) => id === 'there')).toHaveLength(1);
  const calls = list.mock.calls.length;
  await tick(30_000);
  expect(list).toHaveBeenCalledTimes(calls);
});

it('keeps detail refreshes moving while a list request is slow', async () => {
  const { mount, list, detail, selected, running, done, row } = fixture(
    local,
    true,
  );
  const ticker = summary('ticker', {
    workspace: running.workspace,
    phase: 'agent_running',
    updatedAt: 100,
  });
  const updated = { ...ticker, title: 'Updated ticker', updatedAt: 200 };
  let tickerReads = 0;
  list.mockResolvedValueOnce({ sessions: [selected, running, ticker] });
  await mount();
  const slow = Promise.withResolvers<Awaited<ReturnType<typeof list>>>();
  list.mockReturnValueOnce(slow.promise);
  detail.mockImplementation(async (id) => {
    if (id === 'here') return selected;
    if (id === 'there') return done;
    tickerReads++;
    return updated;
  });
  await tick();
  expect(
    row('there').querySelector('[data-web-shell-session-running]'),
  ).toBeNull();
  expect(row('ticker').textContent).toBe(updated.title);
  expect(tickerReads).toBe(1);
  expect(list).toHaveBeenCalledTimes(2);
  await tick(27_000);
  expect(tickerReads).toBe(10);
  expect(list).toHaveBeenCalledTimes(2);
  await act(async () => {
    slow.resolve({
      sessions: [
        selected,
        { ...done, pendingApproval: true },
        { ...updated, pendingQuestion: true },
      ],
    });
  });
  await tick(0);
  expect(row('there').textContent).toBe(done.title);
  expect(row('ticker').textContent).toContain(updated.title);
  expect(row('ticker').textContent).toContain(question);
});

it('does not apply an in-flight background detail after that session becomes selected', async () => {
  const stale = Promise.withResolvers<ReturnType<typeof summary>>();
  const getSession = vi.fn().mockReturnValueOnce(stale.promise);
  const provider = {
    storageKey: 'poll',
    canCancel: false,
    listSessions: vi.fn(),
    getSession,
  } as unknown as ManagedAgentProvider;
  let selected = 'here';
  const updates: unknown[] = [];
  const stop = startManagedBackgroundPoll({
    provider,
    clientId: 'client',
    archiveState: 'unarchived',
    sidebarQuery: '',
    read: () => ({
      detailIds: new Set(['there']),
      targets: new Map(),
      sessionId: selected,
    }),
    pages: new Map(),
    nextPage: () => 0,
    onUpdate: (apply) => updates.push(apply),
    isListLoading: () => false,
  });
  await tick();
  expect(getSession).toHaveBeenCalledOnce();
  selected = 'there';
  await act(async () => stale.resolve(summary('there')));
  expect(updates).toEqual([]);
  stop();
});

it('aborts in-flight detail reads on hide and starts a fresh one on restore', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const first = Promise.withResolvers<ReturnType<typeof summary>>();
  const getSession = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue(summary('there', { updatedAt: 200 }));
  const provider = {
    storageKey: 'poll',
    canCancel: false,
    listSessions: vi.fn(),
    getSession,
  } as unknown as ManagedAgentProvider;
  const updates: unknown[] = [];
  const stop = startManagedBackgroundPoll({
    provider,
    clientId: 'client',
    archiveState: 'unarchived',
    sidebarQuery: '',
    read: () => ({
      detailIds: new Set(['there']),
      targets: new Map(),
      sessionId: 'here',
    }),
    pages: new Map(),
    nextPage: () => 0,
    onUpdate: (apply) => updates.push(apply),
    isListLoading: () => false,
  });
  await tick();
  const signal = getSession.mock.calls[0]![1].signal as AbortSignal;
  expect(signal.aborted).toBe(false);
  hidden.mockReturnValue(true);
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(signal.aborted).toBe(true);
  hidden.mockReturnValue(false);
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(getSession).toHaveBeenCalledTimes(2);
  expect(getSession.mock.calls[1]![1].signal.aborted).toBe(false);
  expect(updates).toHaveLength(1);
  await act(async () => first.resolve(summary('there', { updatedAt: 50 })));
  expect(updates).toHaveLength(1);
  stop();
});

it('does not give a target without a page ledger a rotation slot', async () => {
  const listSessions = vi.fn().mockResolvedValue({ sessions: [] });
  const provider = {
    storageKey: 'poll',
    canCancel: false,
    listSessions,
    getSession: vi.fn(),
  } as unknown as ManagedAgentProvider;
  const second = summary('second', {
    workspace: { workspaceId: local, cwdRelative: '.' },
    phase: 'agent_running',
  });
  const phantom = summary('phantom', {
    workspace: second.workspace,
    phase: 'agent_running',
  });
  const stop = startManagedBackgroundPoll({
    provider,
    clientId: 'client',
    archiveState: 'unarchived',
    sidebarQuery: '',
    read: () => ({
      detailIds: new Set(),
      targets: new Map([
        ['second', second],
        ['phantom', phantom],
      ]),
      sessionId: 'here',
    }),
    pages: new Map([['second', { cursor: 'page-2', snapshot: second }]]),
    nextPage: () => 0,
    onUpdate: () => {},
    isListLoading: () => false,
  });
  await tick();
  await tick();
  await tick();
  await tick();
  expect(listSessions.mock.calls.map(([request]) => request.cursor)).toEqual([
    'page-2',
    'page-2',
    'page-2',
    'page-2',
  ]);
  stop();
});

it('keeps in-flight detail polling while search changes and list loading starts', async () => {
  const { mount, list, detail, selected, running, done, row } = fixture(
    local,
    true,
  );
  const pending = Promise.withResolvers<ReturnType<typeof summary>>();
  detail.mockImplementation((id) =>
    id === 'here' ? Promise.resolve(selected) : pending.promise,
  );
  list.mockResolvedValue({ sessions: [selected, running] });
  await mount();
  await tick();
  const calls = detail.mock.calls.filter(([id]) => id === 'there');
  expect(calls).toHaveLength(1);
  const signal = calls[0]![1].signal;
  await mount('here');
  expect(signal.aborted).toBe(false);
  await act(async () => pending.resolve(done));
  expect(
    row('there').querySelector('[data-web-shell-session-running]'),
  ).toBeNull();
});

it('does not publish a new sidebar snapshot when poll responses are unchanged', async () => {
  const { mount, list, detail, selected, running, snapshot } = fixture(
    local,
    true,
  );
  list.mockResolvedValue({ sessions: [selected, running] });
  detail.mockImplementation(async (id) => (id === 'here' ? selected : running));
  await mount();
  await tick();
  const calls = snapshot.mock.calls.length;
  await tick();
  await tick();
  expect(snapshot.mock.calls.length).toBe(calls);
});
