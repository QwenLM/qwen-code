/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { convertToFunctionErrorResponse } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import {
  HOSTED_TOOL_INPUT_ORDER,
  hostedConfigScopedOwnerId,
  hostedHookOccurrenceId,
} from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
import { resolveHostedAction } from './hosted-tool-approval.js';
import {
  calls,
  parts,
  answer,
  editA,
  editB,
  editC,
  permitB,
  reportedInputs,
  replaceWith,
  allowWith,
  hookInputs,
  setupHostedWorkspaceToolTurnFixture,
  type HostedBrokerMock,
  type HostedCommit,
  type HostedHarness,
  type HostedMessageFitsInline,
} from './__tests__/hosted-workspace-tool-turn-fixture.js';

const broker = vi.hoisted(() => {
  // Data properties, which the get trap below must not fabricate as mocks.
  const fns: Record<string, unknown> = {
    capabilityDigest: '',
    runtimeSessionId: undefined,
  };
  return new Proxy(fns, {
    get: (t, k: string) => (k in t ? t[k] : (t[k] = vi.fn())),
  }) as unknown as HostedBrokerMock;
});
const enablement = vi.hoisted(() => ({ childRun: true, monitorRun: true }));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) =>
  (
    await import('./__tests__/hosted-workspace-tool-turn-mocks.js')
  ).mockHostedWorkspaceBroker(importOriginal, broker),
);
vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  async (importOriginal) =>
    (
      await import('./__tests__/hosted-workspace-tool-turn-mocks.js')
    ).mockManagedSessionRecords(importOriginal, enablement),
);

let root: string;
let session: ManagedSession;
let harness: HostedHarness;
let turn: HostedWorkspaceToolTurn;
let commit: HostedCommit;
let waiters: HostedApprovalWaiters;
let expectWritesStopped: boolean;
const messageFitsInline = vi.fn<HostedMessageFitsInline>(() => true);
const {
  createTurn,
  actionIds,
  requested,
  toolResultErrors,
  hookSession,
  durableHooks,
  savedHook,
} = setupHostedWorkspaceToolTurnFixture(
  broker,
  enablement,
  () => ({
    root,
    session,
    harness,
    turn,
    commit,
    waiters,
    expectWritesStopped,
  }),
  (s) =>
    ({ root, session, harness, turn, commit, waiters, expectWritesStopped } =
      s),
  messageFitsInline,
);

it.each([
  {
    name: 'PreToolUse',
    pre: replaceWith({ ...editB, file_path: '../outside' }),
    permission: allowWith(editC),
    events: [HookEventName.PreToolUse, HookEventName.PostToolBatch],
    reported: { ...editB, file_path: '../outside' },
  },
  {
    name: 'PermissionRequest',
    pre: replaceWith(editB),
    permission: allowWith({ ...editC, file_path: '../outside' }),
    events: [
      HookEventName.PreToolUse,
      HookEventName.PermissionRequest,
      HookEventName.PostToolBatch,
    ],
    reported: { ...editC, file_path: '../outside' },
  },
])(
  'refuses an object a $name Hook left that fails admission, never running an earlier input',
  async ({ pre, permission, events, reported }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: pre,
      [HookEventName.PermissionRequest]: permission,
      [HookEventName.PostToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(false, { mode: 'default' }, create());
    const responses = await turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      'relative to the saved Session working directory',
    );
    expect(seen.map(({ event }) => event)).toEqual(events);
    expect(reportedInputs(seen.at(-1))).toEqual([reported]);
    expect(actionIds()).toEqual([]);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it('runs no PermissionRequest Hook for a question that a permission rule denies', async () => {
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: () => undefined,
    [HookEventName.PermissionRequest]: allowWith(),
    [HookEventName.PostToolBatch]: () => undefined,
  });
  const hooks = create();
  // Only a Session whose Hook owner outlives the activation offers questions.
  Object.assign(hooks.broker, {
    runtimeSessionId: hostedConfigScopedOwnerId(
      session.authority.sessionHeader.sessionKey,
      1,
    ),
  });
  const permissionRules = { allow: [], ask: [], deny: ['ask_user_question'] };
  turn = createTurn(false, { mode: 'yolo', permissionRules }, hooks);
  const question = {
    ...calls[0],
    name: 'ask_user_question',
    args: {
      questions: [
        {
          question: 'Which target?',
          header: 'Target',
          options: [
            { label: 'A', description: 'First target' },
            { label: 'B', description: 'Second target' },
          ],
        },
      ],
    },
  };
  const responses = await turn.execute(
    [question],
    [
      {
        functionCall: {
          id: question.callId,
          name: question.name,
          args: question.args,
        },
      },
    ],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'The Session permission rules denied this tool call',
  );
  expect(seen.map(({ event }) => event)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PostToolBatch,
  ]);
  expect(actionIds()).toEqual([]);
});

it('refuses a Hook replacement whose encoding exceeds the inline Session Store limit', async () => {
  const large = { ...editC, new_string: '"'.repeat(20_000) };
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(editB),
    [HookEventName.PermissionRequest]: allowWith(large),
    [HookEventName.PostToolBatch]: () => undefined,
  });
  turn = createTurn(false, { mode: 'default' }, create());
  const responses = await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    'inline Session Store limit',
  );
  expect(reportedInputs(seen.at(-1))).toEqual([large]);
  expect(broker.prepare).not.toHaveBeenCalled();
  // The refusal settles the call; the Turn itself never needs recovery.
  expect(await toolResultErrors()).toEqual([
    expect.stringContaining('inline Session Store limit'),
  ]);
});

it.each([
  { mode: 'yolo', call: 1, pre: undefined, permission: false, asks: false },
  { mode: 'yolo', call: 1, pre: 'ask', permission: false, asks: true },
  { mode: 'default', call: 0, pre: undefined, permission: false, asks: false },
  { mode: 'default', call: 0, pre: 'allow', permission: false, asks: false },
  { mode: 'default', call: 0, pre: 'ask', permission: false, asks: true },
  { mode: 'default', call: 1, pre: undefined, permission: true, asks: true },
  { mode: 'default', call: 1, pre: 'allow', permission: true, asks: true },
  {
    mode: 'default',
    call: 1,
    pre: undefined,
    permission: true,
    allow: true,
    asks: false,
  },
  {
    mode: 'default',
    call: 1,
    pre: 'ask',
    permission: true,
    allow: true,
    asks: true,
  },
  {
    mode: 'auto-edit',
    call: 1,
    pre: undefined,
    permission: false,
    asks: false,
  },
  { mode: 'auto-edit', call: 1, pre: 'ask', permission: false, asks: true },
] as const)(
  'keeps who is asked in $mode mode for call $call (PreToolUse $pre, PermissionRequest allow $allow)',
  async ({ mode, call, pre, permission, asks, ...rest }) => {
    const allow = 'allow' in rest;
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: () =>
        pre && {
          hookSpecificOutput: {
            hookEventName: HookEventName.PreToolUse,
            permissionDecision: pre,
          },
        },
      [HookEventName.PermissionRequest]: allow ? allowWith() : () => undefined,
      [HookEventName.PostToolUse]: () => undefined,
    });
    turn = createTurn(false, { mode }, create());
    const running = turn.execute(
      [calls[call]],
      [parts[call]],
      'model',
      new AbortController().signal,
    );
    if (asks)
      await resolveHostedAction(
        session,
        waiters,
        await requested(),
        answer('allow'),
      );
    await running;
    expect(
      seen.filter(({ event }) => event === HookEventName.PermissionRequest),
    ).toHaveLength(permission ? 1 : 0);
    expect(actionIds()).toHaveLength(asks ? 1 : 0);
    expect(broker.execute).toHaveBeenCalledOnce();
  },
);

it('refuses a PreToolUse ask when the Session has no approval policy', async () => {
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: () => ({
      hookSpecificOutput: {
        hookEventName: HookEventName.PreToolUse,
        permissionDecision: 'ask',
      },
    }),
    [HookEventName.PermissionRequest]: allowWith(),
  });
  turn = createTurn(false, undefined, create());
  const responses = await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toBe(
    'Hook requires approval, but no approval policy is available.',
  );
  expect(seen.map(({ event }) => event)).toEqual([HookEventName.PreToolUse]);
  expect(broker.prepare).not.toHaveBeenCalled();
});

it('refuses the call when the turn is cancelled during its PermissionRequest', async () => {
  const controller = new AbortController();
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(editB),
    [HookEventName.PermissionRequest]: () => {
      controller.abort(new Error('turn cancelled'));
      return allowWith(editC)();
    },
  });
  turn = createTurn(false, { mode: 'default' }, create());
  await expect(
    turn.execute([calls[1]], [parts[1]], 'model', controller.signal),
  ).rejects.toThrow('turn cancelled');
  expect(seen.map(({ event }) => event)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PermissionRequest,
  ]);
  expect(await toolResultErrors()).toEqual([
    'PermissionRequest Hook denied the call.',
  ]);
  expect(actionIds()).toEqual([]);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

it('proves an oversized PermissionRequest plan against the input PreToolUse left', async () => {
  const { create, seen } = durableHooks(
    {
      [HookEventName.PreToolUse]: replaceWith(editB),
      [HookEventName.PermissionRequest]: allowWith(editC),
      [HookEventName.PostToolBatch]: () => undefined,
    },
    HookEventName.PermissionRequest,
  );
  turn = createTurn(false, { mode: 'default' }, create());
  const signal = new AbortController().signal;
  const responses = await turn.execute([calls[1]], [parts[1]], 'model', signal);
  expect(responses[0].functionResponse?.response?.['error']).toBe(
    'PermissionRequest Hook denied the call.',
  );
  expect(hookInputs(seen)).toEqual([
    [HookEventName.PreToolUse, editA],
    [HookEventName.PostToolBatch, editB],
  ]);
  const { plan } = await savedHook(
    HookEventName.PermissionRequest,
    `prompt:${calls[1].callId}`,
  );
  expect(plan).toMatchObject({
    toolInputOrder: HOSTED_TOOL_INPUT_ORDER,
    refusedInputDigest: expect.any(String),
  });
  expect(broker.prepare).not.toHaveBeenCalled();
  const history = await session.sink.project();
  expect(
    await createTurn(false, { mode: 'default' }, create()).resumeHookResults(
      responses,
      'model',
      signal,
    ),
  ).toEqual(responses);
  expect(seen).toHaveLength(2);
  expect(await session.sink.project()).toEqual(history);
});

it('binds an MCP call to the arguments its Hooks left and renews only its grant', async () => {
  let expiresAt = 1;
  const toolInput = vi.fn(
    (_name: string, args: Record<string, unknown>, runtimeCallId: string) => ({
      toolName: 'managed_mcp_call',
      input: {
        server: 'echo',
        arguments: args,
        grant: { expiresAt, runtimeCallId },
      },
    }),
  );
  const mcp = {
    broker,
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [
      { name: 'mcp_echo', parametersJsonSchema: { type: 'object' } },
    ],
    toolInput,
  };
  const fire = vi
    .fn<HostedHookSession['fire']>()
    .mockImplementation(async (event) => {
      if (event === HookEventName.PreToolUse)
        return replaceWith({ text: 'B' })();
      if (event !== HookEventName.PermissionRequest) return undefined;
      expiresAt = 2;
      return allowWith({ text: 'C' })();
    });
  turn = new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    harness,
    'prompt',
    commit,
    messageFitsInline,
    undefined,
    undefined,
    { settings: { mode: 'default', timeoutMs: 60_000 }, waiters },
    {
      mcp: mcp as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
      hooks: hookSession(fire),
    },
  );
  const call = { ...calls[0], name: 'mcp_echo', args: { text: 'A' } };
  await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(
    fire.mock.calls
      .slice(0, 2)
      .map(([event, , fields]) => [event, fields['tool_input']]),
  ).toEqual([
    [HookEventName.PreToolUse, { text: 'A' }],
    [HookEventName.PermissionRequest, { text: 'B' }],
  ]);
  expect(actionIds()).toEqual([]);
  expect(broker.execute).toHaveBeenCalledOnce();
  const payload = JSON.parse(broker.execute.mock.calls[0][1]);
  const final = toolInput.mock.calls.at(-1)!;
  expect(final[1]).toEqual({ text: 'C' });
  expect(payload).toEqual({
    toolName: 'managed_mcp_call',
    input: {
      server: 'echo',
      arguments: { text: 'C' },
      grant: { expiresAt: 2, runtimeCallId: final[2] },
    },
  });
});

// Saves one call's earlier-order records: PermissionRequest on the model's
// input, then, unless it refused, PreToolUse on what it left. The call was
// refused, so only the Batch follows on a resume.
async function saveEarlierOrder(
  permission: () => unknown,
  pre?: () => unknown,
) {
  const { create, seen } = durableHooks({
    [HookEventName.PermissionRequest]: permission,
    ...(pre ? { [HookEventName.PreToolUse]: pre } : {}),
    [HookEventName.PostToolBatch]: () => undefined,
  });
  const hooks = create();
  const signal = new AbortController().signal;
  const occurrence = `prompt:${calls[1].callId}`;
  await commit('assistant', [parts[1]], 'model');
  const decided = await hooks.fire(
    HookEventName.PermissionRequest,
    occurrence,
    {
      tool_name: calls[1].name,
      tool_input: editA,
      tool_use_id: calls[1].callId,
      prompt_id: 'prompt',
    },
    signal,
  );
  if (pre)
    await hooks.fire(
      HookEventName.PreToolUse,
      occurrence,
      {
        tool_name: calls[1].name,
        tool_input:
          (
            decided?.hookSpecificOutput?.['decision'] as
              | { updatedInput?: unknown }
              | undefined
          )?.updatedInput ?? editA,
        tool_use_id: calls[1].callId,
        permission_mode: 'default',
        prompt_id: 'prompt',
      },
      signal,
    );
  const refused = convertToFunctionErrorResponse(
    calls[1].name,
    calls[1].callId,
    [],
    'refused',
  );
  await commit('tool_result', refused, 'model');
  return { create, seen, signal, occurrence, refused };
}

it.each([
  {
    name: 'a PermissionRequest deny with a replacement and no PreToolUse',
    permission: () => ({
      hookSpecificOutput: {
        decision: { behavior: 'deny', updatedInput: editC },
      },
    }),
    reported: editA,
  },
  {
    name: 'a PreToolUse on a PermissionRequest replacement',
    permission: permitB,
    pre: () => undefined,
    reported: editB,
  },
  {
    name: 'an unusable PreToolUse replacement on a PermissionRequest replacement',
    permission: permitB,
    pre: replaceWith('text'),
    reported: editB,
  },
])(
  'reads $name the earlier order saved by its own rules',
  async ({ permission, pre, reported }) => {
    const { create, seen, signal, refused } = await saveEarlierOrder(
      permission,
      pre,
    );
    const dispatched = seen.length;
    for (const attempt of [1, 2])
      expect(
        await createTurn(
          false,
          { mode: 'default' },
          create(),
        ).resumeHookResults(refused, 'model', signal),
        `attempt ${attempt}`,
      ).toEqual(refused);
    expect(seen).toHaveLength(dispatched + 1);
    expect(hookInputs(seen.slice(dispatched))).toEqual([
      [HookEventName.PostToolBatch, reported],
    ]);
  },
);

it.each([
  {
    name: 'an unknown order',
    save: async (fire: SaveHook) => {
      await fire(HookEventName.PreToolUse, editA, 'pre-permission/1');
    },
    cause: 'Tool Hook records do not share a known order.',
  },
  {
    name: 'a new PreToolUse beside an earlier PermissionRequest',
    save: async (fire: SaveHook) => {
      await fire(HookEventName.PermissionRequest, editA);
      await fire(HookEventName.PreToolUse, editA, HOSTED_TOOL_INPUT_ORDER);
    },
    cause: 'Tool Hook records do not share a known order.',
  },
  {
    name: 'a new PermissionRequest beside an earlier PreToolUse',
    save: async (fire: SaveHook) => {
      await fire(HookEventName.PreToolUse, editA);
      await fire(
        HookEventName.PermissionRequest,
        editA,
        HOSTED_TOOL_INPUT_ORDER,
      );
    },
    cause: 'Tool Hook records do not share a known order.',
  },
  {
    name: 'a new PermissionRequest without its PreToolUse',
    save: async (fire: SaveHook) => {
      await fire(
        HookEventName.PermissionRequest,
        editA,
        HOSTED_TOOL_INPUT_ORDER,
      );
    },
    cause: 'PreToolUse record does not match its tool call.',
  },
  {
    name: 'a new PreToolUse on another input',
    save: async (fire: SaveHook) => {
      await fire(HookEventName.PreToolUse, editB, HOSTED_TOOL_INPUT_ORDER);
    },
    cause: 'PreToolUse record does not match its tool call.',
  },
  {
    name: 'a new PermissionRequest on another input than PreToolUse left',
    save: async (fire: SaveHook) => {
      await fire(HookEventName.PreToolUse, editA, HOSTED_TOOL_INPUT_ORDER);
      await fire(
        HookEventName.PermissionRequest,
        editB,
        HOSTED_TOOL_INPUT_ORDER,
      );
    },
    cause: 'PermissionRequest record does not match its PreToolUse result.',
  },
  {
    name: 'a new PermissionRequest after a refusing PreToolUse',
    deny: true,
    save: async (fire: SaveHook) => {
      await fire(HookEventName.PreToolUse, editA, HOSTED_TOOL_INPUT_ORDER);
      await fire(
        HookEventName.PermissionRequest,
        editA,
        HOSTED_TOOL_INPUT_ORDER,
      );
    },
    cause: 'PermissionRequest record does not match its PreToolUse result.',
  },
])(
  'refuses to read $name rather than guess its input',
  async ({ save, cause, ...rest }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: () =>
        'deny' in rest
          ? {
              hookSpecificOutput: {
                hookEventName: HookEventName.PreToolUse,
                permissionDecision: 'deny',
              },
            }
          : undefined,
      [HookEventName.PermissionRequest]: allowWith(editC),
      [HookEventName.PostToolBatch]: () => undefined,
    });
    const hooks = create();
    const signal = new AbortController().signal;
    await commit('assistant', [parts[1]], 'model');
    await save((event, input, order) =>
      hooks.fire(
        event,
        `prompt:${calls[1].callId}`,
        {
          tool_name: calls[1].name,
          tool_input: input,
          tool_use_id: calls[1].callId,
          ...(event === HookEventName.PreToolUse
            ? { permission_mode: 'default' }
            : {}),
          prompt_id: 'prompt',
        },
        signal,
        undefined,
        undefined,
        order as typeof HOSTED_TOOL_INPUT_ORDER | undefined,
      ),
    );
    const refused = convertToFunctionErrorResponse(
      calls[1].name,
      calls[1].callId,
      [],
      'refused',
    );
    await commit('tool_result', refused, 'model');
    const dispatched = seen.length;
    const history = await session.sink.project();
    await expect(
      createTurn(false, { mode: 'default' }, create()).resumeHookResults(
        refused,
        'model',
        signal,
      ),
    ).rejects.toMatchObject({ cause });
    expect(seen).toHaveLength(dispatched);
    expect(await session.sink.project()).toEqual(history);
    expect(
      session.authority.extensionRecord(
        'hook_execution',
        hostedHookOccurrenceId(
          HookEventName.PostToolBatch,
          `prompt:${calls[1].callId}`,
        ),
      ),
    ).toBeUndefined();
  },
);

type SaveHook = (
  event: HookEventName,
  input: Record<string, unknown>,
  order?: string,
) => Promise<unknown>;

it('refuses to guess an oversized PreToolUse input no saved record reproduces', async () => {
  const { create, seen } = durableHooks(
    {
      [HookEventName.PreToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    },
    HookEventName.PreToolUse,
  );
  const signal = new AbortController().signal;
  await commit('assistant', [parts[1]], 'model');
  // PreToolUse ran on a replacement whose PermissionRequest record is gone.
  await create().fire(
    HookEventName.PreToolUse,
    `prompt:${calls[1].callId}`,
    {
      tool_name: calls[1].name,
      tool_input: editB,
      tool_use_id: calls[1].callId,
      permission_mode: 'default',
      prompt_id: 'prompt',
    },
    signal,
  );
  const refused = convertToFunctionErrorResponse(
    calls[1].name,
    calls[1].callId,
    [],
    'Hook data exceeds the 60 KiB resource or 8 MiB control/transaction limit.',
  );
  await commit('tool_result', refused, 'model');
  const history = await session.sink.project();
  await expect(
    createTurn(false, { mode: 'default' }, create()).resumeHookResults(
      refused,
      'model',
      signal,
    ),
  ).rejects.toMatchObject({
    cause: 'PreToolUse record does not match its tool call.',
  });
  expect(seen).toEqual([]);
  expect(await session.sink.project()).toEqual(history);
});

// Saves what an earlier release left of a refused call: PermissionRequest
// replaced A with B, PreToolUse denied B with a replacement C, and the
// refusal was committed. That release then reported C in the Batch.
async function saveRefusedCall(oversized: boolean) {
  const { create, seen } = durableHooks(
    {
      [HookEventName.PermissionRequest]: permitB,
      [HookEventName.PreToolUse]: () => ({
        hookSpecificOutput: { permissionDecision: 'deny', updatedInput: editC },
      }),
      [HookEventName.PostToolBatch]: () => ({
        hookSpecificOutput: { additionalContext: 'batch reviewed' },
      }),
    },
    oversized ? HookEventName.PostToolBatch : undefined,
  );
  const hooks = create();
  const signal = new AbortController().signal;
  const occurrence = `prompt:${calls[1].callId}`;
  await commit('assistant', [parts[1]], 'model');
  await hooks.fire(
    HookEventName.PermissionRequest,
    occurrence,
    {
      tool_name: calls[1].name,
      tool_input: editA,
      tool_use_id: calls[1].callId,
      prompt_id: 'prompt',
    },
    signal,
  );
  await hooks.fire(
    HookEventName.PreToolUse,
    occurrence,
    {
      tool_name: calls[1].name,
      tool_input: editB,
      tool_use_id: calls[1].callId,
      permission_mode: 'default',
      prompt_id: 'prompt',
    },
    signal,
  );
  const refused = convertToFunctionErrorResponse(
    calls[1].name,
    calls[1].callId,
    [],
    'No reason provided',
  );
  await commit('tool_result', refused, 'model');
  const batch = (call: Record<string, unknown>) => ({
    tool_calls: [
      {
        tool_name: calls[1].name,
        tool_input: editC,
        tool_use_id: calls[1].callId,
        status: 'error',
        tool_response: refused[0].functionResponse!.response,
        ...call,
      },
    ],
    permission_mode: 'default',
    prompt_id: 'prompt',
  });
  return { create, seen, hooks, signal, occurrence, refused, batch };
}

async function toolResultParts(): Promise<Part[]> {
  return (await session.sink.project())
    .filter((entry) => entry.type === 'tool_result')
    .flatMap((entry) => entry.message?.parts ?? []);
}

it.each([false, true])(
  'replays a Batch an earlier release saved on a refused replacement (oversized: %s)',
  async (oversized) => {
    const { create, seen, hooks, signal, occurrence, refused, batch } =
      await saveRefusedCall(oversized);
    await hooks.fire(
      HookEventName.PostToolBatch,
      occurrence,
      batch({}),
      signal,
    );
    const saved = await savedHook(HookEventName.PostToolBatch, occurrence);
    if (oversized) {
      expect(saved.plan['refusedInputDigest']).toEqual(expect.any(String));
      expect(saved.plan['input']).not.toHaveProperty('tool_calls');
    } else expect(saved.plan['input']).toMatchObject(batch({}));
    const dispatched = seen.length;
    const before = await session.sink.project();
    for (const attempt of [1, 2]) {
      const restored = createTurn(false, { mode: 'default' }, create());
      expect(
        await restored.resumeHookResults(
          await toolResultParts(),
          'model',
          signal,
        ),
        `attempt ${attempt}`,
      ).toEqual(
        oversized
          ? JSON.parse(JSON.stringify(refused))
          : [
              ...JSON.parse(JSON.stringify(refused)),
              { text: 'batch reviewed' },
            ],
      );
      if (oversized) expect(restored.hookStopReason).toContain('60 KiB');
      expect(seen).toHaveLength(dispatched);
    }
    expect(await savedHook(HookEventName.PostToolBatch, occurrence)).toEqual(
      saved,
    );
    expect(
      (await session.sink.project())
        .filter((entry) => !before.some((record) => record.uuid === entry.uuid))
        .map((entry) => entry.message?.parts),
    ).toEqual(oversized ? [] : [[{ text: 'batch reviewed' }]]);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it.each([
  { name: 'the model input', call: { tool_input: editA } },
  { name: 'another call id', call: { tool_use_id: 'other-call' } },
  { name: 'another status', call: { status: 'success' } },
  { name: 'another response', call: { tool_response: { output: 'ran' } } },
])(
  'keeps an oversized saved Batch planned for $name in recovery',
  async ({ call }) => {
    const { create, seen, hooks, signal, occurrence, refused, batch } =
      await saveRefusedCall(true);
    await hooks.fire(
      HookEventName.PostToolBatch,
      occurrence,
      batch(call),
      signal,
    );
    const saved = await savedHook(HookEventName.PostToolBatch, occurrence);
    expect(saved.plan['refusedInputDigest']).toEqual(expect.any(String));
    const dispatched = seen.length;
    const history = await session.sink.project();
    await expect(
      createTurn(false, { mode: 'default' }, create()).resumeHookResults(
        refused,
        'model',
        signal,
      ),
    ).rejects.toThrow('Hook occurrence input conflict');
    expect(seen).toHaveLength(dispatched);
    expect(await session.sink.project()).toEqual(history);
    expect(await savedHook(HookEventName.PostToolBatch, occurrence)).toEqual(
      saved,
    );
  },
);

it.each([
  { order: 'earlier', replays: true },
  { order: 'pre-permission', replays: false },
] as const)(
  'replays a PostToolUse an earlier release saved on an unusable replacement only for the earlier order ($order)',
  async ({ order, replays }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: () => ({
        hookSpecificOutput: { updatedInput: 'text' },
      }),
      [HookEventName.PostToolUse]: () => ({
        hookSpecificOutput: { additionalContext: 'after tool' },
      }),
      [HookEventName.PostToolBatch]: () => undefined,
    });
    const hooks = create();
    const fire = hooks.fire.bind(hooks);
    vi.spyOn(hooks, 'fire').mockImplementation(
      (
        event,
        occurrenceId,
        fields,
        hookSignal,
        prompt,
        earlier,
        toolInputOrder,
      ) =>
        event === HookEventName.PostToolUse
          ? Promise.reject(new Error('Harness lost'))
          : // The earlier release saved its PreToolUse plan without an order.
            fire(
              event,
              occurrenceId,
              fields,
              hookSignal,
              prompt,
              earlier,
              order === 'earlier' ? undefined : toolInputOrder,
            ),
    );
    turn = createTurn(false, { mode: 'yolo' }, hooks);
    const signal = new AbortController().signal;
    await expect(
      turn.execute([calls[0]], [parts[0]], 'model', signal),
    ).rejects.toThrow('Harness lost');
    const saved = await toolResultParts();
    // The earlier release reported the raw replacement as the call's input.
    await create().fire(
      HookEventName.PostToolUse,
      `prompt:${calls[0].callId}`,
      {
        tool_name: calls[0].name,
        tool_input: 'text',
        tool_use_id: calls[0].callId,
        tool_response: saved[0].functionResponse!.response,
        permission_mode: 'yolo',
        prompt_id: 'prompt',
      },
      signal,
    );
    const resumed = createTurn(false, { mode: 'yolo' }, create());
    if (!replays) {
      // A call whose Hooks ran in the new order never had that reading.
      const history = await session.sink.project();
      await expect(
        resumed.resumeHookResults(saved, 'model', signal),
      ).rejects.toThrow('Hook occurrence input conflict');
      expect(await session.sink.project()).toEqual(history);
      expect(seen.map(({ event }) => event)).toEqual([
        HookEventName.PreToolUse,
        HookEventName.PostToolUse,
      ]);
      return;
    }
    expect(await resumed.resumeHookResults(saved, 'model', signal)).toEqual([
      ...saved,
      { text: 'after tool' },
    ]);
    expect(seen.map(({ event }) => event)).toEqual([
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.PostToolBatch,
    ]);
    expect(reportedInputs(seen[2])).toEqual([calls[0].args]);
    expect(broker.execute).toHaveBeenCalledOnce();
  },
);
