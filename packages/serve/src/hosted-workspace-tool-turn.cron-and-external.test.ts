/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { ManagedSessionStoreHttpError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { HostedWorkspaceBrokerRejection } from './hosted-workspace-broker.js';
import {
  HostedWorkspaceToolTurn,
  cronExecutionId,
  cronListDescription,
  cronDeleteDescription,
  cronDeleteIdDescription,
} from './hosted-workspace-tool-turn.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
import { resolveHostedAction } from './hosted-tool-approval.js';
import { HostedLoopSession } from './hosted-loop-session.js';
import { HostedCronSession } from './hosted-cron-session.js';
import * as hostedPlan from './hosted-plan-mode.js';
import {
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CAPABILITY_DIGEST,
} from './managed-workspace-activation.js';
import {
  calls,
  parts,
  answer,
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
const { createTurn, requested } = setupHostedWorkspaceToolTurnFixture(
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

it('cron_list labels distinguish same-cron schedules and cut on code points', async () => {
  const definitions = [
    {
      id: 'asch_ci',
      sessionId: 'session-a',
      cron: '*/5 * * * *',
      timezone: 'UTC',
      goal: 'watch CI on PR 42',
      state: 'active',
      enabled: true,
    },
    {
      id: 'asch_logs',
      sessionId: 'session-a',
      cron: '*/5 * * * *',
      timezone: 'UTC',
      // A CJK goal over the slice bound: the cut must land on a code-point
      // boundary, never mid-sequence (U+FFFD would re-encode over the bound).
      goal: '夜'.repeat(200),
      state: 'active',
      enabled: true,
    },
  ];
  const store = {
    automationsCreate: async () => ({
      automation: definitions[0],
      replayed: false,
    }),
    automationsList: async () => ({
      data: definitions,
      hasMore: false,
      nextCursor: null,
    }),
    automationsRetire: async () => ({
      automation: definitions[0],
      replayed: false,
    }),
  };
  const crons = new HostedCronSession(store, undefined, {
    classify: async () => ({ allowed: true, reason: null }),
  });
  const originalCommit = commit;
  const committed: unknown[] = [];
  commit = async (...args) => {
    if (args[0] === 'tool_result') committed.push(args[1]);
    return originalCommit(...args);
  };
  try {
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile: 'hosted-workspace-shell/4', crons },
    );
    await turn.declarations(new AbortController().signal);
    const call = {
      ...calls[0],
      callId: 'call-cron_list',
      name: 'cron_list',
      args: {},
    };
    const responses = await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: 'cron_list', args: {} } }],
      'model',
      new AbortController().signal,
    );
    const response = responses[0].functionResponse?.response;
    const listed = response?.['definitions'] as Array<Record<string, unknown>>;
    expect(listed[0]!['goal']).toBe('watch CI on PR 42');
    const sliced = listed[1]!['goal'] as string;
    expect(Buffer.byteLength(sliced, 'utf8')).toBeLessThanOrEqual(256);
    expect(sliced).toBe('夜'.repeat(85));
    expect(sliced).not.toContain('\uFFFD');
    // The text line carries the same labels, so "stop the CI watch" has a
    // referent even when two schedules share one cron expression. Read only
    // the rendered text (functionResponse.response.output), not the whole
    // committed parts: the definitions payload also carries id/goal and would
    // satisfy these assertions even if the text template dropped the label.
    const text = committed
      .flatMap(
        (parts) =>
          parts as Array<{
            functionResponse?: { response?: Record<string, unknown> };
          }>,
      )
      .map((part) => part.functionResponse?.response?.['output'])
      .filter((output): output is string => typeof output === 'string')
      .join('\n');
    expect(text).toContain('watch CI on PR 42');
    expect(text).toContain('asch_ci');
    expect(text).toContain('asch_logs');
  } finally {
    commit = originalCommit;
  }
});

it('a gated cron_create on a files-only profile is refused before the classifier', async () => {
  const store = {
    automationsCreate: async () => {
      throw new Error('the store must not be reached');
    },
    automationsList: async () => ({
      data: [],
      hasMore: false,
      nextCursor: null,
    }),
    automationsRetire: async () => {
      throw new Error('unused');
    },
  };
  let classified = 0;
  const crons = new HostedCronSession(store, undefined, {
    classify: async () => {
      classified += 1;
      return { allowed: true, reason: null };
    },
    shellAvailable: false,
    loopWakeupAvailable: false,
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
    undefined,
    { profile: 'hosted-workspace-files/4', crons },
  );
  await turn.declarations(new AbortController().signal);
  const call = {
    ...calls[0],
    callId: 'call-cron_create',
    name: 'cron_create',
    args: {
      cron: '*/5 * * * *',
      prompt: '/loop check',
      recurring: true,
      gate: 'test -f flag.txt',
    },
  };
  const responses = await turn.execute(
    [call],
    [
      {
        functionCall: { id: call.callId, name: 'cron_create', args: call.args },
      },
    ],
    'model',
    new AbortController().signal,
  );
  const response = responses[0].functionResponse?.response;
  expect(response?.['error']).toMatch(/Shell lane/u);
  expect(classified).toBe(0);
});

it('the one-shot refusal names loop_wakeup only where the profile declares it', async () => {
  const store = {
    automationsCreate: async () => {
      throw new Error('the store must not be reached');
    },
    automationsList: async () => ({
      data: [],
      hasMore: false,
      nextCursor: null,
    }),
    automationsRetire: async () => {
      throw new Error('unused');
    },
  };
  for (const [profile, loopWakeupAvailable, names] of [
    ['hosted-workspace-shell/4', true, true],
    ['hosted-workspace-files/4', false, false],
    ['hosted-workspace-team-lead/2', false, false],
  ] as const) {
    const crons = new HostedCronSession(store, undefined, {
      classify: async () => ({ allowed: true, reason: null }),
      loopWakeupAvailable,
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
      undefined,
      { profile, crons },
    );
    const declared = await turn.declarations(new AbortController().signal);
    const declaration = declared.find((tool) => tool.name === 'cron_create');
    expect(declaration?.description?.includes('loop_wakeup')).toBe(names);
    const call = {
      ...calls[0],
      callId: 'call-cron_create',
      name: 'cron_create',
      args: { cron: '*/5 * * * *', prompt: '/loop check', recurring: false },
    };
    const responses = await turn.execute(
      [call],
      [
        {
          functionCall: {
            id: call.callId,
            name: 'cron_create',
            args: call.args,
          },
        },
      ],
      'model',
      new AbortController().signal,
    );
    const error = responses[0].functionResponse?.response?.['error'] as string;
    expect(error).toContain('one-shot schedules are not supported');
    expect(error.includes('loop_wakeup')).toBe(names);
  }
});

it('the cron union declarations name only the creators the profile declares', async () => {
  const store = {
    automationsCreate: async () => {
      throw new Error('unused');
    },
    automationsList: async () => ({
      data: [],
      hasMore: false,
      nextCursor: null,
    }),
    automationsRetire: async () => {
      throw new Error('unused');
    },
  };
  // [profile, hasLoopWakeup, hasCronCreate]: files/4 and team-lead/2 carry the
  // trio without loop_wakeup; shell/3 keeps list/delete without cron_create.
  for (const [profile, hasLoopWakeup, hasCronCreate] of [
    ['hosted-workspace-shell/4', true, true],
    ['hosted-workspace-files/4', false, true],
    ['hosted-workspace-team-lead/2', false, true],
    ['hosted-workspace-shell/3', true, false],
  ] as const) {
    const crons = new HostedCronSession(store, undefined, {
      classify: async () => ({ allowed: true, reason: null }),
      loopWakeupAvailable: hasLoopWakeup,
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
      undefined,
      { profile, crons },
    );
    const declared = await turn.declarations(new AbortController().signal);
    const list = declared.find((tool) => tool.name === 'cron_list');
    const del = declared.find((tool) => tool.name === 'cron_delete');
    expect(list).toBeDefined();
    expect(del).toBeDefined();
    const delId = (
      del!.parametersJsonSchema as {
        properties?: { id?: { description?: string } };
      }
    ).properties?.id?.description;
    // A declaration must never name a tool the Session does not declare:
    // naming one steers the model into a refused call that fails the turn.
    // cron_list names both creators; cron_delete's id names both, while its
    // summary only describes the wakeup concept ("loop wakeup", not the tool).
    expect(list!.description?.includes('loop_wakeup')).toBe(hasLoopWakeup);
    expect(list!.description?.includes('cron_create')).toBe(hasCronCreate);
    expect(del!.description?.includes('loop wakeup')).toBe(hasLoopWakeup);
    expect(del!.description?.includes('cannot be cancelled')).toBe(
      hasLoopWakeup,
    );
    // The summary describes the wakeup concept and never names the tool
    // token, on any profile — the id description carries the creator names.
    expect(del!.description?.includes('loop_wakeup')).toBe(false);
    expect(delId?.includes('loop_wakeup')).toBe(hasLoopWakeup);
    expect(delId?.includes('cron_create')).toBe(hasCronCreate);
    // The handlers are not narrowed by profile: schedules can exist on any
    // profile (the public actor-scoped route creates them without consulting
    // the CLI tool profile), so the schedule half is always described — even
    // on shell/3, which lacks cron_create but can still hold live schedules.
    expect(list!.description).toMatch(/cron schedules/);
    expect(delId).toMatch(/schedule id/);
  }
});

it('the cron description helpers name only the declared creators in every corner', () => {
  // Directly pin the composed helpers across the full boolean space, including
  // the (false, false) corner no current profile produces: a profile added to
  // declaresCronTools() alone must not be handed text naming a tool it lacks.
  for (const hasCronCreate of [false, true]) {
    for (const hasLoopWakeup of [false, true]) {
      const list = cronListDescription(hasCronCreate, hasLoopWakeup);
      const del = cronDeleteDescription(hasLoopWakeup);
      const delId = cronDeleteIdDescription(hasCronCreate, hasLoopWakeup);
      expect(list.includes('cron_create')).toBe(hasCronCreate);
      expect(list.includes('loop_wakeup')).toBe(hasLoopWakeup);
      expect(del.includes('loop wakeup')).toBe(hasLoopWakeup);
      // The cancellation note names "a wakeup", not "loop wakeup", so it
      // needs its own pin — the concept phrase alone misses a leaked note.
      expect(del.includes('cannot be cancelled')).toBe(hasLoopWakeup);
      // The summary never names the tool token, even where wakeups exist;
      // a leak there steers narrow profiles into a refused call.
      expect(del.includes('loop_wakeup')).toBe(false);
      expect(delId.includes('cron_create')).toBe(hasCronCreate);
      expect(delId.includes('loop_wakeup')).toBe(hasLoopWakeup);
      // Schedules are always listable/retirable regardless of profile.
      expect(list).toMatch(/cron schedules/);
      expect(delId).toMatch(/schedule id/);
    }
  }
});

it.each([429, 502, 503])(
  'a cron_create store %s stays re-drivable and commits no tool_result',
  async (status) => {
    const store = {
      automationsCreate: async () => {
        throw new ManagedSessionStoreHttpError(
          status,
          'store_error',
          'store refused',
        );
      },
      automationsList: async () => ({
        data: [],
        hasMore: false,
        nextCursor: null,
      }),
      automationsRetire: async () => {
        throw new Error('unused');
      },
    };
    const crons = new HostedCronSession(store, undefined, {
      classify: async () => ({ allowed: true, reason: null }),
    });
    const originalCommit = commit;
    let toolResultCommits = 0;
    commit = async (...args) => {
      if (args[0] === 'tool_result') toolResultCommits += 1;
      return originalCommit(...args);
    };
    try {
      turn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        undefined,
        undefined,
        undefined,
        { profile: 'hosted-workspace-shell/4', crons },
      );
      await turn.declarations(new AbortController().signal);
      const call = {
        ...calls[0],
        callId: 'call-cron_create',
        name: 'cron_create',
        args: { cron: '*/5 * * * *', prompt: '/loop check', recurring: true },
      };
      // An outcome-unknown store failure propagates as a recovery-blocking
      // (pending) turn error rather than a terminal tool_result: no tool_result
      // is committed, so the re-drive reuses the derived key instead of minting
      // a second schedule.
      await expect(
        turn.execute(
          [call],
          [
            {
              functionCall: {
                id: call.callId,
                name: 'cron_create',
                args: call.args,
              },
            },
          ],
          'model',
          new AbortController().signal,
        ),
      ).rejects.toThrow(/recovery/u);
      expect(toolResultCommits).toBe(0);
    } finally {
      commit = originalCommit;
    }
  },
);

it.each([429, 502, 503])(
  'a cron_list store %s stays re-drivable and commits no tool_result',
  async (status) => {
    const store = {
      automationsCreate: async () => {
        throw new Error('unused');
      },
      automationsList: async () => {
        throw new ManagedSessionStoreHttpError(
          status,
          'store_error',
          'store refused',
        );
      },
      automationsRetire: async () => {
        throw new Error('unused');
      },
    };
    const crons = new HostedCronSession(store, undefined, {
      classify: async () => ({ allowed: true, reason: null }),
    });
    const originalCommit = commit;
    let toolResultCommits = 0;
    commit = async (...args) => {
      if (args[0] === 'tool_result') toolResultCommits += 1;
      return originalCommit(...args);
    };
    try {
      turn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        undefined,
        undefined,
        undefined,
        { profile: 'hosted-workspace-shell/4', crons },
      );
      await turn.declarations(new AbortController().signal);
      const call = {
        ...calls[0],
        callId: 'call-cron_list',
        name: 'cron_list',
        args: {},
      };
      await expect(
        turn.execute(
          [call],
          [{ functionCall: { id: call.callId, name: 'cron_list', args: {} } }],
          'model',
          new AbortController().signal,
        ),
      ).rejects.toThrow(/recovery/u);
      expect(toolResultCommits).toBe(0);
    } finally {
      commit = originalCommit;
    }
  },
);

it.each([429, 502, 503])(
  'a cron_delete store %s stays re-drivable and commits no tool_result',
  async (status) => {
    const store = {
      automationsCreate: async () => {
        throw new Error('unused');
      },
      automationsList: async () => ({
        data: [],
        hasMore: false,
        nextCursor: null,
      }),
      automationsRetire: async () => {
        throw new ManagedSessionStoreHttpError(
          status,
          'store_error',
          'store refused',
        );
      },
    };
    const crons = new HostedCronSession(store, undefined, {
      classify: async () => ({ allowed: true, reason: null }),
    });
    const originalCommit = commit;
    let toolResultCommits = 0;
    commit = async (...args) => {
      if (args[0] === 'tool_result') toolResultCommits += 1;
      return originalCommit(...args);
    };
    try {
      turn = new HostedWorkspaceToolTurn(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        session,
        harness,
        'prompt',
        commit,
        messageFitsInline,
        undefined,
        undefined,
        undefined,
        { profile: 'hosted-workspace-shell/4', crons },
      );
      await turn.declarations(new AbortController().signal);
      const call = {
        ...calls[0],
        callId: 'call-cron_delete',
        name: 'cron_delete',
        args: { id: 'asch_target' },
      };
      await expect(
        turn.execute(
          [call],
          [
            {
              functionCall: {
                id: call.callId,
                name: 'cron_delete',
                args: call.args,
              },
            },
          ],
          'model',
          new AbortController().signal,
        ),
      ).rejects.toThrow(/recovery/u);
      expect(toolResultCommits).toBe(0);
    } finally {
      commit = originalCommit;
    }
  },
);

it('a definitive cron_create store 4xx settles as a terminal tool error', async () => {
  const store = {
    automationsCreate: async () => {
      throw new ManagedSessionStoreHttpError(
        409,
        'automation_count_limit',
        'capacity',
      );
    },
    automationsList: async () => ({
      data: [],
      hasMore: false,
      nextCursor: null,
    }),
    automationsRetire: async () => {
      throw new Error('unused');
    },
  };
  const crons = new HostedCronSession(store, undefined, {
    classify: async () => ({ allowed: true, reason: null }),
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
    undefined,
    { profile: 'hosted-workspace-shell/4', crons },
  );
  await turn.declarations(new AbortController().signal);
  const call = {
    ...calls[0],
    callId: 'call-cron_create',
    name: 'cron_create',
    args: { cron: '*/5 * * * *', prompt: '/loop check', recurring: true },
  };
  const responses = await turn.execute(
    [call],
    [
      {
        functionCall: { id: call.callId, name: 'cron_create', args: call.args },
      },
    ],
    'model',
    new AbortController().signal,
  );
  const response = responses[0].functionResponse?.response;
  expect(response?.['executionStatus']).not.toBe('success');
  // The terminal answer must carry the store's refusal text: an empty
  // tool_result would leave the model without the reason it can act on.
  expect(response?.['error']).toBe('capacity');
});

it('scopes the cron idempotency identity to Session, turn and call', () => {
  // A re-drive of the same call reuses the identity.
  expect(cronExecutionId('session-a', 'turn-1', 'call_qwen_1')).toBe(
    cronExecutionId('session-a', 'turn-1', 'call_qwen_1'),
  );
  // Two Sessions in a tenant sharing a model call id must not collide: the
  // control plane's idempotency scope is tenant + key, not Session + key.
  expect(cronExecutionId('session-a', 'turn-1', 'call_qwen_1')).not.toBe(
    cronExecutionId('session-b', 'turn-1', 'call_qwen_1'),
  );
  // A different turn with the same call id is a different execution.
  expect(cronExecutionId('session-a', 'turn-1', 'call_qwen_1')).not.toBe(
    cronExecutionId('session-a', 'turn-2', 'call_qwen_1'),
  );
  // The derived key stays within the 1-128 printable-ASCII idempotency bound.
  const key = `loop:${cronExecutionId('session-a', 'turn-1', 'call_qwen_1')}:create`;
  expect(key.length).toBeLessThanOrEqual(128);
  expect(key).toMatch(/^loop:[0-9a-f]{64}:create$/u);
});

it('a lone loop_wakeup batch acquires no Runtime mount', async () => {
  const gateKey = 'QWEN_MANAGED_AGENT_LOOP_ENABLED';
  const gateBefore = process.env[gateKey];
  process.env[gateKey] = 'true';
  try {
    const loops = new HostedLoopSession(
      {
        authority: session.authority,
        resources: session.resources,
        sink: session.sink,
      },
      session.authority.sessionHeader.sessionKey,
      { cwd: root, classify: async () => ({ allowed: true, reason: null }) },
    );
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      undefined,
      { profile: 'hosted-workspace-shell/3', loops, wakeKick: () => {} },
    );
    await turn.declarations(new AbortController().signal);
    const call = {
      ...calls[0],
      callId: 'call-lone-loop',
      name: 'loop_wakeup',
      args: { delaySeconds: 60, prompt: '/loop tick' },
    };
    await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    // The arm only appends to the journal; it must not reserve a Runtime or
    // take a mount a child could need.
    expect(broker.acquire).not.toHaveBeenCalled();
  } finally {
    if (gateBefore === undefined) delete process.env[gateKey];
    else process.env[gateKey] = gateBefore;
  }
});

it('an auto-mode arm is classified once by the funnel, not the approval path', async () => {
  const gateKey = 'QWEN_MANAGED_AGENT_LOOP_ENABLED';
  const gateBefore = process.env[gateKey];
  process.env[gateKey] = 'true';
  try {
    const approvalClassifier = vi.fn(
      async (): Promise<
        import('@qwen-code/qwen-code-core/permissions/classifier.js').ClassifierResult
      > => ({
        shouldBlock: false,
        unavailable: false,
        reason: '',
        model: 'classifier',
        stage: 'fast',
        durationMs: 0,
      }),
    );
    const funnelClassify = vi.fn(async () => ({ allowed: true, reason: null }));
    const loops = new HostedLoopSession(
      {
        authority: session.authority,
        resources: session.resources,
        sink: session.sink,
      },
      session.authority.sessionHeader.sessionKey,
      { cwd: root, classify: funnelClassify },
    );
    turn = new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      harness,
      'prompt',
      commit,
      messageFitsInline,
      undefined,
      undefined,
      { settings: { mode: 'auto', timeoutMs: 60_000 }, waiters },
      { profile: 'hosted-workspace-shell/3', loops, wakeKick: () => {} },
    );
    turn.setPermissionClassifier(approvalClassifier);
    await turn.declarations(new AbortController().signal);
    const call = {
      ...calls[0],
      callId: 'call-auto-arm',
      name: 'loop_wakeup',
      args: { delaySeconds: 60, prompt: '/loop tick' },
    };
    await turn.execute(
      [call],
      [{ functionCall: { id: call.callId, name: call.name, args: call.args } }],
      'model',
      new AbortController().signal,
    );
    // The funnel admission review is the single classification; the approval
    // path must not run the generic classifier on the same arm.
    expect(approvalClassifier).not.toHaveBeenCalled();
    expect(funnelClassify).toHaveBeenCalledTimes(1);
  } finally {
    if (gateBefore === undefined) delete process.env[gateKey];
    else process.env[gateKey] = gateBefore;
  }
});

it.each([WORKSPACE_CAPABILITY_DIGEST, RESIDENT_WORKSPACE_CAPABILITY_DIGEST])(
  'uses the existing warm capability after a legacy route 404 (%s)',
  async (digest) => {
    broker.capabilityDigest = digest;
    broker.warm.mockClear();
    turn = createTurn();
    broker.resolveCapabilities.mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(404, 'not_found'),
    );
    const names = (await turn.declarations(new AbortController().signal)).map(
      (tool) => tool.name,
    );
    expect(names).toEqual([
      'read_file',
      'write_file',
      'edit',
      ...(digest === WORKSPACE_CAPABILITY_DIGEST
        ? ['web_fetch', 'get_worker_info']
        : []),
    ]);
    expect(broker.warm).toHaveBeenCalledOnce();
    expect(broker.acquire).not.toHaveBeenCalled();
  },
);

it.each([403, 503])(
  'does not downgrade a capability HTTP %s to completed warm metadata',
  async (status) => {
    const refusal = new HostedWorkspaceBrokerRejection(status, 'unavailable');
    broker.resolveCapabilities.mockRejectedValueOnce(refusal);
    await expect(turn.declarations(new AbortController().signal)).rejects.toBe(
      refusal,
    );
    expect(broker.acquire).not.toHaveBeenCalled();
  },
);

it('preserves resident public Plan approval before restoring file mutations', async () => {
  broker.capabilityDigest = RESIDENT_WORKSPACE_CAPABILITY_DIGEST;
  const active = vi
    .spyOn(hostedPlan, 'hostedPublicPlanActive')
    .mockResolvedValue(true);
  turn = createTurn(
    false,
    { mode: 'auto-edit' },
    undefined,
    undefined,
    'public',
  );
  const signal = new AbortController().signal;
  expect((await turn.declarations(signal)).map((tool) => tool.name)).toEqual([
    'read_file',
    'exit_plan_mode',
  ]);
  expect(
    JSON.stringify(await turn.execute([calls[1]], [parts[1]], 'model', signal)),
  ).toContain('Plan mode is read-only');
  const plan = {
    ...calls[0],
    name: 'exit_plan_mode',
    callId: 'plan',
    args: { plan: 'Read the file, then edit it after approval.' },
  };
  const running = turn.execute(
    [plan],
    [{ functionCall: { id: plan.callId, name: plan.name, args: plan.args } }],
    'model',
    signal,
  );
  const requestId = await requested();
  active.mockResolvedValue(false);
  await resolveHostedAction(session, waiters, requestId, answer('allow'));
  expect(JSON.stringify(await running)).toContain('The user approved the plan');
  expect(broker.prepare).not.toHaveBeenCalled();
  expect(broker.execute).not.toHaveBeenCalled();
  expect((await turn.declarations(signal)).map((tool) => tool.name)).toEqual([
    'read_file',
    'write_file',
    'edit',
    'exit_plan_mode',
  ]);
  const edit = { ...calls[1], callId: 'approved-edit' };
  await turn.execute(
    [edit],
    [{ functionCall: { id: edit.callId, name: edit.name, args: edit.args } }],
    'model',
    signal,
  );
  expect(broker.execute).toHaveBeenCalledOnce();
});
