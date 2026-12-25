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
import { convertToFunctionErrorResponse } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import { createHttpManagedSessionStores } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  HOSTED_TOOL_INPUT_ORDER,
  HostedHookSession,
  hostedHookOccurrenceId,
} from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { type HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import {
  HostedApprovalWaiters,
  readHostedActionOptions,
  type HostedApprovalMode,
} from './hosted-tool-approval.js';
import {
  HOSTED_SKILL_APPROVAL_REFUSAL,
  HostedSkillCatalog,
} from './hosted-skill-catalog.js';
import {
  calls,
  parts,
  publishedSkills,
  editA,
  editB,
  editC,
  permitB,
  reportedInputs,
  replaceWith,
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
const {
  createTurn,
  actionIds,
  requested,
  checkpoint,
  durableHooks,
  savedHook,
} = useHostedWorkspaceToolTurnFixture(broker, enablement, fixtureAccessors);

it.each([false, true])(
  'loads a > 60 KiB Skill with chunked PostToolUse/PostToolBatch inputs and recovers (matching hook: %s)',
  async (matchingHook) => {
    const remote = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:1',
      sessionKey: session.authority.sessionHeader.sessionKey,
      writerId: 'test',
    });
    const publish = session.resources.publish.bind(session.resources);
    const publishedKinds: string[] = [];
    vi.spyOn(session.resources, 'publish').mockImplementation(
      async (kind, bytes) => {
        publishedKinds.push(kind);
        await remote.resourceStore.publish(kind, bytes);
        return publish(kind, bytes);
      },
    );
    const largeSkillBody = `# Large Skill\n\n${'中文和English混合指令内容。'.repeat(2200)}`;
    expect(Buffer.byteLength(largeSkillBody, 'utf8')).toBeGreaterThan(
      64 * 1024,
    );
    const skills = new HostedSkillCatalog([
      {
        name: 'large-skill',
        description: 'Large skill exceeding 60 KiB.',
        body: largeSkillBody,
      },
    ]);
    const pin = {
      catalogId: 'large-skill-hooks',
      catalogRevision: 1,
      definitionDigest: 'b'.repeat(64),
    };
    const seenExecuteInputs: Array<{
      hookId: string;
      input: Record<string, unknown>;
    }> = [];
    const control = vi.fn<HostedWorkspaceBroker['hookControl']>(
      async (operation) => {
        if (operation.kind === 'hook-execute') {
          seenExecuteInputs.push({
            hookId: operation.hookId,
            input: operation.input as unknown as Record<string, unknown>,
          });
        }
        return {
          operationId: operation.operationId,
          state: 'settled',
          ...(operation.kind === 'hook-catalog'
            ? {
                catalog: {
                  ...pin,
                  hooks: matchingHook
                    ? [
                        {
                          hookId: 'post-use',
                          eventName: HookEventName.PostToolUse,
                          sequential: false,
                          async: false,
                          onceKey: null,
                          failClosed: true,
                          config: { type: 'command' as const },
                        },
                        {
                          hookId: 'post-batch',
                          eventName: HookEventName.PostToolBatch,
                          sequential: false,
                          async: false,
                          onceKey: null,
                          failClosed: true,
                          config: { type: 'command' as const },
                        },
                      ]
                    : [],
                },
              }
            : { result: { success: true, outcome: 'success', duration: 0 } }),
        };
      },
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
    const createHooks = () =>
      new HostedHookSession(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        pin,
        hookBroker,
      );
    const skillCall = {
      ...calls[0],
      name: 'skill',
      args: { skill: 'large-skill' },
    };
    const skillParts = [
      {
        functionCall: {
          id: skillCall.callId,
          name: skillCall.name,
          args: skillCall.args,
        },
      },
    ];
    turn = createTurn(false, { mode: 'yolo' }, createHooks(), skills);
    const responses = await turn.execute(
      [skillCall],
      skillParts,
      'model',
      new AbortController().signal,
    );
    expect(turn.hookStopReason).toBeUndefined();
    expect(responses[0].functionResponse?.response?.['output']).toBe(
      skills.response({ skill: 'large-skill' }),
    );
    expect(publishedKinds).toContain('managed-hook-input-chunks');
    expect(publishedKinds).toContain('managed-hook-input-part');
    if (matchingHook) {
      expect(seenExecuteInputs.map((entry) => entry.hookId)).toEqual([
        'post-use',
        'post-batch',
      ]);
      expect(seenExecuteInputs[0].input['tool_response']).toEqual({
        output: skills.response({ skill: 'large-skill' }),
        llmContent: skills.response({ skill: 'large-skill' }),
        returnDisplay: '',
      });
      expect(
        (
          seenExecuteInputs[1].input['tool_calls'] as Array<
            Record<string, unknown>
          >
        )[0]['tool_response'],
      ).toEqual({
        output: skills.response({ skill: 'large-skill' }),
      });
    } else {
      expect(seenExecuteInputs).toEqual([]);
    }
    const controlCallsBeforeRestore = control.mock.calls.length;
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
    const restored = createTurn(false, { mode: 'yolo' }, createHooks(), skills);
    turn = restored;
    const resumed = await restored.resumeHookResults(
      responses,
      'model',
      new AbortController().signal,
    );
    expect(resumed).toEqual(responses);
    expect(restored.hookStopReason).toBeUndefined();
    expect(control).toHaveBeenCalledTimes(controlCallsBeforeRestore);
  },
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
