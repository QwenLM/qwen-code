// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedPendingInbox } from './ManagedPendingInbox';
import type {
  ManagedAgentPendingAction,
  ManagedAgentPendingPermissionAction,
  ManagedAgentProvider,
} from './managed-agent-provider';
import { sendManagedResponse } from './managed-response-guard';
import { inboxTarget } from './managed-inbox-target';

const text = JSON.stringify({
  toolName: 'write_file',
  input: { file_path: 'example', content: 'synthetic' },
});
const action: ManagedAgentPendingPermissionAction = {
  sessionId: 'owner',
  actionId: 'a',
  functionCallId: 'call',
  toolName: 'write_file',
  inputRevision: 1,
  policyRevision: 'hosted-tool-approval/1',
  expiresAt: Date.now() + 600000,
  options: [
    { id: 'allow', label: 'Allow' },
    { id: 'deny', label: 'Deny' },
  ],
  inboxResponseEligible: true,
  inputPreview: { text, truncated: false, byteLength: text.length },
};
type Actions = NonNullable<ManagedAgentProvider['actions']>;
const op = { sessionId: 'owner', operationId: 'op' };
const decided = {
  ...op,
  status: 'completed' as const,
  actionResolution: {
    actionId: 'a',
    outcome: 'decided' as const,
    receiptId: 'r',
    decisionReceiptId: 'd',
  },
};
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
function setup() {
  document.body.append(host);
  root = createRoot(host);
  const respond = vi.fn<Actions['respond']>();
  const confirmResponse = vi.fn<NonNullable<Actions['confirmResponse']>>();
  const listPending = vi
    .fn<Actions['listPending']>()
    .mockImplementation(async () => [structuredClone(action)]);
  const listSessions = vi.fn(async () => ({
    sessions: [
      {
        sessionId: 'owner',
        workspace: { workspaceId: 'A' },
        capabilities: { actions: true },
      },
    ],
  }));
  const provider = {
    storageKey: 'test',
    listSessions,
    actions: { listPending, respond, confirmResponse },
  } as unknown as ManagedAgentProvider;
  const jump = vi.fn();
  async function render(clientId = 'client') {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ManagedPendingInbox
            provider={provider}
            clientId={clientId}
            onOpenSession={jump}
          />
        </I18nProvider>,
      ),
    );
  }
  async function open() {
    await render();
    await click('[data-web-shell-pending-inbox]');
    await click('[data-web-shell-managed-pending-open]');
  }
  return {
    open,
    render,
    provider,
    listSessions,
    listPending,
    respond,
    confirmResponse,
    jump,
  };
}
function button(label: string) {
  return [...document.querySelectorAll('button')].find((el) =>
    el.textContent?.includes(label),
  )!;
}
async function click(selector: string) {
  await act(async () =>
    document.querySelector<HTMLButtonElement>(selector)!.click(),
  );
}
async function press(label = 'Yes, allow once') {
  await act(async () => button(label).click());
}
afterEach(() => {
  if (root) act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

it('leaves unsupported and incomplete input on the jump path', () => {
  for (const patch of [
    { inboxResponseEligible: undefined },
    { inboxResponseEligible: false },
    { toolName: 'run_shell_command' },
    { toolName: 'exit_plan_mode' },
    { sessionId: 'child' },
    { inputPreview: undefined },
    { inputPreview: { ...action.inputPreview!, truncated: true } },
    { inputPreview: { text: '{}', truncated: false, byteLength: 2 } },
    { inputPreview: { ...action.inputPreview!, byteLength: text.length + 1 } },
    { responseFailureCode: 'action_response_delivery_failed' },
    { options: [{ id: 'allow', label: 'Allow' }] },
  ])
    expect(inboxTarget({ ...action, ...patch }, 'owner')).toBeUndefined();
});

it.each([
  { sessionId: 'other' },
  { actionId: 'other' },
  { functionCallId: 'other' },
  { inputRevision: 2 },
  { policyRevision: 'new' },
  { inboxResponseEligible: false },
  { expiresAt: Date.now() - 1 },
  {
    inputPreview: {
      ...action.inputPreview!,
      text: text.replace('example', 'changed'),
    },
  },
])('does not substitute changed targets %j', async (patch) => {
  const { open, listPending, respond, jump } = setup();
  await open();
  listPending.mockResolvedValueOnce([{ ...action, ...patch }]);
  await press();
  expect(respond).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('unavailable');
  await press('Open session');
  expect(jump).toHaveBeenCalledWith(
    expect.objectContaining({ actionSessionId: 'owner', actionId: 'a' }),
  );
});

it('rejects an ambiguous detail and does not select the next row', async () => {
  const { open, listPending, respond } = setup();
  listPending
    .mockResolvedValueOnce([action])
    .mockResolvedValueOnce([action, action]);
  await open();
  expect(button('Yes, allow once')).toBeUndefined();
  expect(respond).not.toHaveBeenCalled();
});

it('drops a submission recheck after switching clients', async () => {
  const { open, render, listPending, respond } = setup();
  await open();
  const late = Promise.withResolvers<(typeof action)[]>();
  listPending.mockReturnValueOnce(late.promise);
  await press();
  await render('next');
  await act(async () => late.resolve([action]));
  expect(respond).not.toHaveBeenCalled();
});

it('settles the original chat observer once when Inbox checks an admitted response', async () => {
  const { open, respond, confirmResponse, provider, listSessions } = setup();
  const onSettlement = vi.fn();
  respond.mockImplementationOnce(async (_, __, options) => {
    options.onAccepted?.(op);
    throw Error('offline');
  });
  await expect(
    sendManagedResponse(provider, action, 'allow', {
      clientId: 'client',
      idempotencyKey: 'a:allow',
      signal: new AbortController().signal,
      onSettlement,
    }),
  ).rejects.toThrow('offline');
  await open();
  confirmResponse.mockImplementationOnce(async (_, __, options) => {
    options.onSettlement?.(decided);
    options.onSettlement?.(decided);
  });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(action.expiresAt + 1);
  try {
    await press('Check status');
  } finally {
    clock.mockRestore();
  }
  expect(onSettlement).toHaveBeenCalledExactlyOnceWith(decided);
  expect(listSessions).toHaveBeenCalledTimes(2);
  expect(respond).toHaveBeenCalledTimes(1);
  expect(confirmResponse).toHaveBeenCalledTimes(1);
});

it('locks chat while sending, then confirms only the original operation across remounts', async () => {
  const { open, respond, confirmResponse, listSessions, provider } = setup();
  const late = Promise.withResolvers<void>();
  respond.mockImplementation(async (_, __, options) => {
    options.onAccepted?.(op);
    await late.promise;
  });
  await open();
  await press();
  expect(listSessions).toHaveBeenCalledTimes(1);
  expect(
    await sendManagedResponse(provider, action, 'deny', {
      clientId: 'client',
      idempotencyKey: 'a:deny',
    }),
  ).toBe(false);
  await act(async () => root.render(null));
  await open();
  expect(button('Reject').disabled).toBe(true);
  await act(async () => late.reject(Error('offline')));
  confirmResponse
    .mockImplementationOnce(async (_, __, options) =>
      options.onSettlement?.({
        ...decided,
        actionResolution: { ...decided.actionResolution, actionId: 'wrong' },
      }),
    )
    .mockImplementationOnce(async (_, __, options) =>
      options.onSettlement?.(decided),
    );
  await act(async () => {
    await expect(
      sendManagedResponse(provider, action, 'allow', {
        clientId: 'client',
        idempotencyKey: 'a:allow',
      }),
    ).rejects.toThrow('target mismatch');
  });
  expect(listSessions).toHaveBeenCalledTimes(2);
  await press('Check status');
  expect(listSessions).toHaveBeenCalledTimes(3);
  expect(respond).toHaveBeenCalledTimes(1);
  expect(confirmResponse.mock.calls.map(([s, id]) => [s, id])).toEqual([
    ['owner', 'op'],
    ['owner', 'op'],
  ]);
});

it.each(['action_response_delivery_failed', 'workspace_unavailable'])(
  'routes terminal failure %s back to the session',
  async (code) => {
    const { open, respond, jump } = setup();
    respond.mockImplementationOnce(async (_, __, options) => {
      options.onAccepted?.(op);
      options.onSettlement?.({ ...op, status: 'failed' });
      throw { code };
    });
    await open();
    await press();
    expect(button('Try again')).toBeUndefined();
    expect(button('Yes, allow once')).toBeUndefined();
    await press('Open session');
    expect(jump).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledTimes(1);
  },
);

it('keeps the shared keyboard-aware height cap on the rendered Inbox detail', async () => {
  const { open } = setup();
  await open();
  expect(document.querySelector('[role="dialog"]')?.className).toMatch(
    /max-h-\[calc\(100dvh_-_var\(--web-shell-visual-viewport-inset-bottom,/,
  );
});

it('keeps an admitted response queryable from Inbox and chat after a lookup 403', async () => {
  const { open, respond, confirmResponse, provider } = setup();
  respond.mockImplementationOnce(async (_, __, options) => {
    options.onAccepted?.(op);
    throw { status: 403 };
  });
  confirmResponse
    .mockRejectedValueOnce({ status: 403, code: 'action_forbidden' })
    .mockImplementationOnce(async (_, __, options) =>
      options.onSettlement?.(decided),
    );
  await open();
  await press();
  expect(button('Reject').disabled).toBe(true);
  expect(button('Check status').disabled).toBe(false);
  await press('Check status');
  expect(button('Check status').disabled).toBe(false);
  const onSettlement = vi.fn();
  await act(async () => {
    expect(
      await sendManagedResponse(provider, action, 'allow', {
        clientId: 'client',
        idempotencyKey: 'a:allow',
        onSettlement,
      }),
    ).toBe(true);
  });
  expect(respond).toHaveBeenCalledTimes(1);
  expect(
    confirmResponse.mock.calls.map(([session, id]) => [session, id]),
  ).toEqual([
    ['owner', 'op'],
    ['owner', 'op'],
  ]);
  expect(onSettlement).toHaveBeenCalledExactlyOnceWith(decided);
});

it('keeps 403 disabled after closing and reopening', async () => {
  const { open, respond, provider } = setup();
  respond.mockRejectedValue({ status: 403 });
  await open();
  await press();
  await press('back');
  await click('[data-web-shell-managed-pending-open]');
  expect(button('Reject').disabled).toBe(true);
  expect(document.body.textContent).toContain('Workspace operator');
  expect(
    await sendManagedResponse(provider, action, 'allow', {
      clientId: 'client',
      idempotencyKey: 'a:allow',
    }),
  ).toBe(false);
  expect(respond).toHaveBeenCalledTimes(1);
});

it.each(['forbidden', 'unknown', 'accepted', 'remount'])(
  'keeps structured answers visible after %s',
  async (failure) => {
    const { open, listPending, respond, confirmResponse, listSessions } =
      setup();
    const question = {
      kind: 'question' as const,
      sessionId: 'owner',
      actionId: 'a',
      functionCallId: 'ask',
      inputRevision: 1,
      policyRevision: 'hosted-user-question/1',
      toolName: 'ask_user_question',
      inboxResponseEligible: true,
      expiresAt: action.expiresAt,
      questions: [
        {
          id: 'q1',
          prompt: 'Which color?',
          multiple: false,
          required: true,
          allowText: true,
          options: [
            { id: 'q1o1', label: 'Red', description: 'Warm' },
            { id: 'q1o2', label: 'Blue', description: 'Cool' },
          ],
        },
      ],
    };
    listPending.mockResolvedValue([question]);
    respond
      .mockImplementationOnce(async (_, __, options) => {
        if (failure === 'forbidden') throw { status: 403 };
        if (failure === 'accepted') options.onAccepted?.(op);
        throw Error('offline');
      })
      .mockImplementationOnce(async (_, __, options) => {
        options.onAccepted?.(op);
        options.onSettlement?.(decided);
      });
    confirmResponse.mockImplementation(async (_, __, options) =>
      options.onSettlement?.(decided),
    );
    await open();
    await press('Red');
    expect(respond).not.toHaveBeenCalled();
    await press('Submit');
    expect(document.body.textContent).toContain('Which color?');
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(respond.mock.calls[0]?.[1]).toEqual({
      kind: 'question',
      answers: [{ questionId: 'q1', optionIds: ['q1o1'] }],
    });
    if (failure === 'forbidden') {
      expect(document.body.textContent).toContain('Workspace operator');
      expect(button('Submit').disabled).toBe(true);
      return;
    }
    if (failure === 'remount') {
      await act(async () => root.render(null));
      await open();
      expect(button('Try again')).toBeUndefined();
      expect(button('Submit').disabled).toBe(true);
      expect(document.body.textContent).toContain(
        'Open the session to retry or check its status.',
      );
      expect(document.body.textContent).not.toContain('Retry the same answers');
      await press('Submit');
      expect(respond).toHaveBeenCalledTimes(1);
      return;
    }
    if (failure === 'unknown') {
      await press('Try again');
      expect(respond).toHaveBeenCalledTimes(2);
      expect(respond.mock.calls[1]?.[2].idempotencyKey).toBe(
        respond.mock.calls[0]?.[2].idempotencyKey,
      );
    } else {
      await press('Check status');
      expect(respond).toHaveBeenCalledTimes(1);
      expect(confirmResponse).toHaveBeenCalledTimes(1);
    }
    expect(listSessions).toHaveBeenCalledTimes(2);
  },
);

it('only retries an identical unknown decision explicitly', async () => {
  const { open, respond, listSessions } = setup();
  respond
    .mockRejectedValueOnce(Error('offline'))
    .mockImplementationOnce(async (_, __, options) => {
      options.onAccepted?.(op);
      options.onSettlement?.(decided);
    });
  await open();
  await press();
  expect(listSessions).toHaveBeenCalledTimes(1);
  expect(button('Reject').disabled).toBe(true);
  await act(async () => root.render(null));
  await open();
  expect(button('Reject').disabled).toBe(true);
  await press('Try again');
  expect(
    respond.mock.calls.map(([a, r, o]) => [a.actionId, r, o.idempotencyKey]),
  ).toEqual([
    ['a', 'allow', 'a:allow'],
    ['a', 'allow', 'a:allow'],
  ]);
  expect(listSessions).toHaveBeenCalledTimes(3);
});

it('rejects a different locator and a receiptless completion for an admitted attempt', async () => {
  const { provider, respond, confirmResponse } = setup();
  respond.mockImplementationOnce(async (_, __, options) => {
    options.onAccepted?.(op);
    throw Error('offline');
  });
  await expect(
    sendManagedResponse(provider, action, 'allow', {
      clientId: 'client',
      idempotencyKey: 'a:allow',
      inboxTarget: 'locator-a',
    }),
  ).rejects.toThrow('offline');
  expect(
    await sendManagedResponse(provider, action, 'allow', {
      clientId: 'client',
      idempotencyKey: 'a:allow',
      inboxTarget: 'locator-b',
    }),
  ).toBe(false);
  expect(respond).toHaveBeenCalledTimes(1);
  expect(confirmResponse).not.toHaveBeenCalled();
  confirmResponse
    .mockImplementationOnce(async (_, __, options) =>
      options.onSettlement?.({
        ...decided,
        actionResolution: {
          ...decided.actionResolution,
          decisionReceiptId: ' ',
        },
      }),
    )
    .mockImplementationOnce(async (_, __, options) =>
      options.onSettlement?.(decided),
    );
  const onSettlement = vi.fn();
  await expect(
    sendManagedResponse(provider, action, undefined, {
      clientId: 'client',
      idempotencyKey: '',
      inboxTarget: 'locator-a',
      onSettlement,
    }),
  ).rejects.toThrow('target mismatch');
  expect(onSettlement).not.toHaveBeenCalled();
  expect(
    await sendManagedResponse(provider, action, undefined, {
      clientId: 'client',
      idempotencyKey: '',
      inboxTarget: 'locator-a',
      onSettlement,
    }),
  ).toBe(true);
  expect(onSettlement).toHaveBeenCalledExactlyOnceWith(decided);
  expect(confirmResponse).toHaveBeenCalledTimes(2);
});

it('restores the explicit question retry after reopening the detail within the same page', async () => {
  const { open, listPending, respond } = setup();
  const question = {
    kind: 'question' as const,
    sessionId: 'owner',
    actionId: 'a',
    functionCallId: 'ask',
    inputRevision: 1,
    policyRevision: 'hosted-user-question/1',
    toolName: 'ask_user_question',
    inboxResponseEligible: true,
    expiresAt: action.expiresAt,
    questions: [
      {
        id: 'q1',
        prompt: 'Which color?',
        multiple: false,
        required: true,
        allowText: true,
        options: [
          { id: 'q1o1', label: 'Red', description: 'Warm' },
          { id: 'q1o2', label: 'Blue', description: 'Cool' },
        ],
      },
    ],
  };
  listPending.mockResolvedValue([question]);
  respond
    .mockRejectedValueOnce(Error('offline'))
    .mockImplementationOnce(async (_, __, options) => {
      options.onAccepted?.(op);
      options.onSettlement?.(decided);
    });
  await open();
  await press('Red');
  await press('Submit');
  expect(respond).toHaveBeenCalledTimes(1);
  expect(button('Try again')).toBeTruthy();
  expect(button('Submit').disabled).toBe(true);
  await press('back');
  await click('[data-web-shell-managed-pending-open]');
  expect(document.body.textContent).toContain('could not be confirmed');
  expect(button('Submit').disabled).toBe(true);
  await press('Try again');
  expect(respond).toHaveBeenCalledTimes(2);
  expect(respond.mock.calls[1]?.[2].idempotencyKey).toBe(
    respond.mock.calls[0]?.[2].idempotencyKey,
  );
});

it('keeps the original question answer when leaving while its submission is in flight', async () => {
  const { open, listPending, respond } = setup();
  const question = {
    kind: 'question' as const,
    sessionId: 'owner',
    actionId: 'a',
    functionCallId: 'ask',
    inputRevision: 1,
    policyRevision: 'hosted-user-question/1',
    toolName: 'ask_user_question',
    inboxResponseEligible: true,
    expiresAt: action.expiresAt,
    questions: [
      {
        id: 'q1',
        prompt: 'Which color?',
        multiple: false,
        required: true,
        allowText: true,
        options: [
          { id: 'q1o1', label: 'Red', description: 'Warm' },
          { id: 'q1o2', label: 'Blue', description: 'Cool' },
        ],
      },
    ],
  };
  listPending.mockResolvedValue([question]);
  const first = Promise.withResolvers<void>();
  respond
    .mockImplementationOnce(async () => {
      await first.promise;
    })
    .mockImplementationOnce(async (_, __, options) => {
      options.onAccepted?.(op);
      options.onSettlement?.(decided);
    });
  await open();
  await press('Red');
  await act(async () => button('Submit').click());
  await press('back');
  await act(async () => first.reject(Error('offline')));
  await click('[data-web-shell-managed-pending-open]');
  expect(button('Try again')).toBeTruthy();
  await press('Try again');
  expect(respond).toHaveBeenCalledTimes(2);
  expect(respond.mock.calls[0]?.[2].idempotencyKey).toBe(
    respond.mock.calls[1]?.[2].idempotencyKey,
  );
});

it('returns focus to the row that opened the detail and falls back to search after completion', async () => {
  const { open, respond } = setup();
  await open();
  expect(document.activeElement?.textContent?.toLowerCase()).toContain('back');
  await press('back');
  expect(document.activeElement).toBe(
    document.querySelector('[data-web-shell-managed-pending-open]'),
  );
  await click('[data-web-shell-managed-pending-open]');
  respond.mockImplementationOnce(async (_, __, options) => {
    options.onAccepted?.(op);
    options.onSettlement?.(decided);
  });
  await press();
  expect(document.activeElement).toBe(
    document.querySelector('input[type="search"]'),
  );
});

it('steps back on Escape in the detail and closes the Inbox from the list', async () => {
  const { open } = setup();
  await open();
  expect(document.querySelector('[role="dialog"]')).toBeTruthy();
  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(document.querySelector('[role="dialog"]')).toBeTruthy();
  const search = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  );
  expect(search).toBeTruthy();
  expect(document.activeElement).toBe(
    document.querySelector('[data-web-shell-managed-pending-open]'),
  );
  await act(async () => {
    search!.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('navigates instead of opening an eligible row whose expiry has passed', async () => {
  const { render, jump, respond } = setup();
  await render();
  await click('[data-web-shell-pending-inbox]');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(action.expiresAt + 1);
  try {
    await click('[data-web-shell-managed-pending-open]');
  } finally {
    clock.mockRestore();
  }
  expect(jump).toHaveBeenCalledWith(expect.objectContaining({ actionId: 'a' }));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(button('Yes, allow once')).toBeUndefined();
  expect(respond).not.toHaveBeenCalled();
});

it('distinguishes a failed target read from a vanished target and retries it', async () => {
  const { render, listPending, respond } = setup();
  await render();
  await click('[data-web-shell-pending-inbox]');
  listPending.mockRejectedValueOnce(Error('502'));
  await click('[data-web-shell-managed-pending-open]');
  expect(document.body.textContent).not.toContain(
    'The request you opened is unavailable.',
  );
  expect(document.body.textContent).toContain(
    'Pending requests could not be loaded.',
  );
  await press('Try again');
  expect(button('Yes, allow once')).toBeTruthy();
  expect(respond).not.toHaveBeenCalled();
});

it('keeps the detail retryable when the pre-send target read fails', async () => {
  const { open, listPending, respond } = setup();
  await open();
  listPending.mockRejectedValueOnce(Error('502'));
  await press('Yes, allow once');
  expect(respond).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain(
    'The request you opened is unavailable.',
  );
  expect(document.body.textContent).toContain(
    'Pending requests could not be loaded.',
  );
  await press('Try again');
  expect(button('Yes, allow once')).toBeTruthy();
  expect(respond).not.toHaveBeenCalled();
});

it('keeps a question retry across list refresh and another completed decision', async () => {
  const { render, listPending, respond } = setup();
  const question = {
    kind: 'question' as const,
    sessionId: 'owner',
    actionId: 'ask',
    functionCallId: 'ask',
    inputRevision: 1,
    policyRevision: 'hosted-user-question/1',
    toolName: 'ask_user_question',
    inboxResponseEligible: true,
    expiresAt: action.expiresAt,
    questions: [
      {
        id: 'q1',
        prompt: 'Which color?',
        multiple: false,
        required: true,
        allowText: true,
        options: [
          { id: 'q1o1', label: 'Red', description: 'Warm' },
          { id: 'q1o2', label: 'Blue', description: 'Cool' },
        ],
      },
    ],
  };
  const other = { ...action, actionId: 'other', functionCallId: 'call-2' };
  listPending.mockImplementation(async () => [
    structuredClone(question),
    structuredClone(other),
  ]);
  let askCalls = 0;
  respond.mockImplementation(async (a, _, options) => {
    if (a.actionId === 'ask' && askCalls++ === 0) throw Error('offline');
    const operationId = `op-${a.actionId}`;
    options.onAccepted?.({ sessionId: 'owner', operationId });
    options.onSettlement?.({
      sessionId: 'owner',
      operationId,
      status: 'completed',
      actionResolution: {
        actionId: a.actionId,
        outcome: 'decided',
        receiptId: 'r',
        decisionReceiptId: 'd',
      },
    });
  });
  await render();
  await click('[data-web-shell-pending-inbox]');
  await click(
    '[data-web-shell-managed-pending-item="ask"] [data-web-shell-managed-pending-open]',
  );
  await press('Red');
  await press('Submit');
  expect(respond).toHaveBeenCalledTimes(1);
  expect(button('Try again')).toBeTruthy();
  await press('back');
  const refresh = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Refresh"]',
  );
  expect(refresh).toBeTruthy();
  await act(async () => refresh!.click());
  await click(
    '[data-web-shell-managed-pending-item="other"] [data-web-shell-managed-pending-open]',
  );
  await press();
  await act(async () => {});
  expect(respond).toHaveBeenCalledTimes(2);
  await click(
    '[data-web-shell-managed-pending-item="ask"] [data-web-shell-managed-pending-open]',
  );
  expect(button('Try again')).toBeTruthy();
  expect(button('Submit').disabled).toBe(true);
  await press('Try again');
  expect(respond).toHaveBeenCalledTimes(3);
  const askKeys = respond.mock.calls
    .filter(([a]) => a.actionId === 'ask')
    .map(([, , o]) => o.idempotencyKey);
  expect(askKeys).toHaveLength(2);
  expect(askKeys[0]).toBe(askKeys[1]);
});

it('keeps retries scoped to each failed question target', async () => {
  const { render, listPending, respond } = setup();
  const makeQuestion = (actionId: string, prompt: string) => ({
    kind: 'question' as const,
    sessionId: 'owner',
    actionId,
    functionCallId: `call-${actionId}`,
    inputRevision: 1,
    policyRevision: 'hosted-user-question/1',
    toolName: 'ask_user_question',
    inboxResponseEligible: true,
    expiresAt: action.expiresAt,
    questions: [
      {
        id: 'q1',
        prompt,
        multiple: false,
        required: true,
        allowText: true,
        options: [
          { id: 'q1o1', label: 'Red', description: 'Warm' },
          { id: 'q1o2', label: 'Blue', description: 'Cool' },
        ],
      },
    ],
  });
  listPending.mockImplementation(async () => [
    structuredClone(makeQuestion('askA', 'First?')),
    structuredClone(makeQuestion('askB', 'Second?')),
  ]);
  let attempts = 0;
  respond.mockImplementation(async (a, _, options) => {
    attempts++;
    if (attempts <= 2) throw Error('offline');
    const operationId = `op-${a.actionId}-${attempts}`;
    options.onAccepted?.({ sessionId: 'owner', operationId });
    options.onSettlement?.({
      sessionId: 'owner',
      operationId,
      status: 'completed',
      actionResolution: {
        actionId: a.actionId,
        outcome: 'decided',
        receiptId: 'r',
        decisionReceiptId: 'd',
      },
    });
  });
  await render();
  await click('[data-web-shell-pending-inbox]');
  await click(
    '[data-web-shell-managed-pending-item="askA"] [data-web-shell-managed-pending-open]',
  );
  await press('Red');
  await press('Submit');
  await press('back');
  await click(
    '[data-web-shell-managed-pending-item="askB"] [data-web-shell-managed-pending-open]',
  );
  await press('Blue');
  await press('Submit');
  await press('back');
  await click(
    '[data-web-shell-managed-pending-item="askA"] [data-web-shell-managed-pending-open]',
  );
  await press('Try again');
  await act(async () => {});
  await click(
    '[data-web-shell-managed-pending-item="askB"] [data-web-shell-managed-pending-open]',
  );
  await press('Try again');
  await act(async () => {});
  expect(respond).toHaveBeenCalledTimes(4);
  const askA = respond.mock.calls.filter(([a]) => a.actionId === 'askA');
  const askB = respond.mock.calls.filter(([a]) => a.actionId === 'askB');
  expect(askA).toHaveLength(2);
  expect(askB).toHaveLength(2);
  expect(askA[0]?.[1]).toEqual({
    kind: 'question',
    answers: [{ questionId: 'q1', optionIds: ['q1o1'] }],
  });
  expect(askA[1]?.[1]).toEqual({
    kind: 'question',
    answers: [{ questionId: 'q1', optionIds: ['q1o1'] }],
  });
  expect(askB[0]?.[1]).toEqual({
    kind: 'question',
    answers: [{ questionId: 'q1', optionIds: ['q1o2'] }],
  });
  expect(askB[1]?.[1]).toEqual({
    kind: 'question',
    answers: [{ questionId: 'q1', optionIds: ['q1o2'] }],
  });
  expect(askA[0]?.[2].idempotencyKey).toBe(askA[1]?.[2].idempotencyKey);
  expect(askB[0]?.[2].idempotencyKey).toBe(askB[1]?.[2].idempotencyKey);
});

it('hides the form while retrying a failed target read', async () => {
  const { open, listPending, respond } = setup();
  await open();
  listPending.mockRejectedValueOnce(Error('502'));
  await press('Yes, allow once');
  expect(respond).not.toHaveBeenCalled();
  const pending = Promise.withResolvers<(typeof action)[]>();
  listPending.mockReturnValueOnce(pending.promise);
  await press('Try again');
  expect(button('Yes, allow once')).toBeUndefined();
  await act(async () => pending.resolve([]));
  expect(document.body.textContent).toContain(
    'The request you opened is unavailable.',
  );
  expect(respond).not.toHaveBeenCalled();
});

it('expires an open detail by timer and clears the timer on unmount', async () => {
  const { open } = setup();
  vi.useFakeTimers({ now: Date.now() });
  const expectedDelay = action.expiresAt - Date.now() + 1;
  const set = vi.spyOn(globalThis, 'setTimeout');
  const clear = vi.spyOn(globalThis, 'clearTimeout');
  try {
    await open();
    expect(button('Yes, allow once')).toBeTruthy();
    const index = set.mock.calls.findIndex(
      ([, delay]) => delay === expectedDelay,
    );
    expect(index).toBeGreaterThanOrEqual(0);
    const timerId = set.mock.results[index]?.value;
    await act(async () => {
      vi.advanceTimersByTime(action.expiresAt - Date.now() + 1);
    });
    expect(document.body.textContent).toContain(
      'The request you opened is unavailable.',
    );
    expect(button('Yes, allow once')).toBeUndefined();
    await act(async () => root.render(null));
    expect(clear).toHaveBeenCalledWith(timerId);
  } finally {
    clear.mockRestore();
    set.mockRestore();
  }
});

it('does not expire an open detail early after the clock moves backwards', async () => {
  const { open } = setup();
  vi.useFakeTimers({ now: Date.now() });
  await open();
  expect(button('Yes, allow once')).toBeTruthy();
  vi.setSystemTime(Date.now() - 600000);
  await act(async () => {
    vi.advanceTimersByTime(600001);
  });
  expect(button('Yes, allow once')).toBeTruthy();
  expect(document.body.textContent).not.toContain(
    'The request you opened is unavailable.',
  );
  await act(async () => {
    vi.advanceTimersByTime(1200000);
  });
  expect(button('Yes, allow once')).toBeUndefined();
  expect(document.body.textContent).toContain(
    'The request you opened is unavailable.',
  );
});

it('keeps Check status reachable when an admitted detail expires', async () => {
  const { open, respond } = setup();
  respond.mockImplementationOnce(async (_, __, options) => {
    options.onAccepted?.(op);
    throw { status: 403 };
  });
  vi.useFakeTimers({ now: Date.now() });
  await open();
  await press();
  expect(button('Check status')).toBeTruthy();
  await act(async () => {
    vi.advanceTimersByTime(action.expiresAt - Date.now() + 1);
  });
  expect(button('Check status')).toBeTruthy();
  expect(document.body.textContent).not.toContain(
    'The request you opened is unavailable.',
  );
});

it('rejects non-canonical or unsupported structured questions', () => {
  const baseQuestion = {
    sessionId: 'owner',
    actionId: 'a',
    functionCallId: 'call',
    inputRevision: 1,
    policyRevision: 'hosted-user-question/1',
    expiresAt: Date.now() + 600000,
    inboxResponseEligible: true,
    kind: 'question',
    toolName: 'ask_user_question',
    questions: [
      {
        id: 'q1',
        prompt: 'Pick one',
        multiple: false,
        required: true,
        allowText: true,
        options: [
          { id: 'q1o1', label: 'Red', description: 'Warm' },
          { id: 'q1o2', label: 'Blue', description: 'Cool' },
        ],
      },
    ],
  };
  expect(
    inboxTarget(baseQuestion as unknown as ManagedAgentPendingAction, 'owner'),
  ).toBeDefined();
  const withQuestion = (patch: Record<string, unknown>) =>
    ({
      ...baseQuestion,
      questions: [{ ...baseQuestion.questions![0], ...patch }],
    }) as ManagedAgentPendingAction;
  const patches: ManagedAgentPendingAction[] = [
    { ...baseQuestion, questions: [] },
    {
      ...baseQuestion,
      questions: [1, 2, 3, 4, 5].map((index) => ({
        ...baseQuestion.questions![0],
        id: `q${index}`,
      })),
    },
    withQuestion({ required: false }),
    withQuestion({ multiple: 'no' }),
    withQuestion({ allowText: false }),
    withQuestion({ prompt: ' ' }),
    withQuestion({ id: 'other' }),
    withQuestion({ options: [baseQuestion.questions![0].options[0]] }),
    withQuestion({
      options: [1, 2, 3, 4, 5].map((index) => ({
        ...baseQuestion.questions![0].options[0],
        id: `q1o${index}`,
      })),
    }),
    withQuestion({
      options: [
        { ...baseQuestion.questions![0].options[0], id: 'other' },
        baseQuestion.questions![0].options[1],
      ],
    }),
    withQuestion({
      options: [
        { ...baseQuestion.questions![0].options[0], label: ' ' },
        baseQuestion.questions![0].options[1],
      ],
    }),
    withQuestion({
      options: [
        { ...baseQuestion.questions![0].options[0], description: ' ' },
        baseQuestion.questions![0].options[1],
      ],
    }),
    withQuestion({
      options: [
        { ...baseQuestion.questions![0].options[0], recommended: false },
        baseQuestion.questions![0].options[1],
      ],
    }),
  ];
  for (const invalid of patches)
    expect(inboxTarget(invalid, 'owner')).toBeUndefined();
});
