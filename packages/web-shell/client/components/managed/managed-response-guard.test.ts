import { describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedAgentPendingPermissionAction,
} from './managed-agent-provider';
import {
  currentResponseSequence,
  filterPendingResponses,
  sendManagedResponse,
} from './managed-response-guard';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { pendingQuestion } from './managed-question.test-fixtures';
import { fetchManagedFleetSnapshot } from './managed-fleet-adapter';
import { makeManagedSessionSummary } from './managed-sessions-page.test-helpers';
import { questionResponseKey } from './managed-question-response';

type Actions = NonNullable<ManagedAgentProvider['actions']>;
const action: ManagedAgentPendingPermissionAction = {
  sessionId: 's',
  actionId: 'a',
  functionCallId: 'f',
  toolName: 'mock',
  inputRevision: 1,
  policyRevision: 'p',
  expiresAt: Date.now() + 600000,
  options: [
    { id: 'allow', label: 'Allow' },
    { id: 'deny', label: 'Deny' },
  ],
};
const command = { clientId: 'first', idempotencyKey: 'a:allow' };
function fixture(responseScope?: string) {
  const respond = vi.fn<Actions['respond']>();
  const confirmResponse = vi.fn<NonNullable<Actions['confirmResponse']>>();
  const provider = {
    actions: {
      respond,
      confirmResponse,
      responseScope: responseScope
        ? { key: responseScope, identity: responseScope }
        : undefined,
    },
  } as unknown as ManagedAgentProvider;
  return { respond, confirmResponse, provider };
}
describe('page-local managed responses', () => {
  it('fails closed across Java provider recreation without a proven identity', async () => {
    const options = {
      baseUrl: 'https://fixture.invalid',
      fetch: vi.fn<typeof fetch>().mockRejectedValue(new Error('disconnect')),
    };
    const first = createJavaManagedAgentProvider(options);
    const next = createJavaManagedAgentProvider({
      ...options,
      enableTurnTimings: false,
    });
    await expect(
      sendManagedResponse(first, action, 'allow', command),
    ).rejects.toThrow('disconnect');
    expect(await sendManagedResponse(next, action, 'allow', command)).toBe(
      false,
    );
    expect(
      await sendManagedResponse(next, action, 'deny', {
        ...command,
        idempotencyKey: 'a:deny',
      }),
    ).toBe(false);
    expect(options.fetch).toHaveBeenCalledTimes(1);
  });
  it('normalizes the endpoint across query, fragment, default agent and workspace changes but keeps actors isolated', async () => {
    const options = {
      baseUrl: 'https://fixture.invalid/api///?view=one#first',
      productScope: 'host:actor',
      fetch: vi.fn<typeof fetch>().mockRejectedValue(new Error('lost')),
    };
    const first = createJavaManagedAgentProvider(options);
    await expect(
      sendManagedResponse(first, action, 'allow', command),
    ).rejects.toThrow('lost');
    for (const enableWorkspaceBinding of [false, true]) {
      const next = createJavaManagedAgentProvider({
        ...options,
        baseUrl: 'https://fixture.invalid/api?view=two#second',
        agentId: 'alternate',
        enableWorkspaceBinding,
      });
      expect(
        await sendManagedResponse(next, action, 'deny', {
          ...command,
          idempotencyKey: 'a:deny',
        }),
      ).toBe(false);
    }
    expect(options.fetch).toHaveBeenCalledTimes(1);
    expect(first.storageKey).toBe(
      'https://fixture.invalid/api:managed:host:actor',
    );
    const other = createJavaManagedAgentProvider({
      ...options,
      productScope: 'host:other',
    });
    await expect(
      sendManagedResponse(other, action, 'deny', {
        ...command,
        idempotencyKey: 'a:deny',
      }),
    ).rejects.toThrow('lost');
    expect(options.fetch).toHaveBeenCalledTimes(2);
    const restored = createJavaManagedAgentProvider({
      ...options,
      baseUrl: 'https://fixture.invalid/api',
    });
    expect(
      await sendManagedResponse(restored, action, 'deny', {
        ...command,
        idempotencyKey: 'a:deny',
      }),
    ).toBe(false);
    expect(options.fetch).toHaveBeenCalledTimes(2);
  });
  it('retains the decision after failed delivery and only explicitly retries the original key', async () => {
    const { provider, respond } = fixture();
    respond.mockImplementationOnce(async (_, __, opts) => {
      const op = { sessionId: 's', operationId: 'original' };
      opts.onAccepted?.(op);
      opts.onSettlement?.({ ...op, status: 'failed' });
      throw { code: 'action_response_delivery_failed' };
    });
    await expect(
      sendManagedResponse(provider, action, 'allow', command),
    ).rejects.toMatchObject({ code: 'action_response_delivery_failed' });
    expect(
      await sendManagedResponse(provider, action, 'deny', {
        ...command,
        idempotencyKey: 'a:deny',
      }),
    ).toBe(false);
    expect(await sendManagedResponse(provider, action, 'allow', command)).toBe(
      true,
    );
    expect(respond.mock.calls.map((call) => call[2].idempotencyKey)).toEqual([
      'a:allow',
      'a:allow',
    ]);
  });
  it('fences a reconstructed provider, session switch, client change, conflicting option and stale revisions', async () => {
    const first = fixture('actor-a');
    const back = fixture('actor-a');
    const other = fixture('actor-b');
    let disconnect!: () => void;
    first.respond.mockImplementation(
      () =>
        new Promise((_, reject) => {
          disconnect = () => reject(new Error('lost'));
        }),
    );
    const inFlight = sendManagedResponse(
      first.provider,
      action,
      'allow',
      command,
    );
    const send = (changes: Partial<ManagedAgentPendingPermissionAction> = {}) =>
      sendManagedResponse(
        back.provider,
        { ...action, ...changes },
        'allow',
        command,
      );
    expect(await send()).toBe(false);
    disconnect();
    await expect(inFlight).rejects.toThrow('lost');
    expect(
      await sendManagedResponse(back.provider, action, 'deny', {
        ...command,
        idempotencyKey: 'a:deny',
      }),
    ).toBe(false);
    expect(
      await sendManagedResponse(back.provider, action, 'allow', {
        ...command,
        clientId: 'other',
      }),
    ).toBe(false);
    expect(await send({ inputRevision: 2 })).toBe(false);
    expect(await send({ policyRevision: 'v2' })).toBe(false);
    expect(await send({ expiresAt: 0 })).toBe(false);
    expect(back.respond).not.toHaveBeenCalled();
    expect(
      await sendManagedResponse(other.provider, action, 'allow', command),
    ).toBe(true);
    expect(await send({ sessionId: 'different' })).toBe(true);
    expect(await send()).toBe(true);
    expect(await send({ inputRevision: 2 })).toBe(false);
    expect(back.respond).toHaveBeenCalledTimes(2);
  });
  it('rejects changed question text and a different key after disconnect', async () => {
    const { provider, respond } = fixture();
    const q = pendingQuestion();
    const answers = [
      { questionId: 'q1', text: 'one' },
      { questionId: 'q2', text: 'two' },
    ];
    const idempotencyKey = questionResponseKey(q, answers);
    respond.mockRejectedValueOnce(new Error('lost'));
    const send = (items: typeof answers, key: string) =>
      sendManagedResponse(
        provider,
        q,
        { kind: 'question', answers: items },
        { ...command, idempotencyKey: key },
      );
    await expect(send(answers, idempotencyKey)).rejects.toThrow('lost');
    const changed = [answers[0], { questionId: 'q2', text: 'three' }];
    expect(await send(changed, questionResponseKey(q, changed))).toBe(false);
    expect(await send(changed, idempotencyKey)).toBe(false);
    expect(await send(answers, 'different')).toBe(false);
    expect(await send(answers, idempotencyKey)).toBe(true);
    expect(respond).toHaveBeenCalledTimes(2);
  });
  it('hides cancelled rows across unscoped Java provider and client recreation', async () => {
    const options = {
      baseUrl: 'https://cancelled.invalid',
      fetch: vi.fn<typeof fetch>(),
    };
    const original = createJavaManagedAgentProvider(options);
    const next = createJavaManagedAgentProvider(options);
    vi.spyOn(original.actions!, 'respond').mockRejectedValueOnce({
      status: 409,
      code: 'action_cancelled',
    });
    await expect(
      sendManagedResponse(original, action, 'allow', command),
    ).rejects.toMatchObject({ code: 'action_cancelled' });
    expect(
      filterPendingResponses(next, [action], currentResponseSequence()),
    ).toEqual([]);
    expect(
      await sendManagedResponse(next, action, 'allow', {
        ...command,
        clientId: 'changed-client',
      }),
    ).toBe(false);
    expect(options.fetch).not.toHaveBeenCalled();
  });
  it('records a terminal Inbox row before a stale session read can offer it', async () => {
    const { provider, respond } = fixture('inbox-expired');
    const listPending = vi.fn().mockResolvedValue([
      { ...action, responseFailureCode: 'action_response_decision_expired' },
      { ...action, actionId: 'other' },
    ]);
    const source = {
      ...provider,
      listSessions: vi.fn().mockResolvedValue({
        sessions: [
          makeManagedSessionSummary('s', { capabilities: { actions: true } }),
        ],
        hasMore: false,
      }),
      actions: { ...provider.actions!, listPending },
    };
    const snapshot = await fetchManagedFleetSnapshot(source, {
      clientId: 'first',
      pendingOnly: true,
    });
    expect(snapshot.pendingQueue.map((row) => row.actionId)).toEqual(['other']);
    expect(listPending).toHaveBeenCalledTimes(1);
    expect(
      filterPendingResponses(source, [action], currentResponseSequence()),
    ).toEqual([]);
    expect(await sendManagedResponse(source, action, 'allow', command)).toBe(
      false,
    );
    expect(respond).not.toHaveBeenCalled();
  });
  it('keeps a terminal first read across remount and stale responses, independently of client time', async () => {
    const { provider } = fixture('expired');
    const back = fixture('expired');
    const ended = {
      ...action,
      responseFailureCode: 'action_response_decision_expired',
    };
    expect(
      filterPendingResponses(provider, [ended], currentResponseSequence()),
    ).toEqual([]);
    expect(
      filterPendingResponses(
        back.provider,
        [action],
        currentResponseSequence(),
      ),
    ).toEqual([]);
    expect(
      await sendManagedResponse(back.provider, action, 'allow', command),
    ).toBe(false);
    expect(back.respond).not.toHaveBeenCalled();
  });
  it('does not restore a failed response from a poll started before a newer retry in another mount', async () => {
    const { provider, respond } = fixture('stale');
    const back = fixture('stale');
    const failed = {
      ...action,
      responseFailureCode: 'action_response_delivery_failed',
    };
    respond.mockRejectedValueOnce(new Error('lost'));
    await expect(
      sendManagedResponse(provider, action, 'allow', command),
    ).rejects.toThrow('lost');
    const before = currentResponseSequence();
    expect(
      await sendManagedResponse(back.provider, failed, 'allow', command),
    ).toBe(true);
    expect(filterPendingResponses(provider, [failed], before)).toEqual([]);
    expect(
      filterPendingResponses(provider, [failed], currentResponseSequence()),
    ).toEqual([failed]);
    expect(back.respond).toHaveBeenCalledTimes(1);
  });
  it.each([
    'action_cancelled',
    'action_expired',
    'action_already_resolved',
    'action_response_decision_expired',
  ])(
    'does not replay after %s even when a stale read lists it',
    async (code) => {
      const { provider, respond } = fixture();
      respond.mockRejectedValueOnce({ status: 409, code });
      await expect(
        sendManagedResponse(provider, action, 'allow', command),
      ).rejects.toMatchObject({ code });
      expect(
        await sendManagedResponse(provider, action, 'allow', command),
      ).toBe(false);
      expect(respond).toHaveBeenCalledTimes(1);
    },
  );
  it('allows a new action revision after a submitted decision expires', async () => {
    const { provider, respond } = fixture();
    respond.mockRejectedValueOnce({
      status: 409,
      code: 'action_response_decision_expired',
    });
    await expect(
      sendManagedResponse(provider, action, 'allow', command),
    ).rejects.toMatchObject({ code: 'action_response_decision_expired' });
    const revised = { ...action, inputRevision: 2, policyRevision: 'p2' };
    expect(await sendManagedResponse(provider, revised, 'allow', command)).toBe(
      true,
    );
    expect(await sendManagedResponse(provider, action, 'allow', command)).toBe(
      false,
    );
    expect(respond).toHaveBeenCalledTimes(2);
  });
  it('does not report a failed settlement just because the browser clock expired an attempt', async () => {
    const expiresAt = Date.now() + 60_000;
    const short = { ...action, actionId: 'short', expiresAt };
    const { provider, respond } = fixture();
    respond.mockImplementationOnce(async (_action, _response, options) => {
      options.onAccepted?.({
        sessionId: action.sessionId,
        operationId: 'op-short',
      });
      throw new Error('timeout');
    });
    const onSettlement = vi.fn();
    await expect(
      sendManagedResponse(provider, short, 'allow', {
        ...command,
        idempotencyKey: 'short:allow',
        signal: new AbortController().signal,
        onSettlement,
      }),
    ).rejects.toThrow('timeout');
    const now = vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
    try {
      respond.mockResolvedValueOnce(undefined);
      const another = { ...action, actionId: 'another' };
      expect(
        await sendManagedResponse(provider, another, 'allow', {
          ...command,
          idempotencyKey: 'another:allow',
        }),
      ).toBe(true);
      expect(onSettlement).not.toHaveBeenCalled();
      filterPendingResponses(
        provider,
        [
          {
            ...short,
            responseFailureCode: 'action_response_decision_expired',
          },
        ],
        currentResponseSequence(),
      );
      expect(onSettlement).toHaveBeenCalledExactlyOnceWith({
        sessionId: action.sessionId,
        operationId: 'op-short',
        status: 'failed',
      });
    } finally {
      now.mockRestore();
    }
  });
  it('keeps an unmounted unconfirmed reservation across a temporary clock roll-forward', async () => {
    const expiresAt = Date.now() + 60_000;
    const unconfirmed = { ...action, actionId: 'rollback', expiresAt };
    const { provider, respond } = fixture();
    respond.mockImplementationOnce(async (_action, _response, options) => {
      options.onAccepted?.({
        sessionId: action.sessionId,
        operationId: 'op-rollback',
      });
      throw new Error('timeout');
    });
    const abort = new AbortController();
    await expect(
      sendManagedResponse(provider, unconfirmed, 'allow', {
        ...command,
        idempotencyKey: 'rollback:allow',
        signal: abort.signal,
        onSettlement: vi.fn(),
      }),
    ).rejects.toThrow('timeout');
    abort.abort();
    const now = vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
    try {
      respond.mockResolvedValueOnce(undefined);
      expect(
        await sendManagedResponse(
          provider,
          { ...action, actionId: 'other' },
          'allow',
          { ...command, idempotencyKey: 'other:allow' },
        ),
      ).toBe(true);
    } finally {
      now.mockRestore();
    }
    expect(
      await sendManagedResponse(provider, unconfirmed, 'deny', {
        ...command,
        idempotencyKey: 'rollback:deny',
      }),
    ).toBe(false);
    expect(respond).toHaveBeenCalledTimes(2);
  });
  it('requires both wall clock and monotonic expiry before local cleanup after initial clock skew', async () => {
    const base = Date.now();
    const expiresAt = base + 60_000;
    const skewed = { ...action, actionId: 'skewed', expiresAt };
    const { provider, respond } = fixture();
    respond.mockImplementationOnce(async (_action, _response, options) => {
      options.onAccepted?.({
        sessionId: action.sessionId,
        operationId: 'op-skewed',
      });
      throw new Error('timeout');
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt - 10);
    const abort = new AbortController();
    await expect(
      sendManagedResponse(provider, skewed, 'allow', {
        ...command,
        idempotencyKey: 'skewed:allow',
        signal: abort.signal,
        onSettlement: vi.fn(),
      }),
    ).rejects.toThrow('timeout');
    abort.abort();
    clock.mockRestore();
    await new Promise((resolve) => setTimeout(resolve, 50));
    respond.mockResolvedValueOnce(undefined);
    expect(
      await sendManagedResponse(
        provider,
        { ...action, actionId: 'other' },
        'allow',
        { ...command, idempotencyKey: 'other:allow' },
      ),
    ).toBe(true);
    expect(
      await sendManagedResponse(provider, skewed, 'deny', {
        ...command,
        idempotencyKey: 'skewed:deny',
      }),
    ).toBe(false);
    expect(respond).toHaveBeenCalledTimes(2);
  });
  it('keeps an unconfirmed reservation when cleanup precedes clock correction', async () => {
    const base = Date.now();
    const expiresAt = base + 60_000;
    const fastClock = { ...action, actionId: 'fast-clock', expiresAt };
    const { provider, respond } = fixture();
    respond.mockImplementationOnce(async (_action, _response, options) => {
      options.onAccepted?.({
        sessionId: action.sessionId,
        operationId: 'op-fast-clock',
      });
      throw new Error('timeout');
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt - 10);
    const abort = new AbortController();
    await expect(
      sendManagedResponse(provider, fastClock, 'allow', {
        ...command,
        idempotencyKey: 'fast-clock:allow',
        signal: abort.signal,
        onSettlement: vi.fn(),
      }),
    ).rejects.toThrow('timeout');
    abort.abort();
    clock.mockReturnValue(expiresAt + 1000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    respond.mockResolvedValueOnce(undefined);
    expect(
      await sendManagedResponse(
        provider,
        { ...action, actionId: 'other' },
        'allow',
        { ...command, idempotencyKey: 'other:allow' },
      ),
    ).toBe(true);
    clock.mockRestore();
    expect(
      await sendManagedResponse(provider, fastClock, 'deny', {
        ...command,
        idempotencyKey: 'fast-clock:deny',
      }),
    ).toBe(false);
    expect(respond).toHaveBeenCalledTimes(2);
  });
  it('does not remove a newer revision placeholder when an expired attempt rejects late', async () => {
    const { provider, respond } = fixture();
    const old = Promise.withResolvers<void>();
    const current = Promise.withResolvers<void>();
    respond
      .mockImplementationOnce(() => old.promise)
      .mockImplementationOnce(() => current.promise);
    const first = sendManagedResponse(provider, action, 'allow', command);
    expect(respond).toHaveBeenCalledTimes(1);
    filterPendingResponses(
      provider,
      [
        {
          ...action,
          responseFailureCode: 'action_response_decision_expired',
        },
      ],
      currentResponseSequence(),
    );
    const revised = { ...action, inputRevision: 2, policyRevision: 'p2' };
    const second = sendManagedResponse(provider, revised, 'allow', command);
    expect(respond).toHaveBeenCalledTimes(2);
    old.reject(Object.assign(new Error('bad request'), { status: 400 }));
    await expect(first).rejects.toMatchObject({ status: 400 });
    expect(
      await sendManagedResponse(provider, revised, 'deny', {
        ...command,
        idempotencyKey: 'a:deny',
      }),
    ).toBe(false);
    expect(respond).toHaveBeenCalledTimes(2);
    current.resolve();
    expect(await second).toBe(true);
  });
  it('allows a new action revision after a list confirms a lost submission expired', async () => {
    const { provider, respond } = fixture();
    respond.mockRejectedValueOnce(new Error('lost'));
    await expect(
      sendManagedResponse(provider, action, 'allow', command),
    ).rejects.toThrow('lost');
    expect(
      filterPendingResponses(
        provider,
        [
          {
            ...action,
            responseFailureCode: 'action_response_decision_expired',
          },
        ],
        currentResponseSequence(),
      ),
    ).toEqual([]);
    const revised = { ...action, inputRevision: 2, policyRevision: 'p2' };
    expect(await sendManagedResponse(provider, revised, 'allow', command)).toBe(
      true,
    );
    expect(await sendManagedResponse(provider, action, 'allow', command)).toBe(
      false,
    );
    expect(respond).toHaveBeenCalledTimes(2);
  });
  it('notifies each mounted controller once after repeated timeouts', async () => {
    const { provider, respond, confirmResponse } = fixture();
    const op = { sessionId: 's', operationId: 'op' };
    const result = { ...op, status: 'completed' as const };
    respond.mockImplementation(async (_, __, opts) => {
      opts.onAccepted?.(op);
      throw new Error('timeout');
    });
    confirmResponse.mockImplementation(async (_, __, opts) => {
      opts.onAccepted?.(op);
      throw new Error('timeout');
    });
    const first = {
      ...command,
      signal: new AbortController().signal,
      onSettlement: vi.fn(),
    };
    const abort = new AbortController();
    const other = { ...command, signal: abort.signal, onSettlement: vi.fn() };
    for (const options of [first, first, other]) {
      await expect(
        sendManagedResponse(provider, action, 'allow', options),
      ).rejects.toThrow('timeout');
    }
    abort.abort();
    confirmResponse.mockImplementationOnce(async (_, __, opts) => {
      opts.onAccepted?.(op);
      opts.onSettlement?.(result);
    });
    expect(await sendManagedResponse(provider, action, 'allow', command)).toBe(
      true,
    );
    expect(first.onSettlement).toHaveBeenCalledExactlyOnceWith(result);
    expect(other.onSettlement).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it('keeps a refused operation closed across views and stale reads', async () => {
    const { provider, respond } = fixture('refused-operation');
    const other = fixture('refused-operation');
    const op = { sessionId: action.sessionId, operationId: 'op' };
    const failure = { ...op, status: 'failed' as const };
    const code = 'workspace_unavailable';
    const original = {
      ...command,
      signal: new AbortController().signal,
      onSettlement: vi.fn(),
    };
    const peer = {
      ...command,
      signal: new AbortController().signal,
      onSettlement: vi.fn(),
    };
    respond.mockImplementationOnce(async (_, __, opts) => {
      opts.onAccepted?.(op);
      throw new Error('timeout');
    });
    await expect(
      sendManagedResponse(provider, action, 'allow', original),
    ).rejects.toThrow('timeout');

    const confirm = () =>
      sendManagedResponse(other.provider, action, 'allow', peer);
    other.confirmResponse
      .mockRejectedValueOnce({ code })
      .mockImplementationOnce(async (_, __, opts) => {
        opts.onAccepted?.(op);
        opts.onSettlement?.(failure);
        throw { code };
      });
    await expect(confirm()).rejects.toMatchObject({ code });
    expect(original.onSettlement).not.toHaveBeenCalled();
    expect(
      filterPendingResponses(provider, [action], currentResponseSequence()),
    ).toEqual([action]);
    await expect(confirm()).rejects.toMatchObject({ code });
    expect(original.onSettlement).toHaveBeenCalledExactlyOnceWith(failure);
    expect(peer.onSettlement).toHaveBeenCalledExactlyOnceWith(failure);
    expect(
      filterPendingResponses(provider, [action], currentResponseSequence()),
    ).toEqual([]);
    expect(await confirm()).toBe(false);
    expect(other.confirmResponse).toHaveBeenCalledTimes(2);
    expect(respond).toHaveBeenCalledTimes(1);
    expect(other.respond).not.toHaveBeenCalled();
  });

  it('handles a refusal that arrives after the request timed out', async () => {
    const { provider, respond } = fixture();
    const op = { sessionId: action.sessionId, operationId: 'op' };
    const failure = {
      ...op,
      status: 'failed' as const,
      failureCode: 'invalid_action_response',
    };
    const onSettlement = vi.fn();
    respond.mockImplementationOnce(async (_, __, opts) => {
      opts.onAccepted?.(op);
      throw new Error('timeout');
    });
    await expect(
      sendManagedResponse(provider, action, 'allow', {
        ...command,
        onSettlement,
      }),
    ).rejects.toThrow('timeout');
    const opts = respond.mock.calls[0]![2];
    opts.onSettlement?.(failure);
    expect(onSettlement).toHaveBeenCalledExactlyOnceWith(failure);
    expect(
      filterPendingResponses(provider, [action], currentResponseSequence()),
    ).toEqual([]);
  });

  it('does not notify an unmounted sender when the failure code arrives', async () => {
    const { provider, respond } = fixture();
    const op = { sessionId: action.sessionId, operationId: 'op' };
    const abort = new AbortController();
    const onSettlement = vi.fn();
    const failure = { code: 'workspace_unavailable' };
    respond.mockImplementationOnce(async (_, __, opts) => {
      opts.onAccepted?.(op);
      opts.onSettlement?.({ ...op, status: 'failed' });
      abort.abort();
      throw failure;
    });
    await expect(
      sendManagedResponse(provider, action, 'allow', {
        ...command,
        signal: abort.signal,
        onSettlement,
      }),
    ).rejects.toBe(failure);
    expect(onSettlement).not.toHaveBeenCalled();
    expect(
      filterPendingResponses(provider, [action], currentResponseSequence()),
    ).toEqual([]);
  });

  it('never falls back to a write after admission or a failed query', async () => {
    const { provider, respond, confirmResponse } = fixture();
    const send = () => sendManagedResponse(provider, action, 'allow', command);
    respond.mockImplementation(async (_, __, opts) =>
      opts.onAccepted?.({ sessionId: 's', operationId: 'op' }),
    );
    await expect(send()).rejects.toThrow('not confirmed');
    confirmResponse
      .mockRejectedValueOnce({ status: 403 })
      .mockImplementationOnce(async (_, operationId, opts) =>
        opts.onSettlement?.({
          sessionId: 'wrong',
          operationId,
          status: 'completed',
        }),
      )
      .mockImplementationOnce(async (sessionId, operationId, opts) =>
        opts.onSettlement?.({ sessionId, operationId, status: 'completed' }),
      );
    await expect(send()).rejects.toEqual({ status: 403 });
    await expect(send()).rejects.toThrow('mismatch');
    expect(await send()).toBe(true);
    expect(await send()).toBe(false);
    expect(respond).toHaveBeenCalledTimes(1);
    expect(confirmResponse).toHaveBeenCalledTimes(3);
  });
});
