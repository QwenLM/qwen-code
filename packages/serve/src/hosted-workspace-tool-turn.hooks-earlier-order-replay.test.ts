/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { convertToFunctionErrorResponse } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import {
  HOSTED_TOOL_INPUT_ORDER,
  hostedHookOccurrenceId,
} from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import {
  calls,
  parts,
  editA,
  editB,
  editC,
  permitB,
  reportedInputs,
  replaceWith,
  allowWith,
  hookInputs,
  useHostedWorkspaceToolTurnFixture,
} from './__tests__/hosted-workspace-tool-turn-fixture.js';

const broker = vi.hoisted(() => ({
  capabilityDigest:
    'sha256:7df3981fa14b397fe09f6ba84ed0c096c71902394da667bf47f3b315866e7f91',
  toolMeasurements: vi.fn(),
  releaseToolMeasurements: vi.fn(),
  fileHistory: vi.fn(),
  authorizeLifecycle: vi.fn(),
  readWorkspaceContext: vi.fn(),
  warm: vi.fn(),
  resolveCapabilities: vi.fn(),
  acquire: vi.fn(),
  prepare: vi.fn(),
  prepareV3: vi.fn(),
  execute: vi.fn(),
  executeV3: vi.fn(),
  acknowledgeV3: vi.fn(),
  cancel: vi.fn(),
  release: vi.fn(),
  releaseMount: vi.fn(),
  registerPublisher: vi.fn(),
  acknowledge: vi.fn(),
  backgroundProcessStatus: vi.fn(),
  status: vi.fn(),
  monitorControl: vi.fn(),
}));
const enablement = vi.hoisted(() => ({ childRun: true, monitorRun: true }));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    readonly runtimeSessionId = 'prompt';
    readonly capabilityDigest = broker.capabilityDigest;
    private claim?: string;
    mountClaim = () => this.claim;
    toolMeasurements = broker.toolMeasurements;
    releaseToolMeasurements = broker.releaseToolMeasurements;
    fileHistory = broker.fileHistory;
    authorizeLifecycle = broker.authorizeLifecycle;
    readWorkspaceContext = broker.readWorkspaceContext;
    warm = broker.warm;
    resolveCapabilities = broker.resolveCapabilities;
    acquire = (...args: unknown[]) => {
      this.claim = `claim-${broker.acquire.mock.calls.length + 1}`;
      return broker.acquire(...args);
    };
    prepare = broker.prepare;
    prepareV3 = broker.prepareV3;
    execute = broker.execute;
    executeV3 = broker.executeV3;
    acknowledgeV3 = broker.acknowledgeV3;
    cancel = broker.cancel;
    release = broker.release;
    releaseMount = broker.releaseMount;
    registerPublisher = broker.registerPublisher;
    acknowledge = broker.acknowledge;
    backgroundProcessStatus = broker.backgroundProcessStatus;
    status = broker.status;
    monitorControl = broker.monitorControl;
  },
}));
vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js')
      >();
    return {
      ...actual,
      assertManagedSessionDomainEnabled: (
        domain: Parameters<typeof actual.assertManagedSessionDomainEnabled>[0],
      ) => {
        if (domain === 'monitor_run' && !enablement.monitorRun) {
          throw new actual.ManagedSessionRecordError(
            'domain monitor_run is registered but not enabled for submission.',
          );
        }
        actual.assertManagedSessionDomainEnabled(domain);
      },
      assertManagedSessionChildRunKindEnabled: (kind: string) => {
        if (kind === 'shell' && !enablement.childRun) {
          throw new actual.ManagedSessionRecordError(
            'domain child_run kind shell is registered but not enabled for submission.',
          );
        }
        actual.assertManagedSessionChildRunKindEnabled(kind);
      },
    };
  },
);

let root: string;
let session: ManagedSession;
let harness: ReturnType<typeof createManagedHarnessHandle>;
let turn: HostedWorkspaceToolTurn;
let commit: ConstructorParameters<typeof HostedWorkspaceToolTurn>[4];
const messageFitsInline = vi.fn<
  ConstructorParameters<typeof HostedWorkspaceToolTurn>[5]
>(() => true);
let waiters: HostedApprovalWaiters;
let expectWritesStopped: boolean;
const fixtureAccessors = {
  get root() {
    return root;
  },
  set root(value: string) {
    root = value;
  },
  get session() {
    return session;
  },
  set session(value: ManagedSession) {
    session = value;
  },
  get harness() {
    return harness;
  },
  set harness(value: ReturnType<typeof createManagedHarnessHandle>) {
    harness = value;
  },
  get turn() {
    return turn;
  },
  set turn(value: HostedWorkspaceToolTurn) {
    turn = value;
  },
  get commit() {
    return commit;
  },
  set commit(value: ConstructorParameters<typeof HostedWorkspaceToolTurn>[4]) {
    commit = value;
  },
  messageFitsInline,
  get waiters() {
    return waiters;
  },
  set waiters(value: HostedApprovalWaiters) {
    waiters = value;
  },
  get expectWritesStopped() {
    return expectWritesStopped;
  },
  set expectWritesStopped(value: boolean) {
    expectWritesStopped = value;
  },
};
const { createTurn, durableHooks, savedHook } =
  useHostedWorkspaceToolTurnFixture(broker, enablement, fixtureAccessors);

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
