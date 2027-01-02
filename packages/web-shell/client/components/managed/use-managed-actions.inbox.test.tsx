// @vitest-environment jsdom

import { webcrypto } from 'node:crypto';
import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedAgentPendingAction,
} from './managed-agent-provider';
import { pendingQuestion } from './managed-question.test-fixtures';
import { useManagedActions } from './use-managed-actions';

const first = { ...pendingQuestion(), createdAt: 1 };
const child = { ...first, sessionId: 'child', createdAt: 2 };
const target = {
  ownerSessionId: first.sessionId,
  actionSessionId: child.sessionId,
  actionId: child.actionId,
  expiresAt: child.expiresAt,
};
const listPending = vi.fn();
const respond = vi.fn();
const provider = {
  actions: { listPending, respond },
} as unknown as ManagedAgentProvider;
let root: ReturnType<typeof createRoot>;
let state: ReturnType<typeof useManagedActions>;
function Probe(props: {
  client: string;
  session: string;
  turn?: string;
  enabled?: boolean;
  summaryFailed?: boolean;
  includeChildren?: boolean;
}) {
  state = useManagedActions(
    provider,
    props.session,
    props.client,
    props.enabled,
    [],
    props.includeChildren ?? true,
    props.summaryFailed ?? false,
    props.turn,
  );
  return null;
}
async function renderProbe(props: {
  client: string;
  session: string;
  turn?: string;
  enabled?: boolean;
  summaryFailed?: boolean;
  includeChildren?: boolean;
}) {
  await act(async () =>
    root.render(
      <Probe
        client={props.client}
        session={props.session}
        turn={props.turn}
        enabled={props.enabled}
        summaryFailed={props.summaryFailed}
        includeChildren={props.includeChildren}
      />,
    ),
  );
}
async function render(
  client = 'one',
  session = first.sessionId,
  turn?: string,
) {
  await renderProbe({ client, session, turn, enabled: true });
}
async function flush() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}
afterEach(() => {
  act(() => root.unmount());
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['client', 'navigation', 'second click'])(
  'ignores a late read after %s',
  async (change) => {
    root = createRoot(document.createElement('div'));
    listPending.mockResolvedValue([first, child]);
    await render();
    const late = Promise.withResolvers<ManagedAgentPendingAction[]>();
    listPending.mockReturnValueOnce(late.promise);
    act(() => state.focusInboxAction(target));
    expect(state.inboxStatus).toBe('loading');
    if (change === 'client') await render('two');
    else if (change === 'navigation') {
      await render('one', 'other');
      await render();
    } else
      await act(async () =>
        state.focusInboxAction({ ...target, actionSessionId: first.sessionId }),
      );
    await act(async () => late.resolve([child]));
    expect(state.action).toBe(first);
    expect(state.inboxStatus).toBeUndefined();
    expect(respond).not.toHaveBeenCalled();
  },
);

it('clears a missed inbox request only when a new turn starts', async () => {
  root = createRoot(document.createElement('div'));
  listPending.mockResolvedValue([]);
  await render('one', first.sessionId, 'turn-1');
  act(() => state.focusInboxAction(target));
  await act(async () => flush());
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();

  const sameTurn = { ...first, actionId: 'same-turn' };
  listPending.mockResolvedValue([sameTurn]);
  await act(async () => state.retry());
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();

  await render('one', first.sessionId, undefined);
  await act(async () => state.retry());
  expect(state.inboxStatus).toBe('unavailable');

  const nextTurn = {
    ...first,
    actionId: 'new-edit',
    turnId: 'turn-2',
    toolName: 'NewEdit',
  };
  listPending.mockResolvedValue([nextTurn]);
  await render('one', first.sessionId, 'turn-2');
  await act(async () => flush());
  expect(state.inboxStatus).toBeUndefined();
  expect(state.action).toEqual(nextTurn);
});

it('does not select an old card while a new turn read is pending', async () => {
  root = createRoot(document.createElement('div'));
  const oldCard = { ...first, actionId: 'old' };
  listPending.mockResolvedValue([oldCard]);
  await render('one', first.sessionId, 'turn-1');
  await act(async () => flush());
  act(() =>
    state.focusInboxAction({
      ...target,
      actionSessionId: first.sessionId,
      actionId: 'missing',
    }),
  );
  await act(async () => flush());
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();

  const late = Promise.withResolvers<ManagedAgentPendingAction[]>();
  listPending.mockReturnValueOnce(late.promise);
  flushSync(() => {
    root.render(
      <Probe client="one" session={first.sessionId} turn="turn-2" enabled />,
    );
  });
  expect(state.inboxStatus).toBe('loading');
  expect(state.actions).toEqual([]);
  expect(state.action).toBeUndefined();
  const next = { ...first, actionId: 'new', turnId: 'turn-2' };
  await act(async () => late.resolve([next]));
  await act(async () => flush());
  expect(state.inboxStatus).toBeUndefined();
  expect(state.action).toEqual(next);
});

it('records the first known turn after an unknown-turn miss, then clears on a later turn', async () => {
  root = createRoot(document.createElement('div'));
  const oldCard = { ...first, actionId: 'old' };
  listPending.mockResolvedValue([oldCard]);
  await render('one', first.sessionId, undefined);
  await act(async () => flush());
  act(() =>
    state.focusInboxAction({
      ...target,
      actionSessionId: first.sessionId,
      actionId: 'missing',
    }),
  );
  await act(async () => flush());
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();

  const late = Promise.withResolvers<ManagedAgentPendingAction[]>();
  listPending.mockReturnValueOnce(late.promise);
  await render('one', first.sessionId, 'turn-1');
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();
  await act(async () => late.resolve([oldCard]));
  await act(async () => flush());
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();

  const next = { ...first, actionId: 'next', turnId: 'turn-2' };
  listPending.mockResolvedValue([next]);
  await render('one', first.sessionId, 'turn-2');
  await act(async () => flush());
  expect(state.inboxStatus).toBeUndefined();
  expect(state.action).toEqual(next);
});

it('resets the retry budget when a fresh focus starts', async () => {
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
  const busy = () => Object.assign(new Error('busy'), { status: 503 });
  listPending.mockRejectedValue(busy());
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    enabled: true,
    includeChildren: false,
  });
  await act(async () => flush());
  for (const delay of [2_000, 5_000, 10_000]) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(delay);
    });
    await act(async () => flush());
  }
  expect(state.inboxStatus).toBeUndefined();

  listPending.mockRejectedValueOnce(busy()).mockResolvedValue([first, child]);
  act(() => state.focusInboxAction(target));
  await act(async () => flush());
  expect(state.inboxStatus).toBe('loading');
  expect(state.action).toBeUndefined();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  await act(async () => flush());
  expect(state.inboxStatus).toBeUndefined();
  expect(state.action).toBe(child);
});

it('resets the retry budget when a new turn starts', async () => {
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
  const busy = () => Object.assign(new Error('busy'), { status: 503 });
  const oldCard = { ...first, actionId: 'old' };
  listPending.mockResolvedValue([oldCard]);
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    turn: 'turn-1',
    enabled: true,
    includeChildren: false,
  });
  await act(async () => flush());
  act(() =>
    state.focusInboxAction({
      ...target,
      actionSessionId: first.sessionId,
      actionId: 'missing',
    }),
  );
  await act(async () => flush());
  expect(state.inboxStatus).toBe('unavailable');

  listPending.mockRejectedValue(busy());
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    turn: 'turn-2',
    enabled: true,
    includeChildren: false,
  });
  await act(async () => flush());
  for (const delay of [2_000, 5_000, 10_000]) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(delay);
    });
    await act(async () => flush());
  }
  expect(state.inboxStatus).toBe('unavailable');

  const next = { ...first, actionId: 'next', turnId: 'turn-3' };
  listPending.mockRejectedValueOnce(busy()).mockResolvedValue([next]);
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    turn: 'turn-3',
    enabled: true,
    includeChildren: false,
  });
  await act(async () => flush());
  expect(state.inboxStatus).toBe('loading');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  await act(async () => flush());
  expect(state.inboxStatus).toBeUndefined();
  expect(state.action).toEqual(next);
});

it('suppresses old cards and resets retry budget on a turn change while loading', async () => {
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
  const busy = () => Object.assign(new Error('busy'), { status: 503 });
  const oldCard = { ...first, actionId: 'old' };
  listPending.mockResolvedValue([oldCard]);
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    turn: 'turn-1',
    enabled: true,
    includeChildren: false,
  });
  await act(async () => flush());
  expect(state.action).toEqual(oldCard);

  listPending.mockRejectedValueOnce(busy());
  act(() => state.focusInboxAction(target));
  await act(async () => flush());
  expect(state.inboxStatus).toBe('loading');

  listPending.mockRejectedValueOnce(busy()).mockResolvedValue([child]);
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    turn: 'turn-2',
    enabled: true,
    includeChildren: false,
  });
  expect(state.inboxStatus).toBe('loading');
  expect(state.actions).toEqual([]);
  expect(state.action).toBeUndefined();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  await act(async () => flush());
  expect(state.inboxStatus).toBeUndefined();
  expect(state.action).toEqual(child);
});

it('suppresses old cards when the turn changes before a focus read settles', async () => {
  root = createRoot(document.createElement('div'));
  const oldCard = { ...first, actionId: 'old' };
  listPending.mockResolvedValue([oldCard]);
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    turn: 'turn-1',
    enabled: true,
    includeChildren: false,
  });
  await act(async () => flush());
  expect(state.action).toEqual(oldCard);

  const late = Promise.withResolvers<ManagedAgentPendingAction[]>();
  listPending.mockReturnValue(late.promise);
  flushSync(() => {
    state.focusInboxAction(target);
    root.render(
      <Probe
        client="one"
        session={first.sessionId}
        turn="turn-2"
        enabled
        includeChildren={false}
      />,
    );
  });
  expect(state.inboxStatus).toBe('loading');
  expect(state.actions).toEqual([]);
  expect(state.action).toBeUndefined();
  await act(async () => {
    late.resolve([child]);
    await flush();
  });
  expect(state.inboxStatus).toBeUndefined();
  expect(state.action).toEqual(child);
});

it('preserves the known turn baseline if a focus read misses while the turn is ending', async () => {
  root = createRoot(document.createElement('div'));
  const oldCard = { ...first, actionId: 'old' };
  listPending.mockResolvedValue([oldCard]);
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    turn: 'turn-1',
    enabled: true,
    includeChildren: false,
  });
  await act(async () => flush());

  const mid = Promise.withResolvers<ManagedAgentPendingAction[]>();
  listPending.mockReturnValueOnce(mid.promise);
  act(() => state.focusInboxAction(target));
  await act(async () => flush());
  const late = Promise.withResolvers<ManagedAgentPendingAction[]>();
  listPending.mockReturnValueOnce(late.promise);
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    turn: undefined,
    enabled: true,
    includeChildren: false,
  });
  await act(async () => {
    mid.resolve([oldCard]);
    late.resolve([oldCard]);
    await flush();
  });
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();

  const next = { ...first, actionId: 'next', turnId: 'turn-2' };
  listPending.mockResolvedValue([next]);
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    turn: 'turn-2',
    enabled: true,
    includeChildren: false,
  });
  await act(async () => flush());
  expect(state.inboxStatus).toBeUndefined();
  expect(state.action).toEqual(next);
});

it('preserves the known turn baseline when focusing again while activeTurnId is missing', async () => {
  root = createRoot(document.createElement('div'));
  const oldCard = { ...first, actionId: 'old' };
  listPending.mockResolvedValue([oldCard]);
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    turn: 'turn-1',
    enabled: true,
    includeChildren: false,
  });
  await act(async () => flush());
  act(() =>
    state.focusInboxAction({
      ...target,
      actionSessionId: first.sessionId,
      actionId: 'missing',
    }),
  );
  await act(async () => flush());
  expect(state.inboxStatus).toBe('unavailable');

  await renderProbe({
    client: 'one',
    session: first.sessionId,
    turn: undefined,
    enabled: true,
    includeChildren: false,
  });
  await act(async () => flush());
  const late = Promise.withResolvers<ManagedAgentPendingAction[]>();
  listPending.mockReturnValue(late.promise);
  act(() => state.focusInboxAction(target));
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    turn: 'turn-2',
    enabled: true,
    includeChildren: false,
  });
  expect(state.inboxStatus).toBe('loading');
  expect(state.actions).toEqual([]);
  await act(async () => {
    late.resolve([child]);
    await flush();
  });
  expect(state.inboxStatus).toBeUndefined();
  expect(state.action).toEqual(child);
});

it('reports unavailable after exhausted retries for a child-inclusive focus', async () => {
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
  const busy = () => Object.assign(new Error('busy'), { status: 503 });
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    enabled: undefined,
    includeChildren: true,
  });
  act(() => state.focusInboxAction(target));
  expect(state.inboxStatus).toBe('loading');
  listPending.mockRejectedValue(busy());
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    enabled: true,
    includeChildren: true,
  });
  await act(async () => flush());
  for (const delay of [2_000, 5_000, 10_000]) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(delay);
    });
    await act(async () => flush());
  }
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();
});

it('reports unavailable when the new turn list read fails terminally', async () => {
  root = createRoot(document.createElement('div'));
  const oldCard = { ...first, actionId: 'old' };
  listPending.mockResolvedValue([oldCard]);
  await render('one', first.sessionId, 'turn-1');
  await act(async () => flush());
  act(() =>
    state.focusInboxAction({
      ...target,
      actionSessionId: first.sessionId,
      actionId: 'missing',
    }),
  );
  await act(async () => flush());
  listPending.mockRejectedValueOnce(
    Object.assign(new Error('gone'), { status: 404 }),
  );
  await render('one', first.sessionId, 'turn-2');
  await act(async () => flush());
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();
});

it('keeps the focused request while a retryable list failure backs off', async () => {
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
  listPending.mockResolvedValue([first, child]);
  await render();
  await act(async () => flush());
  listPending
    .mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 503 }))
    .mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 503 }))
    .mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 503 }))
    .mockResolvedValue([first, child]);
  act(() => state.focusInboxAction(target));
  await act(async () => flush());
  for (const delay of [2_000, 5_000, 10_000]) {
    expect(state.inboxStatus).toBe('loading');
    expect(state.action).toBeUndefined();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(delay);
    });
  }
  expect(state.inboxStatus).toBeUndefined();
  expect(state.action).toBe(child);
});

it('marks the focused request unavailable when the list failure is terminal', async () => {
  root = createRoot(document.createElement('div'));
  listPending.mockResolvedValue([first, child]);
  await render();
  await act(async () => flush());
  listPending.mockRejectedValue(
    Object.assign(new Error('gone'), { status: 404 }),
  );
  act(() => state.focusInboxAction(target));
  await act(async () => flush());
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();
});

it('does not retry a terminal list failure with child-inclusive reads', async () => {
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    enabled: undefined,
    includeChildren: true,
  });
  act(() => state.focusInboxAction(target));
  listPending.mockRejectedValue(
    Object.assign(new Error('gone'), { status: 404 }),
  );
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    enabled: true,
    includeChildren: true,
  });
  await act(async () => flush());
  expect(state.inboxStatus).toBe('unavailable');
  expect(listPending).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  await act(async () => flush());
  expect(listPending).toHaveBeenCalledTimes(1);
});

it('ignores a stale inbox focus callback after identity changes', async () => {
  root = createRoot(document.createElement('div'));
  listPending.mockResolvedValue([first, child]);
  await render('one');
  await act(async () => flush());
  const staleFocus = state.focusInboxAction;
  await render('two');
  await act(async () => flush());
  listPending.mockClear();
  act(() => staleFocus(target));
  expect(state.inboxStatus).toBeUndefined();
  expect(listPending).not.toHaveBeenCalled();
});

it('does not select a listed request that expired after the inbox click', async () => {
  root = createRoot(document.createElement('div'));
  const expired = { ...child, expiresAt: Date.now() - 1 };
  listPending.mockResolvedValue([first, expired]);
  await render();
  await act(async () => flush());
  act(() => state.focusInboxAction(target));
  await act(async () => flush());
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();
});

it('does not match an in-flight or answered inbox request', async () => {
  vi.stubGlobal('crypto', webcrypto);
  root = createRoot(document.createElement('div'));
  const question = { ...first, actionId: 'question-target' };
  const sibling = { ...first, actionId: 'question-sibling', createdAt: 9 };
  const targetQuestion = {
    ownerSessionId: question.sessionId,
    actionSessionId: question.sessionId,
    actionId: question.actionId,
    expiresAt: question.expiresAt,
  };
  listPending.mockResolvedValue([question, sibling]);
  const deferred = Promise.withResolvers<void>();
  respond.mockReturnValueOnce(deferred.promise);
  await render();
  await act(async () => flush());
  let answering!: Promise<unknown>;
  act(() => {
    answering = state.respond(question, {
      kind: 'question',
      answers: [
        { questionId: 'q2', optionIds: ['q2o2', 'q2o1'], text: 'custom' },
        { questionId: 'q1', optionIds: ['q1o2'] },
      ],
    });
  });
  await act(async () => flush());
  expect(respond).toHaveBeenCalledTimes(1);

  act(() => state.focusInboxAction(targetQuestion));
  await act(async () => flush());
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();

  await act(async () => {
    deferred.resolve();
    await answering;
  });
  await act(async () => flush());
  act(() => state.focusInboxAction(targetQuestion));
  await act(async () => flush());
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();
});

it('marks the focused request unavailable when the summary definitively fails', async () => {
  root = createRoot(document.createElement('div'));
  await renderProbe({ client: 'one', session: first.sessionId });
  act(() => state.focusInboxAction(target));
  expect(state.inboxStatus).toBe('loading');
  await renderProbe({
    client: 'one',
    session: first.sessionId,
    summaryFailed: true,
  });
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();
});

it('does not hide a manual response failure behind a delayed selection', async () => {
  root = createRoot(document.createElement('div'));
  const approval = {
    ...first,
    kind: 'permission' as const,
    toolName: 'edit',
    options: [{ id: 'allow', label: 'Allow' }],
  };
  listPending.mockResolvedValue([approval, child]);
  await render();
  await act(async () => flush());
  const late = Promise.withResolvers<ManagedAgentPendingAction[]>();
  listPending.mockReturnValueOnce(late.promise);
  const failure = new Error('failed');
  respond.mockRejectedValueOnce(failure);
  act(() => state.focusInboxAction(target));
  await act(async () => {
    await expect(state.respond(approval, 'allow')).rejects.toBe(failure);
  });
  await act(async () => late.resolve([approval, child]));
  expect(state.action).toBe(approval);
  expect(state.answerError).toBe(failure);
});

it('reports a focused approval whose answer terminally failed as unavailable', async () => {
  root = createRoot(document.createElement('div'));
  const base = {
    ...first,
    kind: 'permission' as const,
    toolName: 'edit',
    options: [{ id: 'allow', label: 'Allow' }],
  };
  const expired = {
    ...base,
    responseFailureCode: 'action_response_decision_expired',
  };
  const sibling = { ...base, actionId: 'sibling' };
  listPending.mockResolvedValue([expired, sibling]);
  await render();
  await act(async () => flush());
  expect(state.action).toBe(sibling);
  act(() =>
    state.focusInboxAction({
      ...target,
      actionSessionId: first.sessionId,
      actionId: first.actionId,
    }),
  );
  await act(async () => flush());
  expect(state.inboxStatus).toBe('unavailable');
  expect(state.action).toBeUndefined();
});
