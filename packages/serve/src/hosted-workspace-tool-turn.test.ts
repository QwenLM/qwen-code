/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { HostedWorkspaceBrokerRejection } from './hosted-workspace-broker.js';
import type { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
import {
  HOSTED_SKILL_APPROVAL_REFUSAL,
  HOSTED_SKILL_BATCH_REFUSAL,
  HostedSkillCatalog,
} from './hosted-skill-catalog.js';
import { answerResumedTurnCalls } from './hosted-runtime-recovery.js';
import * as hostedPlan from './hosted-plan-mode.js';
import {
  enableManagedExecutionDiagnostics,
  parseManagedExecutionEvidence,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import {
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
  MEASURED_WORKSPACE_CAPABILITY_DIGEST,
} from './managed-workspace-activation.js';
import {
  calls,
  parts,
  publishedSkills,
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
const { createTurn, actionIds, hookSession } =
  setupHostedWorkspaceToolTurnFixture(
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

it.each(['none', 'public', 'member'] as const)(
  'loads a published static Skill durably without Runtime execution or approval (Plan: %s)',
  async (planMode) => {
    if (planMode === 'public')
      vi.spyOn(hostedPlan, 'hostedPublicPlanActive').mockResolvedValue(true);
    const skills = publishedSkills();
    turn = createTurn(false, { mode: 'default' }, undefined, skills, planMode);
    const call = { ...calls[0], name: 'skill', args: { skill: 'review' } };
    const original: Part[] = [
      { functionCall: { id: call.callId, name: call.name, args: call.args } },
    ];
    expect(
      await turn.declarations(new AbortController().signal),
    ).toContainEqual(skills.declaration());
    if (planMode === 'public')
      expect(await turn.declarations(new AbortController().signal)).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'write_file' }),
        ]),
      );
    const responses = await turn.execute(
      [call],
      original,
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['output']).toBe(
      skills.response(call.args),
    );
    const history = await session.sink.project();
    expect(history.map((entry) => entry.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(history[1].message?.parts).toEqual(
      JSON.parse(JSON.stringify(responses)),
    );
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    expect(
      session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .some((event) => event.kind === 'action.changed'),
    ).toBe(false);
    await turn.finish();
    const reloaded = createTurn(false, undefined, undefined, skills);
    await reloaded.resumeCommittedResults(new AbortController().signal);
    expect(broker.acquire).not.toHaveBeenCalled();
  },
);

it('persists the model-facing Skill batch budget so replay cannot restore discarded text', async () => {
  await enableManagedExecutionDiagnostics(session);
  const body = 'FIRST_MARKER' + 'x'.repeat(400 * 1024) + 'LAST_MARKER';
  const skills = new HostedSkillCatalog([
    { name: 'first', description: 'First', body, model_invocable: false },
    { name: 'second', description: 'Second', body, model_invocable: false },
  ]);
  turn = createTurn(false, undefined, undefined, skills);
  turn.setToolOutputBudget(200000);
  const batch = ['first', 'second'].map((name, index) => ({
    ...calls[index]!,
    name: 'skill',
    args: { skill: name },
    isClientInitiated: true,
  }));
  const parts: Part[] = batch.map((call) => ({
    functionCall: { id: call.callId, name: call.name, args: call.args },
  }));
  const result = await turn.execute(
    batch,
    parts,
    'model',
    new AbortController().signal,
  );
  const outputs = result.map((part) =>
    String(part.functionResponse?.response?.['output'] ?? ''),
  );
  expect(
    outputs.reduce((total, text) => total + text.length, 0),
  ).toBeLessThanOrEqual(200000);
  for (const text of outputs) expect(text).toContain('Tool output truncated.');
  const saved = (await session.sink.project())
    .filter((entry) => entry.type === 'tool_result')
    .flatMap((entry) => entry.message?.parts ?? []);
  expect(JSON.parse(JSON.stringify(saved))).toEqual(
    JSON.parse(JSON.stringify(result)),
  );
  expect(skills.response({ skill: 'first' })).toContain(body);
  const evidence = await Promise.all(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter(
        (event) =>
          event.kind === 'message.committed' &&
          event.payload['role'] === 'tool_result',
      )
      .map(async (event) =>
        parseManagedExecutionEvidence(
          await session.resources.read(
            assertManagedSessionDurableRef(
              event.payload['diagnosticsRef'],
              'diagnosticsRef',
            ),
          ),
        ),
      ),
  );
  expect(
    evidence
      .flatMap((value) => value.observations)
      .map((value) => [
        value.execution,
        value.skill?.origin,
        value.skill?.delivery,
      ]),
  ).toEqual([
    ['success', 'user', 'partial'],
    ['success', 'user', 'partial'],
  ]);
});

it.each(['plan', 'member', 'invalid', 'resident'] as const)(
  'records the refusal admission and leaves collateral calls unknown (%s)',
  async (reason) => {
    await enableManagedExecutionDiagnostics(session);
    let batch: ToolCallRequestInfo[] = calls;
    if (reason === 'plan' || reason === 'member') {
      vi.spyOn(hostedPlan, 'hostedPublicPlanActive').mockResolvedValue(true);
      turn = createTurn(
        false,
        { mode: 'auto-edit' },
        undefined,
        undefined,
        reason === 'plan' ? 'public' : 'member',
      );
    } else if (reason === 'invalid') {
      batch = [{ ...calls[0], args: { file_path: 123 } }, calls[1]];
    } else {
      broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
      turn = createTurn();
      batch = [
        calls[0],
        {
          ...calls[1],
          name: 'web_fetch',
          args: { url: 'https://example.com' },
        },
      ];
    }
    const signal = new AbortController().signal;
    await turn.declarations(signal);
    await turn.execute(
      batch,
      batch.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      signal,
    );
    const event = session.authority.lastEventOfKind('message.committed')!;
    const evidence = parseManagedExecutionEvidence(
      await session.resources.read(
        assertManagedSessionDurableRef(
          event.payload['diagnosticsRef'],
          'diagnosticsRef',
        ),
      ),
    );
    expect(evidence.observations.map((value) => value.admission)).toEqual(
      reason === 'invalid' ? ['invalid', 'unknown'] : ['unknown', 'denied'],
    );
    expect(
      evidence.observations.every((value) => value.execution === 'not_started'),
    ).toBe(true);
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it.each(['policy', 'invalid', 'collateral'] as const)(
  'keeps Hook refusal classification when a sibling has invalid Unicode (%s)',
  async (reason) => {
    await enableManagedExecutionDiagnostics(session);
    const fire = vi
      .fn<HostedHookSession['fire']>()
      .mockImplementation(async (event, _occurrence, input) => {
        if (event !== HookEventName.PreToolUse) return undefined;
        if (input['tool_name'] === 'run_shell_command')
          return {
            hookSpecificOutput: {
              hookEventName: event,
              updatedInput: { command: '\ud800' },
            },
          };
        if (reason === 'policy') return { decision: 'block', reason: 'policy' };
        if (reason === 'invalid')
          return {
            hookSpecificOutput: {
              hookEventName: event,
              updatedInput: { file_path: '../outside' },
            },
          };
        return undefined;
      });
    turn = createTurn(true, { mode: 'yolo' }, hookSession(fire));
    const batch: ToolCallRequestInfo[] = [
      calls[0],
      { ...calls[1], name: 'run_shell_command', args: { command: 'pwd' } },
    ];
    await turn.execute(
      batch,
      batch.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    );
    const event = session.authority.lastEventOfKind('message.committed')!;
    const evidence = parseManagedExecutionEvidence(
      await session.resources.read(
        assertManagedSessionDurableRef(
          event.payload['diagnosticsRef'],
          'diagnosticsRef',
        ),
      ),
    );
    expect(evidence.observations.map((value) => value.admission)).toEqual([
      reason === 'policy'
        ? 'denied'
        : reason === 'invalid'
          ? 'invalid'
          : 'unknown',
      'invalid',
    ]);
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it.each([
  [{ cwdRelative: 'x', contextRevision: '1', projectRelative: 'docs' }, 'docs'],
  // An older server answers no project directory.
  [{ cwdRelative: 'docs', contextRevision: '1' }, 'docs'],
  [null, '.'],
])(
  'reads the project directory once per Turn from %j',
  async (context, directory) => {
    broker.readWorkspaceContext.mockResolvedValue(context);
    const signal = new AbortController().signal;
    expect(await turn.projectDirectory(signal)).toBe(directory);
    expect(await turn.projectDirectory(signal)).toBe(directory);
    expect(broker.readWorkspaceContext).toHaveBeenCalledExactlyOnceWith(signal);
  },
);

it.each([
  [{ cwdRelative: 'docs', contextRevision: '7' }, 'docs/file.txt'],
  [null, null],
])(
  'records explicit read diagnostics with execution-time cwd %j',
  async (context, expectedPath) => {
    await enableManagedExecutionDiagnostics(session);
    broker.readWorkspaceContext.mockResolvedValue(context);
    await turn.execute(
      [calls[0]],
      [parts[0]],
      'model',
      new AbortController().signal,
    );
    const event = session.authority.lastEventOfKind('message.committed')!;
    const evidence = parseManagedExecutionEvidence(
      await session.resources.read(
        assertManagedSessionDurableRef(
          event.payload['diagnosticsRef'],
          'diagnosticsRef',
        ),
      ),
    );
    expect(evidence.observations).toEqual([
      expect.objectContaining({
        admission: 'allowed',
        execution: 'success',
        delivery: 'complete',
        toolKind: 'builtin',
        file: expect.objectContaining({
          operation: 'read',
          path: expectedPath,
        }),
      }),
    ]);
    expect(session.authority.lastEventOfKind('tool.receipt')).toBeUndefined();
  },
);

it('persists frozen executor measurements before model result delivery fails', async () => {
  await enableManagedExecutionDiagnostics(session);
  broker.capabilityDigest = MEASURED_WORKSPACE_CAPABILITY_DIGEST;
  broker.toolMeasurements.mockReturnValue({
    resultDigest: 'a'.repeat(64),
    measurements: {
      protocol: 'managed-tool-measurements/1',
      executionDurationMs: 0,
      executionOutcome: 'success',
      file: {
        operation: 'read',
        status: 'measured',
        modelLinesAdded: null,
        modelLinesRemoved: null,
        appliedLinesAdded: null,
        appliedLinesRemoved: null,
      },
    },
  });
  const original = commit;
  commit = async (...args) => {
    if (args[0] === 'tool_result') throw new Error('delivery unavailable');
    return original(...args);
  };
  turn = createTurn();
  await expect(
    turn.execute([calls[0]], [parts[0]], 'model', new AbortController().signal),
  ).rejects.toThrow();
  const event = session.authority.lastEventOfKind('tool.measured')!;
  expect(event).toBeDefined();
  const packet = JSON.parse(
    (
      await session.resources.read(
        assertManagedSessionDurableRef(
          event.payload['measurementsRef'],
          'measurement',
        ),
      )
    ).toString(),
  );
  expect(packet.measurements).toMatchObject({
    executionDurationMs: 0,
    executionOutcome: 'success',
    file: { operation: 'read' },
  });
  expect(broker.releaseToolMeasurements).toHaveBeenCalledWith(
    event.payload['executionCallId'],
  );
  expect(
    session.authority.committedReceipt(
      String(event.payload['executionCallId']),
    ),
  ).toBeUndefined();
});

it('refuses a mixed Skill and Workspace batch before approval Hooks or tool dispatch', async () => {
  const fire = vi.fn<HostedHookSession['fire']>().mockResolvedValue(undefined);
  turn = createTurn(
    false,
    { mode: 'default' },
    hookSession(fire),
    publishedSkills(),
  );
  const batch = [
    { ...calls[0], name: 'skill', args: { skill: 'review' } },
    {
      ...calls[1],
      name: 'write_file',
      args: { file_path: 'output.txt', content: 'must not write' },
    },
  ];
  const responses = await turn.execute(
    batch,
    batch.map((call) => ({
      functionCall: { id: call.callId, name: call.name, args: call.args },
    })),
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['error']).toBe(
    HOSTED_SKILL_BATCH_REFUSAL,
  );
  expect(responses[1].functionResponse?.response?.['error']).toContain(
    'not executed',
  );
  expect(actionIds()).toEqual([]);
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect(fire.mock.calls.map(([event]) => event)).toEqual([
    HookEventName.PostToolBatch,
  ]);
  expect(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .some((event) => event.kind === 'hosted.batch.planned'),
  ).toBe(false);
});

it.each([{ skill: 'unknown' }, { skill: 'review', args: '--post' }])(
  'persists a correctable Skill refusal without executing anything: %j',
  async (args) => {
    turn = createTurn(false, undefined, undefined, publishedSkills());
    const call = { ...calls[0], name: 'skill', args };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args } }],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBeTypeOf(
      'string',
    );
    expect((await session.sink.project()).map((entry) => entry.type)).toEqual([
      'assistant',
      'tool_result',
    ]);
    expect(broker.acquire).not.toHaveBeenCalled();
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it.each([0, 1])(
  'recovers a large manual Skill batch after %i results committed within its original budget',
  async (committedResults) => {
    const body = 'BEGIN_SKILL' + 'x'.repeat(400 * 1024) + 'END_SKILL';
    const skills = new HostedSkillCatalog(
      ['first', 'second'].map((name) => ({
        name,
        description: name,
        body,
        model_invocable: false,
      })),
    );
    const originalCommit = commit;
    let resultCount = 0;
    commit = async (...args) => {
      if (args[0] === 'tool_result' && resultCount++ === committedResults)
        throw new Error('Store response lost');
      return originalCommit(...args);
    };
    turn = createTurn(false, undefined, undefined, skills);
    const batch = ['first', 'second'].map((name, index) => ({
      ...calls[index]!,
      name: 'skill',
      args: { skill: name },
      isClientInitiated: true,
    }));
    await expect(
      turn.execute(
        batch,
        batch.map((call) => ({
          functionCall: { id: call.callId, name: call.name, args: call.args },
        })),
        'model',
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    const recovery = {
      session,
      sessionId: session.authority.sessionHeader.sessionKey.sessionId,
      cwd: root,
      promptId: 'prompt',
      skills,
    };
    expect(await answerResumedTurnCalls(recovery)).toBe(2 - committedResults);
    expect(await answerResumedTurnCalls(recovery)).toBe(0);
    const saved = (await session.sink.project())
      .filter((entry) => entry.type === 'tool_result')
      .flatMap((entry) => entry.message?.parts ?? []);
    const outputs = saved.map((part) =>
      String(part.functionResponse?.response?.['output'] ?? ''),
    );
    expect(outputs).toHaveLength(2);
    expect(
      outputs.reduce((total, text) => total + text.length, 0),
    ).toBeLessThanOrEqual(200000);
    for (const text of outputs) {
      expect(text).toContain('Tool output truncated.');
      expect(text).toContain('BEGIN_SKILL');
      expect(text).toContain('END_SKILL');
    }
    expect(skills.response({ skill: 'first' })).toContain(body);
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it.each([
  { model_invocable: false, isClientInitiated: false },
  { user_invocable: false, isClientInitiated: true },
])(
  'preserves invocation restrictions and the whole-batch refusal on recovery: %j',
  async (flags) => {
    const { isClientInitiated, ...restrictions } = flags;
    const skills = new HostedSkillCatalog([
      {
        name: 'restricted',
        description: 'Restricted',
        body: 'MUST_NOT_LOAD',
        ...restrictions,
      },
      { name: 'ordinary', description: 'Ordinary', body: 'ALSO_MUST_NOT_LOAD' },
    ]);
    const originalCommit = commit;
    commit = async (...args) => {
      if (args[0] === 'tool_result') throw new Error('Store refusal lost');
      return originalCommit(...args);
    };
    turn = createTurn(false, undefined, undefined, skills);
    const batch = ['restricted', 'ordinary'].map((name, index) => ({
      ...calls[index]!,
      name: 'skill',
      args: { skill: name },
      isClientInitiated,
    }));
    await expect(
      turn.execute(
        batch,
        batch.map((call) => ({
          functionCall: { id: call.callId, name: call.name, args: call.args },
        })),
        'model',
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
    expect(
      await answerResumedTurnCalls({
        session,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        cwd: root,
        promptId: 'prompt',
        skills,
      }),
    ).toBe(2);
    const results = (await session.sink.project())
      .filter((record) => record.type === 'tool_result')
      .flatMap((record) => record.message?.parts ?? []);
    expect(results).toHaveLength(2);
    for (const part of results)
      expect(part.functionResponse?.response?.['error']).toBeTypeOf('string');
    expect(JSON.stringify(results)).not.toContain('MUST_NOT_LOAD');
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it('recovers the original Skill body after the assistant commits but its result does not', async () => {
  await enableManagedExecutionDiagnostics(session);
  const skills = publishedSkills();
  const originalCommit = commit;
  commit = async (...args) => {
    if (args[0] === 'tool_result') throw new Error('Store response lost');
    return originalCommit(...args);
  };
  turn = createTurn(false, undefined, undefined, skills);
  const call = { ...calls[0], name: 'skill', args: { skill: 'review' } };
  await expect(
    turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect((await session.sink.project()).map((entry) => entry.type)).toEqual([
    'assistant',
  ]);
  const recovery = {
    session,
    sessionId: session.authority.sessionHeader.sessionKey.sessionId,
    cwd: root,
    promptId: 'prompt',
    skills,
  };
  expect(await answerResumedTurnCalls(recovery)).toBe(1);
  expect(await answerResumedTurnCalls(recovery)).toBe(0);
  const history = await session.sink.project();
  expect(history).toHaveLength(2);
  expect(history[1].message?.parts?.[0].functionResponse).toMatchObject({
    id: call.callId,
    name: 'skill',
    response: { output: skills.response(call.args) },
  });
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  const event = session.authority.lastEventOfKind('message.committed')!;
  const evidence = parseManagedExecutionEvidence(
    await session.resources.read(
      assertManagedSessionDurableRef(
        event.payload['diagnosticsRef'],
        'diagnosticsRef',
      ),
    ),
  );
  expect(evidence.observations[0]).toMatchObject({
    execution: 'success',
    skill: {
      resourceKind: 'skill',
      name: 'review',
      origin: 'model',
      delivery: 'complete',
    },
  });
  expect(evidence.observations[0].skill?.pin).toMatch(/^[0-9a-f]{64}$/);
});

it('preserves a mixed-batch Skill refusal when its result was not committed', async () => {
  const skills = publishedSkills();
  const originalCommit = commit;
  commit = async (...args) => {
    if (args[0] === 'tool_result') throw new Error('Store refusal lost');
    return originalCommit(...args);
  };
  turn = createTurn(false, { mode: 'default' }, undefined, skills);
  const batch = [
    { ...calls[0], name: 'skill', args: { skill: 'review' } },
    calls[1],
  ];
  await expect(
    turn.execute(
      batch,
      batch.map((call) => ({
        functionCall: { id: call.callId, name: call.name, args: call.args },
      })),
      'model',
      new AbortController().signal,
    ),
  ).rejects.toBeInstanceOf(HostedToolRecoveryRequiredError);
  expect((await session.sink.project()).map((entry) => entry.type)).toEqual([
    'assistant',
  ]);
  const recovery = {
    session,
    sessionId: session.authority.sessionHeader.sessionKey.sessionId,
    cwd: root,
    promptId: 'prompt',
    skills,
  };
  expect(await answerResumedTurnCalls(recovery)).toBe(1);
  expect(await answerResumedTurnCalls(recovery)).toBe(0);
  const history = await session.sink.project();
  expect(history).toHaveLength(2);
  expect(history[1].message?.parts?.[0].functionResponse).toMatchObject({
    id: batch[0].callId,
    name: 'skill',
    response: { error: HOSTED_SKILL_BATCH_REFUSAL },
  });
  expect(JSON.stringify(history[1])).not.toContain(
    'Consult scripts/review.js before reviewing.',
  );
  expect(actionIds()).toEqual([]);
  expect(broker.acquire).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

it.each(['deny', 'ask'] as const)(
  'preserves a PreToolUse %s for a static Skill without creating an Action',
  async (permissionDecision) => {
    const fire = vi.fn<HostedHookSession['fire']>(async (event) =>
      event === HookEventName.PreToolUse
        ? {
            hookSpecificOutput: {
              hookEventName: event,
              permissionDecision,
              permissionDecisionReason: 'Skill policy refused the load.',
            },
          }
        : undefined,
    );
    turn = createTurn(
      false,
      { mode: 'default' },
      hookSession(fire),
      publishedSkills(),
    );
    const call = { ...calls[0], name: 'skill', args: { skill: 'review' } };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toBe(
      permissionDecision === 'ask'
        ? HOSTED_SKILL_APPROVAL_REFUSAL
        : 'Skill policy refused the load.',
    );
    expect(fire.mock.calls.map(([event]) => event)).toEqual([
      HookEventName.PreToolUse,
      HookEventName.PostToolBatch,
    ]);
    expect(actionIds()).toEqual([]);
    expect(broker.prepare).not.toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it('loads the Skill selected by PreToolUse updatedInput without a new approval', async () => {
  const skills = new HostedSkillCatalog([
    {
      name: 'review',
      description: 'Review code.',
      body: 'Original review body.',
    },
    {
      name: 'testing',
      description: 'Test code.',
      body: 'Replacement test body.',
    },
  ]);
  const fire = vi.fn<HostedHookSession['fire']>(async (event) =>
    event === HookEventName.PreToolUse
      ? {
          hookSpecificOutput: {
            hookEventName: event,
            updatedInput: { skill: 'testing' },
          },
        }
      : undefined,
  );
  turn = createTurn(false, { mode: 'default' }, hookSession(fire), skills);
  const call = { ...calls[0], name: 'skill', args: { skill: 'review' } };
  const responses = await turn.execute(
    [call],
    [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
    'model',
    new AbortController().signal,
  );
  expect(responses[0].functionResponse?.response?.['output']).toBe(
    skills.response({ skill: 'testing' }),
  );
  expect(fire.mock.calls.map(([event]) => event)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PostToolUse,
    HookEventName.PostToolBatch,
  ]);
  expect(actionIds()).toEqual([]);
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
});

it.each([{ disabled: ['review'] }, { disabled: ['review', 'testing'] }])(
  'answers a call of a disabled Skill and goes on: $disabled',
  async ({ disabled }) => {
    const skills = new HostedSkillCatalog(
      ['review', 'testing'].map((name) => ({
        name,
        description: name,
        body: `${name} body`,
      })),
    ).without(disabled);
    turn = createTurn(false, { mode: 'default' }, undefined, skills);
    const call = { ...calls[0], name: 'skill', args: { skill: 'review' } };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    expect(responses[0].functionResponse?.response?.['error']).toContain(
      'Skill "review" is disabled for this Turn.',
    );
    expect(actionIds()).toEqual([]);
    expect(broker.execute).not.toHaveBeenCalled();
  },
);

it('commits the whole batch before the first dispatch and each receipt before resolving it', async () => {
  const original = harness.resolveAwaitRuntime.bind(harness);
  vi.spyOn(harness, 'resolveAwaitRuntime').mockImplementation(
    async (id, ref) => {
      expect((await session.sink.project()).at(-1)?.type).toBe('tool_result');
      expect(
        JSON.parse((await session.resources.read(ref)).toString())
          .executionCallId,
      ).toBe(id);
      return original(id, ref);
    },
  );
  broker.execute.mockImplementation(async () => {
    const authorization = await session.authority.harnessRunAuthorization();
    expect(authorization.status).toBe('runnable');
    if (authorization.status !== 'runnable') throw new Error('No checkpoint');
    expect(authorization.checkpoint.identity).toMatchObject({
      turnId: 'prompt',
      promptId: 'prompt',
    });
    expect(authorization.checkpoint.continuation.phase).toBe('await_runtime');
    expect(authorization.checkpoint.tools?.items).toHaveLength(2);
    expect((await session.sink.project())[0]?.message?.parts).toEqual(parts);
    return {
      executionStatus: 'success',
      responseParts: [{ text: 'original result' }],
    };
  });
  const responses = await turn.execute(
    calls,
    parts,
    'model',
    new AbortController().signal,
  );
  expect(responses.map((part) => part.functionResponse?.id)).toEqual(
    calls.map((call) => call.callId),
  );
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).toHaveBeenCalledOnce();
});

it('settles the turn over a held Runtime and owes it to the close (#13856)', async () => {
  // The broker refuses the routine release with the designed hold: a live
  // background run keeps its Runtime, the turn settles clean, and the
  // Session's close owes the drain.
  broker.release.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_held'),
  );
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await expect(turn.finish()).resolves.toBeUndefined();
  expect(turn.runtimeHeld).toBe(true);
});

it('keeps a foreground Hook turn out of both detach and ordinary drain obligations', async () => {
  const hooks = hookSession(vi.fn() as unknown as HostedHookSession['fire']);
  turn = createTurn(false, undefined, hooks);
  broker.release.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_held'),
  );
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await turn.finish();
  expect(broker.release).not.toHaveBeenCalled();
  expect(hooks.recordBackgroundShell).not.toHaveBeenCalled();
  expect(turn.runtimeHeld).toBe(false);
});

it('keeps the honesty contract for a busy refusal (#13856)', async () => {
  // The unproven busy refusal keeps its exact old meaning: the turn cannot
  // prove its outcome, so the Session parks — only the held arm is soft.
  broker.release.mockRejectedValueOnce(
    new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
  );
  await turn.execute(calls, parts, 'model', new AbortController().signal);
  await turn.consumeResults();
  await expect(turn.finish()).rejects.toBeInstanceOf(
    HostedToolRecoveryRequiredError,
  );
  expect(turn.runtimeHeld).toBe(false);
});
