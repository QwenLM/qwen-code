/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { type ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { convertToFunctionErrorResponse } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import { createHttpManagedSessionStores } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  HOSTED_TOOL_INPUT_ORDER,
  HostedHookSession,
  hostedHookOccurrenceId,
} from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { type HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import type { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import {
  resolveHostedAction,
  readHostedActionOptions,
  type HostedApprovalMode,
  type HostedApprovalWaiters,
} from './hosted-tool-approval.js';
import { HOSTED_SKILL_APPROVAL_REFUSAL } from './hosted-skill-catalog.js';
import {
  calls,
  parts,
  publishedSkills,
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
  checkpoint,
  durableHooks,
  savedHook,
  toolInputOf,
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
  [false, 0],
  [true, 0],
  [true, 8 * 1024 * 1024 + 1],
] as const)(
  'chunks > 60 KiB batch Hook inputs and still stops > 8 MiB snapshots (matching hook: %s, snapshot bytes: %s)',
  async (matchingHook, snapshotBytes) => {
    const remote = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:1',
      sessionKey: session.authority.sessionHeader.sessionKey,
      writerId: 'test',
    });
    const publish = session.resources.publish.bind(session.resources);
    vi.spyOn(session.resources, 'publish').mockImplementation(
      async (kind, bytes) => {
        await remote.resourceStore.publish(kind, bytes);
        return publish(kind, bytes);
      },
    );
    messageFitsInline.mockImplementation(
      (_type, content) =>
        Buffer.byteLength(JSON.stringify(content)) <= 60 * 1024,
    );
    const pin = {
      catalogId: 'round8',
      catalogRevision: 1,
      definitionDigest: 'a'.repeat(64),
    };
    const control = vi.fn<HostedWorkspaceBroker['hookControl']>(
      async (operation) => ({
        operationId: operation.operationId,
        state: 'settled',
        ...(operation.kind === 'hook-catalog'
          ? {
              catalog: {
                ...pin,
                hooks: matchingHook
                  ? [
                      {
                        hookId: 'batch',
                        eventName: HookEventName.PostToolBatch,
                        sequential: false,
                        async: false,
                        onceKey: null,
                        failClosed: true,
                        config: {
                          type: snapshotBytes
                            ? ('function' as const)
                            : ('command' as const),
                        },
                      },
                    ]
                  : [],
              },
            }
          : { result: { success: true, outcome: 'success', duration: 0 } }),
      }),
    );
    const hookBroker = {
      ...broker,
      runtimeSessionId: 'prompt',
      runtime: {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      },
      hookControl: control,
    } as unknown as HostedWorkspaceBroker;
    const createHooks = () => {
      const hooks = new HostedHookSession(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        pin,
        hookBroker,
      );
      if (snapshotBytes)
        hooks.setMessagesProvider(() => [{ text: 'x'.repeat(snapshotBytes) }]);
      return hooks;
    };
    const batchCalls = snapshotBytes
      ? calls
      : Array.from({ length: 19 }, (_, index) => ({
          ...calls[index % calls.length],
          callId: `call-${index + 1}`,
        }));
    const batchParts: Part[] = batchCalls.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    }));
    broker.execute.mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'x'.repeat(snapshotBytes ? 1024 : 58 * 1024) }],
    });
    turn = createTurn(false, { mode: 'yolo' }, createHooks());
    await turn.execute(
      batchCalls,
      batchParts,
      'model',
      new AbortController().signal,
    );
    const expectStopped = snapshotBytes > 0;
    if (expectStopped) expect(turn.hookStopReason).toContain('60 KiB');
    else expect(turn.hookStopReason).toBeUndefined();
    const saved = await checkpoint();
    const history = await session.sink.project();
    const responses = history
      .filter((r) => r.type === 'tool_result')
      .flatMap((r) => r.message?.parts ?? []);
    const key = session.authority.sessionHeader.sessionKey;
    await turn.close();
    await session.close();
    session = await openManagedSession({
      runtimeBaseDir: root,
      cwd: root,
      transcriptPath: path.join(root, 'transcript.jsonl'),
      sessionId: key.sessionId,
      sessionKey: key,
      version: 'test',
      workerId: 'reopened-worker',
      activationLeaseDurationMs: 60000,
    });
    harness = createManagedHarnessHandle(session);
    await harness.ensureRunnable();
    const publishAfter = session.resources.publish.bind(session.resources);
    vi.spyOn(session.resources, 'publish').mockImplementation(
      async (kind, bytes) => {
        await remote.resourceStore.publish(kind, bytes);
        return publishAfter(kind, bytes);
      },
    );
    const restored = createTurn(false, { mode: 'yolo' }, createHooks());
    await restored.resumeCommittedResults();
    turn = restored;
    expect(
      await restored.resumeHookResults(
        responses,
        'model',
        new AbortController().signal,
      ),
    ).toEqual(responses);
    if (expectStopped) expect(restored.hookStopReason).toContain('60 KiB');
    else expect(restored.hookStopReason).toBeUndefined();
    expect(saved.tools!.items).toEqual(
      batchCalls.map(() =>
        expect.objectContaining({ state: 'settled', consumed: false }),
      ),
    );
    await restored.finish();
    expect((await checkpoint()).continuation.phase).toBe(
      expectStopped ? 'turn_settled' : 'results_ready',
    );
    expect((await checkpoint()).tools!.items).toEqual(saved.tools!.items);
    expect(await session.sink.project()).toEqual(history);
    expect(broker.execute).toHaveBeenCalledTimes(batchCalls.length);
    expect(control.mock.calls.map(([operation]) => operation.kind)).toEqual(
      !expectStopped && matchingHook
        ? ['hook-catalog', 'hook-execute']
        : ['hook-catalog'],
    );
  },
);

it.each([
  {
    name: 'deny',
    output: {
      hookSpecificOutput: { permissionDecision: 'deny', updatedInput: editC },
    },
  },
  {
    name: 'block',
    output: {
      decision: 'block',
      hookSpecificOutput: { permissionDecision: 'ask', updatedInput: editC },
    },
  },
  {
    name: 'stop',
    output: { continue: false, hookSpecificOutput: { updatedInput: editC } },
  },
])(
  'refuses a PreToolUse $name with a replacement before PermissionRequest and reports the model input',
  async ({ output }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PermissionRequest]: permitB,
      [HookEventName.PreToolUse]: () => output,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(false, { mode: 'default' }, create());
    const signal = new AbortController().signal;
    const responses = await turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBeTruthy();
    expect(seen.map(({ event }) => event)).toEqual([
      HookEventName.PreToolUse,
      HookEventName.PostToolBatch,
    ]);
    expect(seen[0].input['tool_input']).toEqual(editA);
    expect(reportedInputs(seen[1])).toEqual([editA]);
    expect(actionIds()).toEqual([]);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const occurrence = `prompt:${calls[1].callId}`;
    const pre = await savedHook(HookEventName.PreToolUse, occurrence);
    expect(pre.plan['toolInputOrder']).toBe(HOSTED_TOOL_INPUT_ORDER);
    expect(pre.result).toMatchObject({
      output: { hookSpecificOutput: { updatedInput: editC } },
    });
    expect(
      session.authority.extensionRecord(
        'hook_execution',
        hostedHookOccurrenceId(HookEventName.PermissionRequest, occurrence),
      ),
    ).toBeUndefined();
    const history = await session.sink.project();
    await expect(
      createTurn(false, { mode: 'default' }, create()).resumeHookResults(
        responses,
        'model',
        signal,
      ),
    ).resolves.toEqual(responses);
    expect(seen).toHaveLength(2);
    expect(await session.sink.project()).toEqual(history);
    expect(await savedHook(HookEventName.PreToolUse, occurrence)).toEqual(pre);
  },
);

it.each([null, 'text', ['x'], 0, false])(
  'ignores a PreToolUse replacement that is not an object (%j) and runs what PermissionRequest allowed',
  async (updatedInput) => {
    const { create, seen } = durableHooks({
      [HookEventName.PermissionRequest]: permitB,
      [HookEventName.PreToolUse]: () => ({
        hookSpecificOutput: { updatedInput },
      }),
      [HookEventName.PostToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(false, { mode: 'default' }, create());
    await turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    expect(broker.execute).toHaveBeenCalledOnce();
    expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(editB);
    expect(seen.map(({ event }) => event)).toEqual([
      HookEventName.PreToolUse,
      HookEventName.PermissionRequest,
      HookEventName.PostToolUse,
      HookEventName.PostToolBatch,
    ]);
    expect(seen[1].input['tool_input']).toEqual(editA);
    expect(seen[2].input['tool_input']).toEqual(editB);
    expect(reportedInputs(seen[3])).toEqual([editB]);
    expect(actionIds()).toEqual([]);
  },
);

it('reports each call of a batch with the input its PreToolUse decision left', async () => {
  const replaced = { ...editA, new_string: 'replaced' };
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: (input) => ({
      hookSpecificOutput:
        input['tool_use_id'] === calls[0].callId
          ? {
              permissionDecision: 'deny',
              updatedInput: { file_path: 'denied.txt' },
            }
          : { updatedInput: replaced },
    }),
    [HookEventName.PostToolUse]: () => undefined,
    [HookEventName.PostToolBatch]: () => undefined,
  });
  turn = createTurn(false, { mode: 'yolo' }, create());
  const responses = await turn.execute(
    calls,
    parts,
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toBeTruthy();
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toMatchObject(
    replaced,
  );
  expect(
    seen
      .filter(({ event }) => event === HookEventName.PostToolUse)
      .map(({ input }) => input['tool_input']),
  ).toEqual([replaced]);
  expect(
    reportedInputs(
      seen.find(({ event }) => event === HookEventName.PostToolBatch),
    ),
  ).toEqual([calls[0].args, replaced]);
});

it('reports the Skill a PreToolUse ask left in place, never the replacement it asked about', async () => {
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: () => ({
      hookSpecificOutput: {
        permissionDecision: 'ask',
        updatedInput: { skill: 'testing' },
      },
    }),
    [HookEventName.PostToolBatch]: () => undefined,
  });
  turn = createTurn(false, { mode: 'default' }, create(), publishedSkills());
  const call = { ...calls[0], name: 'skill', args: { skill: 'review' } };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toBe(
    HOSTED_SKILL_APPROVAL_REFUSAL,
  );
  expect(seen.map(({ event }) => event)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PostToolBatch,
  ]);
  expect(reportedInputs(seen[1])).toEqual([call.args]);
});

it('reads an oversized PreToolUse input the earlier order saved back through its PermissionRequest record', async () => {
  const { create, seen } = durableHooks(
    {
      [HookEventName.PermissionRequest]: permitB,
      [HookEventName.PreToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    },
    HookEventName.PreToolUse,
  );
  const hooks = create();
  const signal = new AbortController().signal;
  const occurrence = `prompt:${calls[1].callId}`;
  await commit('assistant', [parts[1]], 'model');
  // The earlier order: PermissionRequest on A, then PreToolUse on its B.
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
  const refusal = await hooks.fire(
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
    refusal!.reason!,
  );
  await commit('tool_result', refused, 'model');
  const { plan } = await savedHook(HookEventName.PreToolUse, occurrence);
  expect(plan['refusedInputDigest']).toEqual(expect.any(String));
  expect(plan['input']).not.toHaveProperty('tool_input');
  expect(plan).not.toHaveProperty('toolInputOrder');
  expect(
    await createTurn(false, { mode: 'default' }, create()).resumeHookResults(
      refused,
      'model',
      signal,
    ),
  ).toEqual(refused);
  expect(seen.map(({ event }) => event)).toEqual([
    HookEventName.PermissionRequest,
    HookEventName.PostToolBatch,
  ]);
  expect(reportedInputs(seen[1])).toEqual([editB]);
  expect(broker.execute).not.toHaveBeenCalled();
});

it('proves an oversized PreToolUse plan against the model input and refuses before PermissionRequest', async () => {
  const { create, seen } = durableHooks(
    {
      [HookEventName.PermissionRequest]: permitB,
      [HookEventName.PreToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    },
    HookEventName.PreToolUse,
  );
  turn = createTurn(false, { mode: 'default' }, create());
  const signal = new AbortController().signal;
  const responses = await turn.execute([calls[1]], [parts[1]], 'model', signal);
  expect(responses[0].functionResponse?.response?.['error']).toContain(
    '60 KiB',
  );
  expect(seen.map(({ event }) => event)).toEqual([HookEventName.PostToolBatch]);
  expect(reportedInputs(seen[0])).toEqual([editA]);
  const occurrence = `prompt:${calls[1].callId}`;
  const { plan } = await savedHook(HookEventName.PreToolUse, occurrence);
  expect(plan).toMatchObject({
    toolInputOrder: HOSTED_TOOL_INPUT_ORDER,
    refusedInputDigest: expect.any(String),
  });
  expect(plan['input']).not.toHaveProperty('tool_input');
  expect(
    session.authority.extensionRecord(
      'hook_execution',
      hostedHookOccurrenceId(HookEventName.PermissionRequest, occurrence),
    ),
  ).toBeUndefined();
  expect(actionIds()).toEqual([]);
  expect(broker.prepare).not.toHaveBeenCalled();
  const history = await session.sink.project();
  expect(
    await createTurn(false, { mode: 'default' }, create()).resumeHookResults(
      responses,
      'model',
      signal,
    ),
  ).toEqual(responses);
  expect(seen).toHaveLength(1);
  expect(await session.sink.project()).toEqual(history);
});

it('persists live Hook approval as v3 without a continuation and replays completed results', async () => {
  let mode: HostedApprovalMode = 'default';
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(editB),
    [HookEventName.PermissionRequest]: () => undefined,
    [HookEventName.PostToolUse]: () => undefined,
    [HookEventName.PostToolBatch]: () => undefined,
  });
  const approval = {
    mode: 'default' as const,
    readSettings: async () => ({ mode, timeoutMs: 60_000 }),
  };
  turn = createTurn(false, approval, create());
  const controller = new AbortController();
  const { signal } = controller;
  const running = turn.execute([calls[1]], [parts[1]], 'model', signal);
  const settled = running.catch(() => undefined);
  try {
    const requestId = await requested();
    const options = await readHostedActionOptions(
      session,
      session.authority.action(requestId)!,
    );
    expect(options).toMatchObject({
      v: 3,
      toolName: calls[1].name,
      inputRef: { kind: 'managed-tool-input' },
    });
    expect(options).not.toHaveProperty('continuationRef');
    mode = 'yolo';
    const responses = await running;
    expect(session.authority.action(requestId)?.state).toBe('decided');
    expect(broker.execute).toHaveBeenCalledOnce();
    expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(editB);
    expect(
      seen.find(({ event }) => event === HookEventName.PreToolUse)?.input,
    ).toMatchObject({ permission_mode: 'default' });
    expect(
      seen.find(({ event }) => event === HookEventName.PostToolUse)?.input,
    ).toMatchObject({ permission_mode: 'yolo' });
    const history = await session.sink.project();
    await expect(
      createTurn(false, approval, create()).resumeHookResults(
        responses,
        'model',
        signal,
      ),
    ).resolves.toEqual(responses);
    expect(seen).toHaveLength(4);
    expect(await session.sink.project()).toEqual(history);
    expect(broker.execute).toHaveBeenCalledOnce();
  } finally {
    controller.abort();
    await settled;
  }
});

it('preserves each durable Hook mode when the live selection changes within a batch', async () => {
  let mode: HostedApprovalMode = 'default';
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: () => {
      mode = 'auto-edit';
      return undefined;
    },
    [HookEventName.PostToolUse]: () => undefined,
    [HookEventName.PostToolBatch]: () => undefined,
  });
  const approval = {
    mode: 'default' as const,
    readSettings: async () => ({ mode, timeoutMs: 60_000 }),
  };
  turn = createTurn(false, approval, create());
  const signal = new AbortController().signal;
  const responses = await turn.execute(calls, parts, 'model', signal);
  expect(
    seen
      .filter(({ event }) => event === HookEventName.PreToolUse)
      .map(({ input }) => input['permission_mode']),
  ).toEqual(['default', 'auto-edit']);
  expect(broker.execute).toHaveBeenCalledTimes(2);
  const count = seen.length;
  mode = 'yolo';
  await expect(
    createTurn(false, approval, create()).resumeHookResults(
      responses,
      'model',
      signal,
    ),
  ).resolves.toEqual(responses);
  expect(seen).toHaveLength(count);
  expect(broker.execute).toHaveBeenCalledTimes(2);
});

it('proves a digest-only Hook refusal after the live approval mode changes', async () => {
  let mode: HostedApprovalMode = 'default';
  const { create, seen } = durableHooks(
    {
      [HookEventName.PreToolUse]: replaceWith(editB),
      [HookEventName.PostToolBatch]: () => undefined,
    },
    HookEventName.PreToolUse,
  );
  const hooks = create();
  const fire = hooks.fire.bind(hooks);
  vi.spyOn(hooks, 'fire').mockImplementation(async (...args) => {
    const output = await fire(...args);
    if (args[0] === HookEventName.PreToolUse) mode = 'yolo';
    return output;
  });
  const approval = {
    mode: 'default' as const,
    readSettings: async () => ({ mode, timeoutMs: 60_000 }),
  };
  turn = createTurn(false, approval, hooks);
  const signal = new AbortController().signal;
  const responses = await turn.execute([calls[1]], [parts[1]], 'model', signal);
  expect(responses[0].functionResponse?.response?.['error']).toBeTruthy();
  expect(
    (await savedHook(HookEventName.PreToolUse, `prompt:${calls[1].callId}`))
      .plan,
  ).toHaveProperty('refusedInputDigest');
  expect(broker.execute).not.toHaveBeenCalled();
  await expect(
    createTurn(false, approval, create()).resumeHookResults(
      responses,
      'model',
      signal,
    ),
  ).resolves.toEqual(responses);
  expect(seen).toHaveLength(1);
});

it('runs what a PermissionRequest allow replaced on the input PreToolUse left, without asking', async () => {
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(editB),
    [HookEventName.PermissionRequest]: allowWith(editC),
    [HookEventName.PostToolUse]: () => undefined,
    [HookEventName.PostToolBatch]: () => undefined,
  });
  turn = createTurn(false, { mode: 'default' }, create());
  const signal = new AbortController().signal;
  const responses = await turn.execute([calls[1]], [parts[1]], 'model', signal);
  expect(hookInputs(seen)).toEqual([
    [HookEventName.PreToolUse, editA],
    [HookEventName.PermissionRequest, editB],
    [HookEventName.PostToolUse, editC],
    [HookEventName.PostToolBatch, editC],
  ]);
  expect(actionIds()).toEqual([]);
  expect(broker.execute).toHaveBeenCalledOnce();
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(editC);
  const intent = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .find((event) => event.kind === 'tool.intent')!;
  expect(
    await toolInputOf(
      intent.payload['argsRef'] as unknown as ManagedSessionDurableRef,
    ),
  ).toEqual(editC);
  // Each saved plan names the order and proves the input its Hook ran on.
  const occurrence = `prompt:${calls[1].callId}`;
  for (const [event, input] of [
    [HookEventName.PreToolUse, editA],
    [HookEventName.PermissionRequest, editB],
  ] as const)
    expect((await savedHook(event, occurrence)).plan).toMatchObject({
      toolInputOrder: HOSTED_TOOL_INPUT_ORDER,
      input: { tool_input: input },
    });
  const history = await session.sink.project();
  for (const attempt of [1, 2])
    expect(
      await createTurn(false, { mode: 'default' }, create()).resumeHookResults(
        responses,
        'model',
        signal,
      ),
      `attempt ${attempt}`,
    ).toEqual(responses);
  expect(seen).toHaveLength(4);
  expect(await session.sink.project()).toEqual(history);
  expect(broker.execute).toHaveBeenCalledOnce();
});

it.each(['allow', 'deny', 'expire', 'cancel'] as const)(
  'asks once about the final input a PreToolUse ask still owes after a PermissionRequest allow (%s)',
  async (outcome) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: () => ({
        hookSpecificOutput: {
          hookEventName: HookEventName.PreToolUse,
          permissionDecision: 'ask',
          updatedInput: editB,
        },
      }),
      [HookEventName.PermissionRequest]: allowWith(editC),
      [HookEventName.PostToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(
      false,
      { mode: 'default', timeoutMs: outcome === 'expire' ? 1_000 : 60_000 },
      create(),
    );
    const controller = new AbortController();
    const running = turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      controller.signal,
    );
    if (outcome === 'expire') await running;
    else {
      const approval = await requested();
      expect(broker.prepare).not.toHaveBeenCalled();
      if (outcome === 'cancel') {
        controller.abort(new Error('turn cancelled'));
        await expect(running).rejects.toThrow('turn cancelled');
      } else {
        await resolveHostedAction(session, waiters, approval, answer(outcome));
        await running;
      }
    }
    const [approval, ...others] = actionIds();
    expect(others).toEqual([]);
    expect(session.authority.action(approval)?.state).toBe(
      outcome === 'expire'
        ? 'expired'
        : outcome === 'cancel'
          ? 'cancelled'
          : 'decided',
    );
    const options = JSON.parse(
      (
        await session.resources.read(
          session.authority.action(approval)!.optionsRef!,
        )
      ).toString(),
    );
    expect(await toolInputOf(options.inputRef)).toEqual(editC);
    expect(hookInputs(seen).slice(0, 2)).toEqual([
      [HookEventName.PreToolUse, editA],
      [HookEventName.PermissionRequest, editB],
    ]);
    expect(broker.execute).toHaveBeenCalledTimes(outcome === 'allow' ? 1 : 0);
    if (outcome === 'allow')
      expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(editC);
    else expect(broker.prepare).not.toHaveBeenCalled();
  },
);

it('replaces the whole input with each Hook replacement, never merging fields back', async () => {
  const preInput = { file_path: 'b.txt', new_string: 'from PreToolUse' };
  const permissionInput = { file_path: 'c.txt', old_string: 'x' };
  const { create, seen } = durableHooks({
    [HookEventName.PreToolUse]: replaceWith(preInput),
    [HookEventName.PermissionRequest]: allowWith(permissionInput),
    [HookEventName.PostToolUse]: () => undefined,
    [HookEventName.PostToolBatch]: () => undefined,
  });
  turn = createTurn(false, { mode: 'default' }, create());
  await turn.execute(
    [calls[1]],
    [parts[1]],
    'model',
    new AbortController().signal,
  );
  expect(seen[1].input['tool_input']).toEqual(preInput);
  expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(
    permissionInput,
  );
});

it.each([
  {
    name: 'deny with a replacement',
    output: {
      hookSpecificOutput: {
        decision: { behavior: 'deny', updatedInput: editC },
      },
    },
    refusal: 'PermissionRequest Hook denied the call.',
  },
  {
    name: 'stop with an allowed replacement',
    output: {
      continue: false,
      hookSpecificOutput: {
        decision: { behavior: 'allow', updatedInput: editC },
      },
    },
    refusal: 'PermissionRequest Hook denied the call.',
  },
  {
    name: 'block with an allowed replacement',
    output: {
      decision: 'block',
      hookSpecificOutput: {
        decision: { behavior: 'allow', updatedInput: editC },
      },
    },
    refusal: 'PermissionRequest Hook denied the call.',
  },
  ...[null, 'text', ['x'], 0, false].map((updatedInput) => ({
    name: `allow with updatedInput ${JSON.stringify(updatedInput)}`,
    output: allowWith(updatedInput)(),
    refusal:
      'PermissionRequest Hook allowed the call with an updatedInput that is not a JSON object, so the call did not run.',
  })),
])(
  'refuses a PermissionRequest $name and reports the input PreToolUse left',
  async ({ output, refusal }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: replaceWith(editB),
      [HookEventName.PermissionRequest]: () => output,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(false, { mode: 'default' }, create());
    const signal = new AbortController().signal;
    const responses = await turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBe(refusal);
    expect(hookInputs(seen)).toEqual([
      [HookEventName.PreToolUse, editA],
      [HookEventName.PermissionRequest, editB],
      [HookEventName.PostToolBatch, editB],
    ]);
    expect(actionIds()).toEqual([]);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    const history = await session.sink.project();
    expect(
      await createTurn(false, { mode: 'default' }, create()).resumeHookResults(
        responses,
        'model',
        signal,
      ),
    ).toEqual(responses);
    expect(seen).toHaveLength(3);
    expect(await session.sink.project()).toEqual(history);
  },
);

it.each([
  {
    name: 'without updatedInput',
    output: allowWith(),
    runs: editB,
    asks: false,
  },
  {
    name: 'with no allow and a lone updatedInput',
    output: () => ({
      hookSpecificOutput: {
        hookEventName: HookEventName.PermissionRequest,
        decision: { updatedInput: editC },
      },
    }),
    runs: editB,
    asks: true,
  },
])(
  'runs the input PreToolUse left after a PermissionRequest $name',
  async ({ output, runs, asks }) => {
    const { create, seen } = durableHooks({
      [HookEventName.PreToolUse]: replaceWith(editB),
      [HookEventName.PermissionRequest]: output,
      [HookEventName.PostToolUse]: () => undefined,
      [HookEventName.PostToolBatch]: () => undefined,
    });
    turn = createTurn(false, { mode: 'default' }, create());
    const running = turn.execute(
      [calls[1]],
      [parts[1]],
      'model',
      new AbortController().signal,
    );
    if (asks) {
      const approval = await requested();
      expect(
        await toolInputOf((await checkpoint()).approval!.invocationRef!),
      ).toEqual(runs);
      await resolveHostedAction(session, waiters, approval, answer('allow'));
    }
    await running;
    expect(actionIds()).toHaveLength(asks ? 1 : 0);
    expect(JSON.parse(broker.execute.mock.calls[0][1]).input).toEqual(runs);
    expect(hookInputs(seen).slice(2)).toEqual([
      [HookEventName.PostToolUse, runs],
      [HookEventName.PostToolBatch, runs],
    ]);
  },
);
