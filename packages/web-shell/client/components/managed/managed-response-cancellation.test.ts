import { expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { fetchManagedFleetSnapshot } from './managed-fleet-adapter';
import { sendManagedResponse } from './managed-response-guard';
import { makeManagedSessionSummary } from './managed-sessions-page.test-helpers';

const a = { sessionId: 'a' };
const b = { sessionId: 'b' };
const request = { clientId: 'first', idempotencyKey: 'edit:allow' };
const action = {
  ...a,
  actionId: 'edit',
  kind: 'permission' as const,
  state: 'requested',
  toolName: 'edit',
  functionCallId: 'call',
  inputRevision: 1,
  policyRevision: 'v1',
  source: { kind: 'tool_call', id: 'call' },
  createdAt: 1,
  expiresAt: Date.now() + 600000,
  options: [{ id: 'allow', label: 'Allow' }],
};
const terminal = {
  ...action,
  responseFailureCode: 'action_response_decision_expired',
};
const done = { data: [terminal], hasMore: false };
const more = { data: [], hasMore: true, nextCursor: 'next' };
const fallback = { error: 'page_too_large' };

function fixture(
  productScope: string,
  fetch: typeof globalThis.fetch,
  ids: string[],
  batch = true,
) {
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://fixture.invalid',
    productScope,
    fetch,
  });
  provider.listSessions = vi.fn().mockResolvedValue({
    sessions: ids.map((id) =>
      makeManagedSessionSummary(id, {
        capabilities: { actions: true, actionQueryBatch: batch },
      }),
    ),
    hasMore: false,
  });
  return provider;
}

it.each(['independent', 'continuation', 'fallback A', 'fallback B first'])(
  'keeps completed A after cancelling %s with B pending',
  async (mode) => {
    const held = Promise.withResolvers<Response>();
    const waiting = Promise.withResolvers<void>();
    const ids = mode === 'fallback B first' ? ['b', 'a'] : ['a', 'b'];
    const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
      const { targets, sessionId } = JSON.parse(String(init?.body));
      if (targets?.length === 2)
        return Response.json({
          results: ids.map((id) => ({
            sessionId: id,
            ...(id === 'a'
              ? mode === 'fallback A'
                ? fallback
                : { page: done }
              : mode === 'fallback B first'
                ? fallback
                : { page: more }),
          })),
        });
      if (sessionId === 'a') return Response.json(done);
      waiting.resolve();
      return held.promise;
    });
    const provider = fixture(mode, fetch, ids, mode !== 'independent');
    const abort = new AbortController();
    const snapshot = fetchManagedFleetSnapshot(provider, {
      clientId: 'first',
      signal: abort.signal,
      pendingOnly: true,
      concurrency: 1,
    });
    await waiting.promise;
    abort.abort();
    held.resolve(Response.json({ data: [], hasMore: false }));
    await expect(snapshot).rejects.toMatchObject({ name: 'AbortError' });
    const remount = fixture(
      mode,
      vi
        .fn()
        .mockResolvedValue(Response.json({ data: [action], hasMore: false })),
      ['a'],
    );
    const [stale] = await remount.actions!.listPending('a', request);
    const send = vi
      .spyOn(remount.actions!, 'respond')
      .mockResolvedValue(undefined);
    expect(await sendManagedResponse(remount, stale!, 'allow', request)).toBe(
      false,
    );
    expect(send).not.toHaveBeenCalled();
    expect(
      await sendManagedResponse(
        remount,
        { ...action, inputRevision: 2 },
        'allow',
        request,
      ),
    ).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const other = fixture(mode + '-other', vi.fn(), ['a']);
    vi.spyOn(other.actions!, 'respond').mockResolvedValue(undefined);
    expect(await sendManagedResponse(other, action, 'allow', request)).toBe(
      true,
    );
  },
);

it.each([
  'late',
  'invalid envelope',
  'wrong owner',
  'invalid peer row',
  'late fallback',
  'invalid revision',
  'invalid revision first',
  'incomplete target',
])('does not remember a terminal row from %s', async (mode) => {
  const abort = new AbortController();
  let calls = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    calls += 1;
    if (mode === 'late fallback') {
      if (calls === 1)
        return Response.json({ results: [{ ...a, ...fallback }] });
      abort.abort();
      return Response.json(done);
    }
    if (mode.startsWith('invalid revision')) {
      const data = [terminal, { ...terminal, inputRevision: 1.5 }];
      if (mode.endsWith('first')) data.reverse();
      return Response.json({ results: [{ ...a, page: { ...done, data } }] });
    }
    if (mode === 'late') abort.abort();
    if (mode === 'incomplete target' && calls > 1)
      throw Error('page unavailable');
    const page =
      mode === 'invalid peer row'
        ? { ...done, data: [terminal, null] }
        : mode === 'incomplete target'
          ? { ...more, data: [terminal] }
          : done;
    return Response.json({
      results: [
        {
          ...(mode === 'invalid envelope' || mode === 'wrong owner' ? b : a),
          page,
        },
      ],
    });
  });
  const provider = fixture(mode, fetch, [mode === 'wrong owner' ? 'b' : 'a']);
  const snapshot = fetchManagedFleetSnapshot(provider, {
    clientId: 'first',
    signal: abort.signal,
    pendingOnly: true,
  });
  if (mode.startsWith('late'))
    await expect(snapshot).rejects.toMatchObject({ name: 'AbortError' });
  else {
    const result = await snapshot;
    expect(result.pendingQueue).toEqual([]);
    expect(result.partialWarnings).toContain('actions');
  }
  const send = vi
    .spyOn(provider.actions!, 'respond')
    .mockResolvedValue(undefined);
  expect(await sendManagedResponse(provider, action, 'allow', request)).toBe(
    true,
  );
  expect(send).toHaveBeenCalledTimes(1);
});
