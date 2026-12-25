/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { ManagedSessionStoreHttpError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  HostedWorkspaceToolTurn,
  cronListDescription,
  cronDeleteDescription,
  cronDeleteIdDescription,
} from './hosted-workspace-tool-turn.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import {
  HostedLoopSession,
  LOOP_PROMPT_MAX_CHARS,
} from './hosted-loop-session.js';
import { HostedCronSession } from './hosted-cron-session.js';
import {
  calls,
  parts,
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
useHostedWorkspaceToolTurnFixture(broker, enablement, fixtureAccessors);

it.each(['hosted-workspace-files/4', 'hosted-workspace-team-lead/2'])(
  'declares and drives cron_create on %s',
  async (profile) => {
    const automation = {
      id: 'asch_p',
      sessionId: 'session-a',
      cron: '*/5 * * * *',
      timezone: 'UTC',
      goal: 'check',
      state: 'active',
      enabled: true,
    };
    const created: Array<{ key: string }> = [];
    const store = {
      automationsCreate: async (_d: unknown, key: string) => {
        created.push({ key });
        return { automation, replayed: false };
      },
      automationsList: async () => ({
        data: [],
        hasMore: false,
        nextCursor: null,
      }),
      automationsRetire: async () => ({ automation, replayed: false }),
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
      { profile, crons },
    );
    const declared = await turn.declarations(new AbortController().signal);
    expect(declared.map((tool) => tool.name)).toContain('cron_create');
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
    expect(responses[0].functionResponse?.response?.['executionStatus']).toBe(
      'success',
    );
    expect(created).toHaveLength(1);
  },
);

it('cron_list stays within the inline bound at full capacity with large goals', async () => {
  const goal = 'g'.repeat(4096);
  const definitions = Array.from({ length: 32 }, (_, i) => ({
    id: `asch_${i}`,
    sessionId: 'session-a',
    cron: '*/5 * * * *',
    timezone: 'UTC',
    goal,
    state: 'active',
    enabled: true,
  }));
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
  // A near-cap wakeup beside the 32 definitions: its prompt is admitted up
  // to LOOP_PROMPT_MAX_CHARS, and CJK encodes at 3 bytes per character, so
  // carrying it whole in the text and the payload overran the inline bound.
  const loops = {
    list: async () => [
      {
        id: 'loop:wakeup-cap',
        fireAt: 1_700_000_000_000,
        prompt: '中'.repeat(LOOP_PROMPT_MAX_CHARS),
      },
    ],
    cancel: async () => false,
  } as unknown as HostedLoopSession;
  const crons = new HostedCronSession(store, loops, {
    classify: async () => ({ allowed: true, reason: null }),
  });
  const originalCommit = commit;
  const committedTexts: string[] = [];
  commit = async (...args) => {
    if (args[0] === 'tool_result') {
      committedTexts.push(JSON.stringify(args[1]));
    }
    return originalCommit(...args);
  };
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
  // Enforce the real inline bound on every message of this drive (a one-shot
  // mock would be consumed by an earlier small call and never check the
  // cron_list tool_result): carrying each 4 KiB goal in the text or the payload
  // would exceed the bound at full capacity.
  messageFitsInline.mockImplementation(
    (_type, parts) =>
      Buffer.byteLength(JSON.stringify(parts), 'utf8') <= 64 * 1024,
  );
  try {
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
    expect(response?.['executionStatus']).toBe('success');
    const listed = response?.['definitions'] as Array<Record<string, unknown>>;
    expect(listed).toHaveLength(32);
    for (const definition of listed) {
      // The goal travels as a byte-bounded label slice, never the full 4 KiB.
      const label = definition['goal'] as string;
      expect(label.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(label, 'utf8')).toBeLessThanOrEqual(256);
    }
    const wakeups = response?.['wakeups'] as Array<Record<string, unknown>>;
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]!['id']).toBe('loop:wakeup-cap');
    expect(wakeups[0]!['fireAt']).toBe(1_700_000_000_000);
    expect(
      Buffer.byteLength(wakeups[0]!['prompt'] as string, 'utf8'),
    ).toBeLessThanOrEqual(256);
    // The text line carries the slice too, not the whole prompt: with the
    // payload already bounded, a full-prompt text alone can stay under the
    // inline bound, so the bound check cannot pin it — assert the cut direct.
    const text = committedTexts.join('\n');
    expect(text).toContain('中'.repeat(85));
    expect(text).not.toContain('中'.repeat(86));
  } finally {
    messageFitsInline.mockImplementation(() => true);
    commit = originalCommit;
  }
});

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
