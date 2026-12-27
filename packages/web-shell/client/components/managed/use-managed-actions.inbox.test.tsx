// @vitest-environment jsdom

import { act } from 'react';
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
function Probe({ client, session }: { client: string; session: string }) {
  state = useManagedActions(provider, session, client, true, [], true);
  return null;
}
async function render(client = 'one', session = first.sessionId) {
  await act(async () =>
    root.render(<Probe client={client} session={session} />),
  );
}
afterEach(() => {
  act(() => root.unmount());
  vi.resetAllMocks();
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
