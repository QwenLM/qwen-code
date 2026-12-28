// @vitest-environment jsdom

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { cleanupReact, flushReact } from '../../test/reactHarness';
import type { SessionChatController } from '../../chat-core/contract';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { javaSessionPayload } from './managed-agent-sse.test-fixtures';
import type {
  ManagedAgentPendingAction,
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { pendingQuestion } from './managed-question.test-fixtures';
import {
  useManagedChatController,
  useManagedChatControllerFromState,
} from './use-managed-chat-controller';
import { useManagedSession } from './use-managed-session';
import { useManagedActions } from './use-managed-actions';
import {
  useManagedTurnCancel,
  type ManagedTurnCancelObserver,
} from './use-managed-turn-cancel';
import { useMemo, useRef } from 'react';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function summary(sessionId: string): ManagedAgentSessionSummary {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    activeTurnId: 'turn-1',
    phase: 'agent_running',
    createdAt: 1,
    admittedAt: 1,
    updatedAt: 1,
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: {
      canSend: true,
      canCancel: true,
      actions: true,
    },
  };
}

function event(
  id: number,
  sessionId: string,
  type: ManagedAgentSessionEvent['type'] = 'assistant_delta',
): ManagedAgentSessionEvent {
  return {
    id,
    at: id,
    type,
    sessionId,
    turnId: 'turn-1',
    data: {
      text: `message-${id}`,
      actionId: 'tool_approval_question',
      state: 'requested',
    },
  };
}

function stream() {
  let id = 0;
  const next = new Map<number, (value: ManagedAgentSessionEvent) => void>();
  return {
    async *subscribe(
      signal: AbortSignal,
    ): AsyncGenerator<ManagedAgentSessionEvent> {
      for (;;) {
        if (signal.aborted) return;
        const release = deferred<ManagedAgentSessionEvent | undefined>();
        next.set(id, (value) => release.resolve(value));
        const stop = () => release.resolve(undefined);
        signal.addEventListener('abort', stop, { once: true });
        const received = await release.promise;
        signal.removeEventListener('abort', stop);
        if (received === undefined || signal.aborted) return;
        yield received;
        id++;
      }
    },
    push(value: ManagedAgentSessionEvent) {
      const slot = next.get(id);
      expect(slot).toBeDefined();
      slot!(value);
      next.delete(id);
    },
  };
}

describe('useManagedChatController', () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    cleanupReact();
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  function mount(
    initial: {
      clientId?: string;
      sessionId?: string;
      pending?: readonly ManagedAgentPendingAction[];
    } = {},
  ) {
    const feed = stream();
    let pending = initial.pending ?? [];
    const getSession = vi.fn(async (id: string) => summary(id));
    const submitPrompt = vi.fn<ManagedAgentProvider['submitPrompt']>(
      async (sessionId) => ({
        sessionId,
        turnId: 'turn-1',
        operationId: 'prompt-1',
      }),
    );
    const respond = vi.fn<
      NonNullable<ManagedAgentProvider['actions']>['respond']
    >(async (action, _response, options) => {
      options.onAccepted?.({
        operationId: 'answer-1',
        sessionId: action.sessionId,
      });
      options.onSettlement?.({
        operationId: 'answer-1',
        sessionId: action.sessionId,
        status: 'completed',
      });
    });
    const provider = {
      storageKey: 'fixture:client',
      getSession,
      getTranscript: vi.fn(async () => ({ events: [], lastEventId: 0 })),
      subscribeEvents: vi.fn(
        (_sessionId: string, options: { signal: AbortSignal }) =>
          feed.subscribe(options.signal),
      ),
      submitPrompt,
      cancel: vi.fn(async (sessionId: string, turnId: string) => ({
        sessionId,
        turnId,
        operationId: 'cancel-1',
      })),
      queryCancelOperation: vi.fn(async (sessionId: string) => ({
        sessionId,
        operationId: 'cancel-1',
        type: 'cancel',
        status: 'completed',
        admissionStage: 'java_durable',
        deliveryState: 'confirmed',
        replayed: false,
      })),
      actions: {
        listPending: vi.fn(async (sessionId: string) =>
          pending.filter((action) => action.sessionId === sessionId),
        ),
        get respond() {
          return respond;
        },
      },
    } as unknown as ManagedAgentProvider;
    let controller: SessionChatController | undefined;
    let props = {
      provider,
      clientId: initial.clientId ?? 'client-1',
      sessionId: initial.sessionId ?? 'session-1',
    };
    function Probe(current: typeof props) {
      controller = useManagedChatController(current);
      return null;
    }
    root = createRoot(document.createElement('div'));
    const render = (next: Partial<typeof props> = {}) => {
      props = { ...props, ...next };
      return act(async () => {
        root!.render(
          <StrictMode>
            <I18nProvider language="en">
              <Probe {...props} />
            </I18nProvider>
          </StrictMode>,
        );
        await Promise.resolve();
      });
    };
    return {
      provider,
      submitPrompt,
      get controller() {
        return controller;
      },
      render,
      emit: feed.push,
      get pending() {
        return pending;
      },
      setPending(next: readonly ManagedAgentPendingAction[]) {
        pending = next;
      },
    };
  }

  it('keeps one controller across ordinary updates and preserves question identity for expiry-only changes', async () => {
    const action = pendingQuestion();
    const h = mount({ pending: [action] });
    await h.render();
    await flushReact();
    const controller = h.controller!;
    expect(h.controller!.pendingQuestions).toHaveLength(1);
    const rawInput = h.controller!.pendingQuestions[0]!.request.rawInput;
    const request = h.controller!.pendingQuestions[0]!.request;

    h.setPending([{ ...action, expiresAt: action.expiresAt + 60_000 }]);
    await act(async () => h.emit(event(2, action.sessionId, 'action_updated')));
    await flushReact();
    expect(h.controller).toBe(controller);
    expect(h.controller!.pendingQuestions[0]!.request.rawInput).toBe(rawInput);
    expect(h.controller!.pendingQuestions[0]!.request).toBe(request);
  });

  it('binds a pre-admission turn result to the matching pending submission and encodes attachments', async () => {
    const h = mount();
    await h.render();
    const controller = h.controller!;
    await flushReact();
    const submission = deferred<{
      sessionId: string;
      turnId: string;
      operationId: string;
    }>();
    vi.mocked(h.provider.submitPrompt).mockReturnValue(submission.promise);
    const png = btoa('\x89PNG\r\n\x1a\n');
    const promise = controller.submit({
      text: 'Review',
      images: [{ data: png, media_type: 'image/png' }],
      files: [
        {
          name: 'notes.md',
          media_type: 'text/markdown',
          data: Object.assign(new Blob(['notes'], { type: 'text/markdown' }), {
            arrayBuffer: async () => new TextEncoder().encode('notes').buffer,
          }),
        },
      ],
    });
    await flushReact();
    expect(h.submitPrompt).toHaveBeenCalledTimes(1);
    expect(h.submitPrompt.mock.calls[0]?.[1]).toEqual({
      text: 'Review',
      input: [
        { type: 'input_text', text: 'Review' },
        {
          type: 'input_file',
          name: 'notes.md',
          mime_type: 'text/markdown',
          text: 'notes',
        },
        { type: 'input_image', mime_type: 'image/png', data: png },
      ],
    });
    expect(h.submitPrompt.mock.calls[0]?.[2].idempotencyKey).toMatch(
      /^managed_/,
    );

    await act(async () => h.emit(event(2, 'session-1', 'completed')));
    await flushReact();
    expect(controller.operations[0]?.state).toBe('pending');
    submission.resolve({
      sessionId: 'session-1',
      turnId: 'turn-1',
      operationId: 'prompt-1',
    });
    const result = await promise;
    expect(result).toEqual({
      admission: 'accepted',
      outcome: 'established',
      target: { sessionId: 'session-1' },
    });
    expect(
      vi.mocked(h.provider.getSession).mock.calls.length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('shows an optimistic user bubble before submitPrompt resolves and reconciles without duplicates', async () => {
    const h = mount();
    await h.render();
    await flushReact();
    const submission = deferred<{
      sessionId: string;
      turnId: string;
      operationId: string;
    }>();
    vi.mocked(h.provider.submitPrompt).mockReturnValueOnce(submission.promise);

    const promise = h.controller!.submit({ text: 'optimistic managed' });
    await flushReact();

    expect(
      h.controller!.messages.filter(
        (m) => m.role === 'user' && m.content === 'optimistic managed',
      ),
    ).toHaveLength(1);

    submission.resolve({
      sessionId: 'session-1',
      turnId: 'turn-opt',
      operationId: 'op-opt',
    });
    await promise;
    await act(async () =>
      h.emit({
        ...event(2, 'session-1', 'accepted'),
        turnId: 'turn-opt',
        data: { prompt: [{ type: 'text', text: 'optimistic managed' }] },
      }),
    );
    await flushReact();

    const userBubbles = h.controller!.messages.filter(
      (m) => m.role === 'user' && m.content === 'optimistic managed',
    );
    expect(userBubbles).toHaveLength(1);
    expect(userBubbles[0]!.id).not.toMatch(/^optimistic-managed:/);
  });

  it.each([409, 503])(
    'classifies submit transport failures as unaccepted or unknown (%s)',
    async (status) => {
      const h = mount();
      await h.render();
      await flushReact();
      vi.mocked(h.provider.submitPrompt).mockRejectedValue(
        Object.assign(new Error(`status ${status}`), { status }),
      );
      const result = await h.controller!.submit({ text: 'uncertain' });
      expect(result.admission).toBe(status === 409 ? 'rejected' : 'unknown');
      expect(h.controller!.operations).toEqual([]);
    },
  );

  it('keeps admission accepted and leaks no unhandled rejection when the post-admission summary refresh fails', async () => {
    const h = mount();
    await h.render();
    await flushReact();
    const reads = vi.mocked(h.provider.getSession).mock.calls.length;
    vi.mocked(h.provider.getSession).mockRejectedValueOnce(
      Object.assign(new Error('refresh blip'), { status: 503 }),
    );
    // web-shell ignores unhandled errors off Linux, so pin the absence here.
    const unhandled: unknown[] = [];
    const capture = (error: unknown) => unhandled.push(error);
    process.on('unhandledRejection', capture);
    try {
      const result = await h.controller!.submit({ text: 'refresh blip' });
      await flushReact();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(result.admission).toBe('accepted');
      expect(h.controller!.operations[0]?.state).toBe('running');
      expect(
        vi.mocked(h.provider.getSession).mock.calls.length,
      ).toBeGreaterThan(reads);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', capture);
    }
  });

  it('swallows the post-admission refresh rejection when the owner switches mid-refresh', async () => {
    const h = mount();
    await h.render();
    await flushReact();
    const refresh = deferred<ManagedAgentSessionSummary>();
    vi.mocked(h.provider.getSession).mockReturnValueOnce(refresh.promise);
    const unhandled: unknown[] = [];
    const capture = (error: unknown) => unhandled.push(error);
    process.on('unhandledRejection', capture);
    try {
      const submission = h.controller!.submit({ text: 'switch mid-refresh' });
      await flushReact();
      await h.render({ sessionId: 'other' });
      refresh.resolve(summary('session-1'));
      const result = await submission;
      await flushReact();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(result.admission).toBe('accepted');
      expect(h.controller!.sessionId).toBe('other');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', capture);
    }
  });

  it('preserves structured question fields and keeps late operation failure distinct from fulfilment', async () => {
    const action = pendingQuestion();
    const h = mount({ pending: [action] });
    await h.render();
    await flushReact();
    const finish = deferred<void>();
    let options:
      | Parameters<NonNullable<ManagedAgentProvider['actions']>['respond']>[2]
      | undefined;
    vi.mocked(h.provider.actions!.respond).mockImplementation(
      async (_action, _answers, command) => {
        options = command;
        command.onAccepted?.({
          operationId: 'answer-1',
          sessionId: action.sessionId,
        });
        await finish.promise;
      },
    );
    const promise = h.controller!.respondQuestion(action.actionId, [
      { questionId: 'q1', value: '', optionIds: ['q1o2'] },
      {
        questionId: 'q2',
        value: '',
        optionIds: ['q2o1'],
        text: 'Separate text, kept',
      },
    ]);
    await flushReact();
    const accepted = await promise;
    expect(accepted.outcome).toBe('unsettled');
    expect(h.provider.actions!.respond).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: action.actionId }),
      {
        kind: 'question',
        answers: [
          { questionId: 'q1', optionIds: ['q1o2'] },
          {
            questionId: 'q2',
            optionIds: ['q2o1'],
            text: 'Separate text, kept',
          },
        ],
      },
      expect.objectContaining({
        clientId: 'client-1',
      }),
    );
    expect(options!.idempotencyKey).toMatch(/^question:/);
    await act(async () => {
      options!.onSettlement?.({
        operationId: 'answer-1',
        sessionId: action.sessionId,
        status: 'failed',
      });
      finish.resolve();
    });
    expect(h.controller!.operations[0]?.state).toBe('failed');
  });

  it('does not regard a fulfilled provider without observation as accepted', async () => {
    const action = pendingQuestion();
    const h = mount({ pending: [action] });
    await h.render();
    await flushReact();
    vi.mocked(h.provider.actions!.respond).mockResolvedValue(undefined);
    const result = await h.controller!.respondQuestion(action.actionId, [
      { questionId: 'q1', value: '', optionIds: ['q1o2'] },
      { questionId: 'q2', value: '', optionIds: ['q2o1'] },
    ]);
    expect(result.admission).toBe('unknown');
  });

  it('captures cancellation for the original turn and preserves native terminal outcomes', async () => {
    const h = mount();
    await h.render();
    await flushReact();
    const result = await act(async () => h.controller!.cancel());
    await flushReact();
    expect(result.admission).toBe('accepted');
    expect(result.outcome).toBe('unsettled');
    expect(h.controller!.operations.at(-1)?.state).toBe('established');
    expect(h.provider.cancel).toHaveBeenCalledWith(
      'session-1',
      'turn-1',
      expect.objectContaining({ clientId: 'client-1' }),
    );
  });

  it('maps cancel recovery_blocked to unsettled rather than established', async () => {
    const h = mount();
    vi.mocked(h.provider.cancel).mockResolvedValue({
      sessionId: 'session-1',
      turnId: 'turn-1',
      operationId: 'cancel-blocked',
    });
    vi.mocked(h.provider.queryCancelOperation).mockResolvedValue({
      sessionId: 'session-1',
      operationId: 'cancel-blocked',
      type: 'cancel',
      status: 'recovery_blocked',
      admissionStage: 'java_durable',
      deliveryState: 'confirmed',
      replayed: false,
    });
    await h.render();
    await flushReact();
    const blocked = await act(async () => h.controller!.cancel());
    await flushReact();
    expect(blocked.admission).toBe('accepted');
    expect(h.controller!.operations).toEqual([
      expect.objectContaining({
        kind: 'cancel',
        state: 'unsettled',
      }),
    ]);
  });

  it('separates owners and discards late responses after an owner switch', async () => {
    const action = pendingQuestion();
    const h = mount({ pending: [action] });
    await h.render();
    await flushReact();
    const original = h.controller!;
    const settle = deferred<void>();
    let lateObserver:
      | ((value: {
          operationId: string;
          sessionId: string;
          status: 'completed';
        }) => void)
      | undefined;
    vi.mocked(h.provider.actions!.respond).mockImplementation(
      async (_action, _answers, command) => {
        lateObserver = command.onSettlement;
        command.onAccepted?.({
          operationId: 'answer-1',
          sessionId: action.sessionId,
        });
        await settle.promise;
      },
    );
    await h.controller!.respondQuestion(action.actionId, [
      { questionId: 'q1', value: '', optionIds: ['q1o2'] },
      { questionId: 'q2', value: '', optionIds: ['q2o1'] },
    ]);
    await h.render({ sessionId: 'other' });
    await flushReact();
    expect(h.controller).not.toBe(original);
    expect(h.controller!.sessionId).toBe('other');
    lateObserver?.({
      operationId: 'answer-1',
      sessionId: 'session-1',
      status: 'completed',
    });
    settle.resolve();
    expect(h.controller!.operations).toEqual([]);

    const second = h.controller;
    await h.render({ clientId: 'client-other' });
    expect(h.controller).not.toBe(second);
  });

  it('enforces canSend and canCancel without dispatching disabled commands', async () => {
    const h = mount();
    vi.mocked(h.provider.getSession).mockResolvedValue({
      ...summary('session-1'),
      capabilities: { canSend: false, canCancel: false, actions: true },
    });
    await h.render();
    await flushReact();
    const submitResult = await h.controller!.submit({ text: 'denied' });
    expect(submitResult.admission).toBe('rejected');
    expect(h.submitPrompt).not.toHaveBeenCalled();

    const cancelResult = await h.controller!.cancel();
    expect(cancelResult.admission).toBe('rejected');
    expect(h.provider.cancel).not.toHaveBeenCalled();
  });

  it('rejects locally invalid input before dispatching submitPrompt', async () => {
    const h = mount();
    await h.render();
    await flushReact();
    const result = await h.controller!.submit({
      text: 'bad image',
      images: [{ data: btoa('not-a-png'), media_type: 'image/png' }],
    });
    expect(result.admission).toBe('rejected');
    expect(h.submitPrompt).not.toHaveBeenCalled();
  });

  it('allows a new action revision after an accepted older response expires in the list', async () => {
    const first: ManagedAgentPendingAction = {
      actionId: 'perm-expire',
      sessionId: 'session-1',
      turnId: 'turn-1',
      functionCallId: 'call-expire',
      toolName: 'write_file',
      inputRevision: 1,
      policyRevision: 'hosted-tool-approval/1',
      expiresAt: Date.now() + 600_000,
      options: [
        { id: 'allow', label: 'Allow' },
        { id: 'deny', label: 'Deny' },
      ],
    };
    const h = mount({ pending: [first] });
    await h.render();
    await flushReact();
    const pendingFirst = deferred<void>();
    const respond = vi.mocked(h.provider.actions!.respond);
    respond
      .mockImplementationOnce(async (_action, _response, options) => {
        options.onAccepted?.({
          sessionId: first.sessionId,
          operationId: 'op-expire-1',
        });
        await pendingFirst.promise;
        throw new Error('timeout');
      })
      .mockImplementationOnce(async (_action, _response, options) => {
        options.onAccepted?.({
          sessionId: first.sessionId,
          operationId: 'op-expire-2',
        });
        options.onSettlement?.({
          sessionId: first.sessionId,
          operationId: 'op-expire-2',
          status: 'completed',
        });
      });
    const admitted = await h.controller!.respondApproval(
      first.actionId,
      'allow',
    );
    expect(admitted.admission).toBe('accepted');
    await flushReact();

    h.setPending([
      { ...first, responseFailureCode: 'action_response_decision_expired' },
    ]);
    await act(async () => h.emit(event(2, first.sessionId, 'action_updated')));
    await flushReact();
    expect(h.controller!.pendingApprovals).toEqual([]);

    const revised = {
      ...first,
      inputRevision: 2,
      policyRevision: 'hosted-tool-approval/2',
    };
    h.setPending([revised]);
    await act(async () => h.emit(event(3, first.sessionId, 'action_updated')));
    await flushReact();
    expect(h.controller!.pendingApprovals.map((item) => item.id)).toEqual([
      first.actionId,
    ]);
    await act(async () => {
      const retry = await h.controller!.respondApproval(
        first.actionId,
        'allow',
      );
      expect(retry.admission).toBe('accepted');
    });
    expect(respond).toHaveBeenCalledTimes(2);
    pendingFirst.resolve();
    await flushReact();
  });

  it('binds immediate completion of a re-admitted response with the same operation ID', async () => {
    const action = pendingQuestion();
    const h = mount({ pending: [action] });
    await h.render();
    await flushReact();
    const op = { sessionId: action.sessionId, operationId: 'same-op' };
    const respond = vi.mocked(h.provider.actions!.respond);
    respond
      .mockImplementationOnce(async (_, __, opts) => {
        opts.onAccepted?.(op);
        opts.onSettlement?.({ ...op, status: 'failed' });
        throw Object.assign(new Error('delivery'), {
          code: 'action_response_delivery_failed',
        });
      })
      .mockImplementationOnce(async (_, __, opts) => {
        opts.onAccepted?.(op);
        opts.onSettlement?.({ ...op, status: 'completed' });
      });
    const answer = () =>
      h.controller!.respondQuestion(action.actionId, [
        { questionId: 'q1', value: '', optionIds: ['q1o1'] },
        { questionId: 'q2', value: '', optionIds: ['q2o2'] },
      ]);
    await act(async () => {
      await answer();
    });
    expect(h.controller!.operations.map((o) => o.state)).toEqual(['failed']);
    await act(async () => {
      await answer();
    });
    expect(respond).toHaveBeenCalledTimes(2);
    expect(h.controller!.operations.map((o) => o.state)).toEqual([
      'established',
    ]);
  });

  it('responds to pending approvals with the existing idempotency key and refreshes pending actions on completion', async () => {
    const approval: ManagedAgentPendingAction = {
      actionId: 'perm-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      functionCallId: 'call-1',
      toolName: 'write_file',
      inputRevision: 2,
      policyRevision: 'hosted-tool-approval/1',
      expiresAt: Date.now() + 600_000,
      options: [
        { id: 'allow', label: 'Allow' },
        { id: 'deny', label: 'Deny' },
      ],
    };
    const h = mount({ pending: [approval] });
    await h.render();
    await flushReact();
    const initialReads = vi.mocked(h.provider.actions!.listPending).mock.calls
      .length;
    const finish = deferred<void>();
    let observedCommand:
      | Parameters<NonNullable<ManagedAgentProvider['actions']>['respond']>[2]
      | undefined;
    vi.mocked(h.provider.actions!.respond).mockImplementation(
      async (_action, _response, command) => {
        observedCommand = command;
        command.onAccepted?.({
          operationId: 'op-approval-1',
          sessionId: approval.sessionId,
        });
        await finish.promise;
      },
    );
    const admitted = await h.controller!.respondApproval('perm-1', 'deny');
    expect(admitted).toEqual({
      admission: 'accepted',
      outcome: 'unsettled',
      target: { sessionId: 'session-1', requestId: 'perm-1' },
    });
    expect(h.provider.actions!.respond).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: 'perm-1',
        inputRevision: 2,
        policyRevision: 'hosted-tool-approval/1',
      }),
      'deny',
      expect.objectContaining({
        clientId: 'client-1',
        idempotencyKey: 'perm-1:deny',
      }),
    );
    h.setPending([]);
    await act(async () => {
      observedCommand!.onSettlement?.({
        operationId: 'op-approval-1',
        sessionId: approval.sessionId,
        status: 'completed',
      });
      finish.resolve();
    });
    await flushReact();
    expect(h.controller!.operations[0]?.state).toBe('established');
    expect(
      vi.mocked(h.provider.actions!.listPending).mock.calls.length,
    ).toBeGreaterThan(initialReads);
  });

  it('does not forge accepted admission for a new turn cancel from a prior turn cancel poll settlement', async () => {
    const h = mount();
    vi.mocked(h.provider.cancel).mockResolvedValueOnce({
      sessionId: 'session-1',
      turnId: 'turn-1',
      operationId: 'cancel-turn-1',
    });
    vi.mocked(h.provider.queryCancelOperation)
      .mockResolvedValueOnce({
        sessionId: 'session-1',
        operationId: 'cancel-turn-1',
        type: 'cancel',
        status: 'running',
        admissionStage: 'java_durable',
        deliveryState: 'leased',
        replayed: false,
      })
      .mockResolvedValueOnce({
        sessionId: 'session-1',
        operationId: 'cancel-turn-1',
        type: 'cancel',
        status: 'completed',
        admissionStage: 'java_durable',
        deliveryState: 'confirmed',
        replayed: false,
      });
    await h.render();
    await flushReact();

    const first = await act(async () => h.controller!.cancel());
    expect(first.admission).toBe('accepted');
    expect(h.controller!.operations[0]?.state).toBe('pending');

    // Summary moves to turn-2 while turn-1's cancel intent is still stored in
    // useManagedTurnCancel. Clicking cancel now polls cancel-turn-1 (which has
    // no turnId) and completes it — this must settle turn-1's operation only,
    // never forge accepted admission for turn-2.
    vi.mocked(h.provider.getSession).mockResolvedValue({
      ...summary('session-1'),
      activeTurnId: 'turn-2',
    });
    await act(async () => h.emit(event(2, 'session-1', 'context_changed')));
    await flushReact();

    const second = await act(async () => h.controller!.cancel());
    await flushReact();
    expect(second.admission).toBe('unknown');
    expect(h.provider.cancel).toHaveBeenCalledTimes(1);
    expect(h.controller!.operations[0]?.state).toBe('established');
  });

  it('ignores initial transcript history and loadOlder pages as fresh turn settlements and reports loading state accurately', async () => {
    const initialTranscript = deferred<{
      events: ManagedAgentSessionEvent[];
      lastEventId: number;
      olderCursor?: string;
    }>();
    const h = mount();
    vi.mocked(h.provider.getTranscript).mockImplementation(
      async (_sessionId, options) => {
        if (options.before === 'cursor-older') {
          return {
            events: [
              {
                ...event(1, 'session-1', 'completed'),
                turnId: 'turn-historical',
              },
            ],
            lastEventId: 10,
          };
        }
        return initialTranscript.promise;
      },
    );
    await h.render();
    await flushReact();
    // Initial bootstrap settles session and transcript together, so the
    // controller stays undefined until both arrive.
    expect(h.controller).toBeUndefined();

    await act(async () => {
      initialTranscript.resolve({
        events: [
          {
            ...event(10, 'session-1', 'completed'),
            turnId: 'turn-initial',
          },
        ],
        lastEventId: 10,
        olderCursor: 'cursor-older',
      });
      await Promise.resolve();
    });
    await flushReact();
    expect(h.controller!.transcriptState).toBe('ready');
    expect(h.controller!.hasOlderHistory).toBe(true);

    // Start a deferred submit whose turnId happens to match an older history
    // turn id, then loadOlder() before admission resolves. The historical page
    // (id 1 <= highWaterId 10) must not settle the live submission.
    const inflight = deferred<{
      sessionId: string;
      turnId: string;
      operationId: string;
    }>();
    vi.mocked(h.provider.submitPrompt).mockReturnValueOnce(inflight.promise);
    const submitPromise = h.controller!.submit({ text: 'new turn' });
    await act(async () => {
      await h.controller!.loadOlder!();
    });
    await flushReact();
    inflight.resolve({
      sessionId: 'session-1',
      turnId: 'turn-historical',
      operationId: 'op-live',
    });
    const res = await submitPromise;
    expect(res).toEqual({
      admission: 'accepted',
      outcome: 'unsettled',
      target: { sessionId: 'session-1' },
    });
    expect(h.controller!.operations[0]?.state).toBe('running');
  });

  it('joins a concurrent second cancel intent onto the live admission instead of dropping the first receipt', async () => {
    const h = mount();
    const cancelReceipt = deferred<{
      sessionId: string;
      turnId: string;
      operationId: string;
    }>();
    vi.mocked(h.provider.cancel).mockReturnValueOnce(cancelReceipt.promise);
    vi.mocked(h.provider.queryCancelOperation).mockResolvedValue({
      sessionId: 'session-1',
      operationId: 'cancel-concurrent',
      type: 'cancel',
      status: 'completed',
      admissionStage: 'java_durable',
      deliveryState: 'confirmed',
      replayed: false,
    });
    await h.render();
    await flushReact();

    const first = h.controller!.cancel();
    const second = h.controller!.cancel();
    await flushReact();
    expect(h.provider.cancel).toHaveBeenCalledTimes(1);

    await act(async () => {
      cancelReceipt.resolve({
        sessionId: 'session-1',
        turnId: 'turn-1',
        operationId: 'cancel-concurrent',
      });
      await Promise.resolve();
    });
    const [firstResult, secondResult] = await Promise.all([first, second]);
    await flushReact();
    expect(firstResult.admission).toBe('accepted');
    expect(secondResult.admission).toBe('accepted');
    expect(
      h.controller!.operations.some(
        (op) => op.kind === 'cancel' && op.state === 'established',
      ),
    ).toBe(true);
  });

  it('refuses a different-turn cancel while the first admission is still in flight', async () => {
    const h = mount();
    const cancelReceipt = deferred<{
      sessionId: string;
      turnId: string;
      operationId: string;
    }>();
    vi.mocked(h.provider.cancel).mockReturnValueOnce(cancelReceipt.promise);
    vi.mocked(h.provider.queryCancelOperation).mockResolvedValue({
      sessionId: 'session-1',
      operationId: 'cancel-live-turn-1',
      type: 'cancel',
      status: 'completed',
      admissionStage: 'java_durable',
      deliveryState: 'confirmed',
      replayed: false,
    });
    await h.render();
    await flushReact();

    const first = h.controller!.cancel();
    await flushReact();
    // Branch precondition: the live slot exists with exactly one dispatch
    // and its receipt still pending.
    expect(h.provider.cancel).toHaveBeenCalledTimes(1);

    vi.mocked(h.provider.getSession).mockResolvedValue({
      ...summary('session-1'),
      activeTurnId: 'turn-2',
    });
    await act(async () => h.emit(event(2, 'session-1', 'context_changed')));
    await flushReact();

    const second = h.controller!.cancel();
    await flushReact();
    const secondSettled = await Promise.race([
      second.then(() => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 0)),
    ]);
    expect(secondSettled).toBe('settled');
    const secondResult = await second;
    expect(secondResult.admission).toBe('unknown');
    expect(secondResult.target.turnId).toBe('turn-2');
    expect(h.provider.cancel).toHaveBeenCalledTimes(1);

    await act(async () => {
      cancelReceipt.resolve({
        sessionId: 'session-1',
        turnId: 'turn-1',
        operationId: 'cancel-live-turn-1',
      });
      await Promise.resolve();
    });
    const firstResult = await first;
    await flushReact();
    expect(firstResult.admission).toBe('accepted');
    expect(firstResult.target.turnId).toBe('turn-1');
  });

  it('rejects foreign session summaries, mismatched cancel turn receipts, and foreign action admissions', async () => {
    // 1. Summary sessionId mismatch -> no controller bound
    const mismatched = mount({ sessionId: 'session-expected' });
    vi.mocked(mismatched.provider.getSession).mockResolvedValue(
      summary('session-foreign'),
    );
    await mismatched.render();
    await flushReact();
    expect(mismatched.controller).toBeUndefined();
    act(() => root?.unmount());
    root = undefined;

    // 2. Cancel receipt with mismatched turnId -> unknown admission
    const action = pendingQuestion();
    const h = mount({ pending: [action] });
    vi.mocked(h.provider.cancel).mockResolvedValueOnce({
      sessionId: 'session-1',
      turnId: 'turn-other',
      operationId: 'op-wrong-turn',
    });
    await h.render();
    await flushReact();
    const cancelResult = await act(async () => h.controller!.cancel());
    expect(cancelResult.admission).toBe('unknown');

    // 3. Action onAccepted with foreign sessionId -> unknown admission
    vi.mocked(h.provider.actions!.respond).mockImplementationOnce(
      async (_action, _response, command) => {
        command.onAccepted?.({
          sessionId: 'session-foreign',
          operationId: 'op-foreign',
        });
      },
    );
    const actionResult = await h.controller!.respondQuestion(action.actionId, [
      { questionId: 'q1', value: '', optionIds: ['q1o1'] },
      { questionId: 'q2', value: '', optionIds: ['q2o1'] },
    ]);
    expect(actionResult.admission).toBe('unknown');
  });

  it('returns undefined when no sessionId or matching summary is available', async () => {
    const h = mount({ sessionId: undefined });
    await h.render({ sessionId: undefined });
    await flushReact();
    expect(h.controller).toBeUndefined();
  });

  it('wires a real createJavaManagedAgentProvider over mocked HTTP for structured question admission and settlement', async () => {
    vi.useFakeTimers();
    try {
      const question = pendingQuestion();
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const sessionBody = {
        ...JSON.parse(javaSessionPayload(0)),
        capabilities: { actions: true, tasks: true, artifacts: false },
      };
      const recordedBodies: Array<{ path: string; body: unknown }> = [];
      let operationPoll = 0;
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        const path = url.replace(
          'https://product.example/api/agent/web-shell/v1',
          '',
        );
        const body =
          typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        recordedBodies.push({ path, body });
        if (path === '/sessions/get') {
          return json(sessionBody);
        }
        if (
          path === '/transcript/query' ||
          path === '/transcript/items/query'
        ) {
          return json({
            sessionId: question.sessionId,
            events: [],
            items: [],
            coveredSequence: 0,
            hasMore: false,
            lastSequence: 0,
          });
        }
        if (path === '/events/stream') {
          return new Response(
            new ReadableStream({
              start(controller) {
                init?.signal?.addEventListener('abort', () => {
                  try {
                    controller.close();
                  } catch {
                    // already closed
                  }
                });
              },
            }),
            {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            },
          );
        }
        if (path === '/actions/query') {
          return json({
            data: [
              {
                ...question,
                source: { kind: 'tool_call', id: question.functionCallId },
                state: 'requested',
                createdAt: 1,
              },
            ],
            hasMore: false,
          });
        }
        if (path === '/actions/respond') {
          return json({
            operationId: 'op-real-q-1',
            sessionId: question.sessionId,
            type: 'action_response',
            status: 'pending',
            admissionStage: 'java_durable',
            deliveryState: 'leased',
            replayed: false,
          });
        }
        if (path === '/operations/query') {
          operationPoll += 1;
          return json({
            operationId: 'op-real-q-1',
            sessionId: question.sessionId,
            type: 'action_response',
            status: operationPoll === 1 ? 'running' : 'completed',
            admissionStage: 'java_durable',
            deliveryState: operationPoll === 1 ? 'leased' : 'confirmed',
            replayed: false,
          });
        }
        throw new Error(`Unexpected mocked HTTP route: ${path}`);
      });

      const realProvider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        fetch: fetchImpl,
      });

      let controller: SessionChatController | undefined;
      function RealProbe() {
        controller = useManagedChatController({
          provider: realProvider,
          clientId: 'client-real',
          sessionId: question.sessionId,
        });
        return null;
      }
      root = createRoot(document.createElement('div'));
      await act(async () => {
        root!.render(
          <StrictMode>
            <I18nProvider language="en">
              <RealProbe />
            </I18nProvider>
          </StrictMode>,
        );
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });

      expect(controller).toBeDefined();
      expect(controller!.pendingQuestions).toHaveLength(1);
      expect(controller!.capabilities.tasks).toBe(true);
      expect(controller!.capabilities.artifacts).toBe(false);

      const responsePromise = controller!.respondQuestion(question.actionId, [
        { questionId: 'q1', value: '', optionIds: ['q1o2'] },
        {
          questionId: 'q2',
          value: '',
          optionIds: ['q2o1'],
          text: 'Wire verified text',
        },
      ]);
      await act(async () => {
        await Promise.resolve();
      });
      const admitted = await responsePromise;
      expect(admitted).toEqual({
        admission: 'accepted',
        outcome: 'unsettled',
        target: { sessionId: 'session-1', requestId: question.actionId },
      });
      expect(controller!.operations[0]?.state).toBe('pending');

      const respondCall = recordedBodies.find(
        (entry) => entry.path === '/actions/respond',
      );
      expect(respondCall?.body).toEqual({
        requestId: expect.any(String),
        idempotencyKey: expect.stringMatching(/^question:/),
        sessionId: question.sessionId,
        actionId: question.actionId,
        response: {
          kind: 'question',
          inputRevision: question.inputRevision,
          policyRevision: question.policyRevision,
          answers: [
            { questionId: 'q1', optionIds: ['q1o2'] },
            {
              questionId: 'q2',
              optionIds: ['q2o1'],
              text: 'Wire verified text',
            },
          ],
        },
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(operationPoll).toBeGreaterThanOrEqual(2);
      expect(controller!.operations[0]?.state).toBe('established');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an accepted real provider action unsettled when polling times out without inventing failure or rejection', async () => {
    let confirmed = false;
    vi.useFakeTimers();
    try {
      const question = pendingQuestion();
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const sessionBody = {
        ...JSON.parse(javaSessionPayload(0)),
        capabilities: { actions: true },
      };
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const path = String(input).replace(
          'https://product.example/api/agent/web-shell/v1',
          '',
        );
        if (path === '/sessions/get') return json(sessionBody);
        if (path === '/transcript/query' || path === '/transcript/items/query')
          return json({
            sessionId: question.sessionId,
            events: [],
            items: [],
            coveredSequence: 0,
            hasMore: false,
            lastSequence: 0,
          });
        if (path === '/events/stream') {
          return new Response(
            new ReadableStream({
              start(streamController) {
                init?.signal?.addEventListener('abort', () => {
                  try {
                    streamController.close();
                  } catch {
                    // already closed
                  }
                });
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        if (path === '/actions/query') {
          return json({
            data: [
              {
                ...question,
                source: { kind: 'tool_call', id: question.functionCallId },
                state: 'requested',
                createdAt: 1,
              },
            ],
            hasMore: false,
          });
        }
        if (path === '/actions/respond') {
          return json({
            operationId: 'op-timeout-1',
            sessionId: question.sessionId,
            type: 'action_response',
            status: 'pending',
            admissionStage: 'java_durable',
            deliveryState: 'leased',
            replayed: false,
          });
        }
        if (path === '/operations/query') {
          return json({
            operationId: 'op-timeout-1',
            sessionId: question.sessionId,
            type: 'action_response',
            status: confirmed ? 'completed' : 'running',
            admissionStage: 'java_durable',
            deliveryState: 'leased',
            replayed: false,
          });
        }
        throw new Error(`Unexpected mocked HTTP route: ${path}`);
      });
      const realProvider = createJavaManagedAgentProvider({
        baseUrl: 'https://product.example',
        productScope: 'timeout-fixture',
        fetch: fetchImpl,
      });
      let controller: SessionChatController | undefined;
      function RealProbe() {
        controller = useManagedChatController({
          provider: realProvider,
          clientId: 'client-timeout',
          sessionId: question.sessionId,
        });
        return null;
      }
      root = createRoot(document.createElement('div'));
      await act(async () => {
        root!.render(
          <StrictMode>
            <I18nProvider language="en">
              <RealProbe />
            </I18nProvider>
          </StrictMode>,
        );
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      const admitted = await controller!.respondQuestion(question.actionId, [
        { questionId: 'q1', value: '', optionIds: ['q1o1'] },
        { questionId: 'q2', value: '', optionIds: ['q2o2'] },
      ]);
      expect(admitted.admission).toBe('accepted');
      expect(admitted.outcome).toBe('unsettled');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(controller!.operations).toEqual([
        expect.objectContaining({
          kind: 'question',
          state: 'pending',
        }),
      ]);
      confirmed = true;
      const requests = (suffix: string) =>
        fetchImpl.mock.calls.filter(([url]) => String(url).endsWith(suffix))
          .length;
      const reads = requests('/operations/query');
      await act(async () => {
        const retry = await controller!.respondQuestion(question.actionId, [
          { questionId: 'q1', value: '', optionIds: ['q1o1'] },
          { questionId: 'q2', value: '', optionIds: ['q2o2'] },
        ]);
        expect(retry.admission).toBe('accepted');
      });
      expect(requests('/actions/respond')).toBe(1);
      expect(requests('/operations/query')).toBe(reads + 1);
      expect(controller!.operations).toEqual([
        expect.objectContaining({ state: 'established' }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('useManagedChatControllerFromState', () => {
  it('shares caller-owned hooks without duplicate subscriptions, routes child-session actions through pending.respond, and honors canRespondAction/canCancel gates', async () => {
    const childQuestion: ManagedAgentPendingAction = {
      ...pendingQuestion(),
      sessionId: 'child-a',
      actionId: 'child-q-1',
    };
    const feed = stream();
    let blocked = false;
    let canCancel = true;
    const activeEventSignals = new Set<AbortSignal>();
    const activeActionSignals = new Set<AbortSignal>();
    const provider = {
      storageKey: 'fixture:shared',
      getSession: vi.fn(async (id: string) => summary(id)),
      getTranscript: vi.fn(async () => ({ events: [], lastEventId: 0 })),
      subscribeEvents: vi.fn(
        (_sessionId: string, options: { signal: AbortSignal }) => {
          activeEventSignals.add(options.signal);
          options.signal.addEventListener(
            'abort',
            () => activeEventSignals.delete(options.signal),
            { once: true },
          );
          return feed.subscribe(options.signal);
        },
      ),
      submitPrompt: vi.fn(async (sessionId: string) => ({
        sessionId,
        turnId: 'turn-1',
        operationId: 'prompt-1',
      })),
      cancel: vi.fn(async () => ({
        sessionId: 'session-1',
        turnId: 'turn-1',
        operationId: 'op-cancel-shared',
      })),
      queryCancelOperation: vi.fn(async () => ({
        sessionId: 'session-1',
        operationId: 'op-cancel-shared',
        type: 'cancel' as const,
        status: 'completed' as const,
        admissionStage: 'java_durable' as const,
        deliveryState: 'confirmed' as const,
        replayed: false,
      })),
      actions: {
        listPending: vi.fn(
          async (_sessionId: string, options?: { signal?: AbortSignal }) => {
            if (options?.signal) {
              activeActionSignals.add(options.signal);
              options.signal.addEventListener(
                'abort',
                () => activeActionSignals.delete(options.signal!),
                { once: true },
              );
            }
            return [childQuestion];
          },
        ),
        respond: vi.fn(async (action, _response, options) => {
          options?.onAccepted?.({
            sessionId: action.sessionId,
            operationId: 'op-child-q-1',
          });
          options?.onSettlement?.({
            sessionId: action.sessionId,
            operationId: 'op-child-q-1',
            status: 'completed',
          });
        }),
      },
    } as unknown as ManagedAgentProvider;

    let controller: SessionChatController | undefined;
    const pendingRespondCalls: Array<
      Parameters<ReturnType<typeof useManagedActions>['respond']>
    > = [];
    function Host() {
      const detail = useManagedSession(provider, 'client-1', 'session-1');
      const approvals = useManagedActions(
        provider,
        'session-1',
        'client-1',
        detail.summary?.capabilities.actions,
        detail.events,
        true,
      );
      const pending = useMemo(
        () => ({
          ...approvals,
          respond: (
            ...args: Parameters<ReturnType<typeof useManagedActions>['respond']>
          ) => {
            pendingRespondCalls.push(args);
            return approvals.respond(...args);
          },
        }),
        [approvals],
      );
      const cancelObserverRef = useRef<ManagedTurnCancelObserver | undefined>(
        undefined,
      );
      const observer = useMemo<ManagedTurnCancelObserver>(
        () => ({
          onAccepted: (a) => cancelObserverRef.current?.onAccepted?.(a),
          onSettlement: (s) => cancelObserverRef.current?.onSettlement?.(s),
          onError: (e) => cancelObserverRef.current?.onError?.(e),
        }),
        [],
      );
      const turnCancel = useManagedTurnCancel(
        provider,
        'client-1',
        'session-1',
        detail.summary,
        true,
        detail.refreshSummary,
        observer,
      );
      controller = useManagedChatControllerFromState({
        provider,
        clientId: 'client-1',
        sessionId: 'session-1',
        detail,
        pending,
        turnCancel,
        cancelObserverRef,
        messages: [],
        selectedAction: approvals.action,
        retainExpiredActions: true,
        canRespondAction: () => !blocked,
        canCancel,
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <Host />
            </I18nProvider>
          </StrictMode>,
        );
      });
      await flushReact();

      expect(controller).toBeDefined();
      // Shared hooks keep exactly 1 live event stream and 1 pending-action
      // polling scope active (no second hook stack).
      expect(activeEventSignals.size).toBe(1);
      expect(activeActionSignals.size).toBe(1);
      expect(controller!.pendingQuestions.map((q) => q.id)).toEqual([
        'child-q-1',
      ]);

      // canRespondAction=false blocks submission without dispatching.
      blocked = true;
      const refused = await controller!.respondQuestion('child-q-1', [
        { questionId: 'q1', value: '', optionIds: ['q1o1'] },
        { questionId: 'q2', value: '', optionIds: ['q2o1'] },
      ]);
      expect(refused.admission).toBe('rejected');
      expect(provider.actions!.respond).not.toHaveBeenCalled();

      // Unblocked child-session question dispatches through pending.respond and establishes.
      blocked = false;
      const accepted = await controller!.respondQuestion('child-q-1', [
        { questionId: 'q1', value: '', optionIds: ['q1o1'] },
        { questionId: 'q2', value: '', optionIds: ['q2o1'] },
      ]);
      await flushReact();
      expect(accepted.admission).toBe('accepted');
      expect(pendingRespondCalls).toHaveLength(1);
      expect(provider.actions!.respond).toHaveBeenCalledTimes(1);
      expect(controller!.pendingQuestions).toEqual([]);
      expect(
        controller!.operations.find((op) => op.kind === 'question')?.state,
      ).toBe('established');

      // canCancel=false refuses cancel without calling provider.cancel.
      canCancel = false;
      await act(async () => {
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <Host />
            </I18nProvider>
          </StrictMode>,
        );
      });
      const refusedCancel = await controller!.cancel();
      expect(refusedCancel.admission).toBe('rejected');
      expect(provider.cancel).not.toHaveBeenCalled();

      // Re-enabling canCancel dispatches through shared turnCancel and establishes.
      canCancel = true;
      await act(async () => {
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <Host />
            </I18nProvider>
          </StrictMode>,
        );
      });
      const acceptedCancel = await controller!.cancel();
      await flushReact();
      expect(acceptedCancel.admission).toBe('accepted');
      expect(provider.cancel).toHaveBeenCalledTimes(1);
      expect(
        controller!.operations.find((op) => op.kind === 'cancel')?.state,
      ).toBe('established');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('rejects ended actions without stranding a pending op, coalesces concurrent cancels while turnCancel.busy is true, and forwards abort signals to actions.respond', async () => {
    const approvalAction: ManagedAgentPendingAction = {
      actionId: 'a-ended',
      sessionId: 'session-1',
      turnId: 'turn-1',
      functionCallId: 'call-ended',
      toolName: 'write_file',
      inputRevision: 1,
      policyRevision: 'hosted-tool-approval/1',
      expiresAt: Date.now() + 600_000,
      options: [
        { id: 'allow', label: 'Allow' },
        { id: 'deny', label: 'Deny' },
      ],
    };
    const feed = stream();
    let respondAttempt = 0;
    let capturedAbortSignal: AbortSignal | undefined;
    let resolveCancel!: (value: {
      sessionId: string;
      turnId: string;
      operationId: string;
    }) => void;
    const provider = {
      storageKey: 'fixture:shared-edge',
      getSession: vi.fn(async (id: string) => summary(id)),
      getTranscript: vi.fn(async () => ({ events: [], lastEventId: 0 })),
      subscribeEvents: vi.fn(
        (_sessionId: string, options: { signal: AbortSignal }) =>
          feed.subscribe(options.signal),
      ),
      submitPrompt: vi.fn(async (sessionId: string) => ({
        sessionId,
        turnId: 'turn-1',
        operationId: 'prompt-1',
      })),
      cancel: vi.fn(
        () =>
          new Promise<{
            sessionId: string;
            turnId: string;
            operationId: string;
          }>((resolve) => {
            resolveCancel = resolve;
          }),
      ),
      queryCancelOperation: vi.fn(async () => ({
        sessionId: 'session-1',
        operationId: 'op-cancel-coalesce',
        type: 'cancel' as const,
        status: 'completed' as const,
        admissionStage: 'java_durable' as const,
        deliveryState: 'confirmed' as const,
        replayed: false,
      })),
      actions: {
        listPending: vi.fn(async () => [
          respondAttempt > 0
            ? { ...approvalAction, actionId: 'a-next' }
            : approvalAction,
        ]),
        respond: vi.fn(async (_action, _response, options) => {
          respondAttempt += 1;
          if (respondAttempt === 1) {
            throw Object.assign(new Error('Already expired'), {
              code: 'action_expired',
            });
          }
          capturedAbortSignal = options?.signal;
          return new Promise<void>(() => {});
        }),
      },
    } as unknown as ManagedAgentProvider;

    let controller: SessionChatController | undefined;
    function Host({ sessionId }: { sessionId: string }) {
      const detail = useManagedSession(provider, 'client-1', sessionId);
      const approvals = useManagedActions(
        provider,
        sessionId,
        'client-1',
        detail.summary?.capabilities.actions,
        detail.events,
        true,
      );
      const cancelObserverRef = useRef<ManagedTurnCancelObserver | undefined>(
        undefined,
      );
      const observer = useMemo<ManagedTurnCancelObserver>(
        () => ({
          onAccepted: (a) => cancelObserverRef.current?.onAccepted?.(a),
          onSettlement: (s) => cancelObserverRef.current?.onSettlement?.(s),
          onError: (e) => cancelObserverRef.current?.onError?.(e),
        }),
        [],
      );
      const turnCancel = useManagedTurnCancel(
        provider,
        'client-1',
        sessionId,
        detail.summary,
        true,
        detail.refreshSummary,
        observer,
      );
      controller = useManagedChatControllerFromState({
        provider,
        clientId: 'client-1',
        sessionId,
        detail,
        pending: approvals,
        turnCancel,
        cancelObserverRef,
        messages: [],
        selectedAction: approvals.action,
        retainExpiredActions: true,
        canCancel: true,
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <Host sessionId="session-1" />
            </I18nProvider>
          </StrictMode>,
        );
      });
      await flushReact();

      // 1) Ended action (action_expired) settles as rejected with zero stuck
      // pending op, so the next Action remains answerable.
      const endedResult = await controller!.respondApproval('a-ended', 'allow');
      await flushReact();
      expect(endedResult.admission).toBe('rejected');
      expect(controller!.operations.some((op) => op.state === 'pending')).toBe(
        false,
      );
      expect(controller!.pendingApprovals.map((a) => a.id)).toEqual(['a-next']);

      // 2) Concurrent cancel calls coalesce onto live.waiters even after
      // turnCancel.busy flips true during the in-flight request.
      const firstCancel = controller!.cancel();
      await flushReact();
      const secondCancel = controller!.cancel();
      expect(provider.cancel).toHaveBeenCalledTimes(1);
      resolveCancel({
        sessionId: 'session-1',
        turnId: 'turn-1',
        operationId: 'op-cancel-coalesce',
      });
      const [firstOutcome, secondOutcome] = await Promise.all([
        firstCancel,
        secondCancel,
      ]);
      await flushReact();
      expect(firstOutcome.admission).toBe('accepted');
      expect(secondOutcome.admission).toBe('accepted');

      // 3) The next request aborts when switching sessions.
      const inFlightApproval = controller!.respondApproval('a-next', 'allow');
      await flushReact();
      expect(provider.actions!.respond).toHaveBeenCalledTimes(2);
      expect(capturedAbortSignal).toBeDefined();
      expect(capturedAbortSignal!.aborted).toBe(false);

      await act(async () => {
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <Host sessionId="session-2" />
            </I18nProvider>
          </StrictMode>,
        );
      });
      await flushReact();
      expect(capturedAbortSignal!.aborted).toBe(true);
      expect((await inFlightApproval).admission).toBe('unknown');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('settles respond without onAccepted as unknown with no stuck pending op, and reports responded when a mid-send re-list drops the action', async () => {
    const actionV1: ManagedAgentPendingAction = {
      actionId: 'a-no-ack',
      sessionId: 'session-1',
      turnId: 'turn-1',
      functionCallId: 'call-no-ack',
      toolName: 'write_file',
      inputRevision: 1,
      policyRevision: 'hosted-tool-approval/1',
      expiresAt: Date.now() + 600_000,
      options: [
        { id: 'allow', label: 'Allow' },
        { id: 'deny', label: 'Deny' },
      ],
    };
    const actionV2: ManagedAgentPendingAction = {
      ...actionV1,
      actionId: 'a-mid-send',
      inputRevision: 2,
    };
    const feed = stream();
    let listStage = 0;
    const midSendDeferred = deferred<void>();
    let respondCalls = 0;
    const provider = {
      storageKey: 'fixture:shared-no-ack',
      getSession: vi.fn(async (id: string) => summary(id)),
      getTranscript: vi.fn(async () => ({ events: [], lastEventId: 0 })),
      subscribeEvents: vi.fn(
        (_sessionId: string, options: { signal: AbortSignal }) =>
          feed.subscribe(options.signal),
      ),
      submitPrompt: vi.fn(async (sessionId: string) => ({
        sessionId,
        turnId: 'turn-1',
        operationId: 'prompt-1',
      })),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      actions: {
        listPending: vi.fn(async () => {
          if (listStage === 0) return [actionV1];
          if (listStage === 1) return [actionV2];
          return [];
        }),
        respond: vi.fn(async () => {
          respondCalls += 1;
          if (respondCalls === 1) {
            // Resolves without invoking onAccepted; next re-list returns v2.
            listStage = 1;
            return;
          }
          // Second call stays in flight while a mid-send re-list drops it.
          await midSendDeferred.promise;
        }),
      },
    } as unknown as ManagedAgentProvider;

    let controller: SessionChatController | undefined;
    function Host() {
      const detail = useManagedSession(provider, 'client-1', 'session-1');
      const approvals = useManagedActions(
        provider,
        'session-1',
        'client-1',
        detail.summary?.capabilities.actions,
        detail.events,
        true,
      );
      const cancelObserverRef = useRef<ManagedTurnCancelObserver | undefined>(
        undefined,
      );
      const observer = useMemo<ManagedTurnCancelObserver>(
        () => ({
          onAccepted: (a) => cancelObserverRef.current?.onAccepted?.(a),
          onSettlement: (s) => cancelObserverRef.current?.onSettlement?.(s),
          onError: (e) => cancelObserverRef.current?.onError?.(e),
        }),
        [],
      );
      const turnCancel = useManagedTurnCancel(
        provider,
        'client-1',
        'session-1',
        detail.summary,
        true,
        detail.refreshSummary,
        observer,
      );
      controller = useManagedChatControllerFromState({
        provider,
        clientId: 'client-1',
        sessionId: 'session-1',
        detail,
        pending: approvals,
        turnCancel,
        cancelObserverRef,
        messages: [],
        selectedAction: approvals.action,
        retainExpiredActions: true,
        canCancel: true,
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <I18nProvider language="en">
              <Host />
            </I18nProvider>
          </StrictMode>,
        );
      });
      await flushReact();

      // 1) Provider resolves without calling onAccepted -> settles 'unknown',
      // leaves zero 'pending' operations, and does NOT block a second attempt.
      const first = await controller!.respondApproval('a-no-ack', 'allow');
      await flushReact();
      expect(first.admission).toBe('unknown');
      expect(controller!.operations.some((op) => op.state === 'pending')).toBe(
        false,
      );
      expect(controller!.pendingApprovals.map((a) => a.id)).toEqual([
        'a-mid-send',
      ]);

      // 2) A distinct Action reaches the provider; while it is in flight, an
      // action_updated event triggers a re-list that drops the action. Once
      // the send resolves, outcome is 'responded' -> 'unknown', NOT 'rejected'.
      const secondPromise = controller!.respondApproval('a-mid-send', 'allow');
      await flushReact();
      expect(provider.actions!.respond).toHaveBeenCalledTimes(2);
      listStage = 2;
      await act(async () => {
        feed.push(event(1, 'session-1', 'action_updated'));
      });
      await flushReact();
      midSendDeferred.resolve(undefined);
      const second = await secondPromise;
      await flushReact();
      expect(second.admission).toBe('unknown');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
