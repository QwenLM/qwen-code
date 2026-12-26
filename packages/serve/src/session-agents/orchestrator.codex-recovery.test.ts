/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { WorkspaceAgent } from '@qwen-code/qwen-code-core/agents/workspace-agents/types.js';
import type {
  AgentAdapterTurnInput,
  AgentAdapterTurnResult,
  SessionAgentRun,
  SessionSquad,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import type { ConversationRecordLike } from '@qwen-code/qwen-code-core/agents/session-agents/conversation-delta.js';
import {
  getSessionAgentsFilePath,
  readSessionAgents,
  updateSessionAgents,
} from '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js';
import { SessionAgentEventHub } from './events.js';
import {
  SessionAgentOrchestrator,
  type SessionAgentBridge,
  type SessionAgentOrchestratorOptions,
  type SessionAgentRecordWriter,
} from './orchestrator.js';

type RecordRequest = Parameters<
  SessionAgentRecordWriter['appendExternalRecord']
>[1];
const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER_SESSION = '1f8fad5b-d9cb-469f-a165-70867728950e';
const remote: WorkspaceAgent = {
  id: 'ag_remote',
  name: 'remote',
  createdAt: 1,
  execution: { mode: 'managed-host', hostIds: ['h1'], provider: 'claude' },
};
const lease = (
  over: Partial<NonNullable<SessionAgentRun['lease']>> = {},
): NonNullable<SessionAgentRun['lease']> => ({
  hostId: 'h1',
  leaseId: 'L1',
  attempt: 1,
  expiresAt: 1_234_567_890,
  lastSequence: 1,
  ...over,
});

class FakeBridge {
  records: ConversationRecordLike[] = [];
  busy = false;
  private next = 0;
  private readonly keys = new Map<string, string>();
  private held: RecordRequest[] = [];
  appendExternalRecord = vi.fn(
    async (sessionId: string, request: RecordRequest) => {
      const existing = this.keys.get(request.recordKey);
      if (existing) return { sessionId, recordId: existing, created: false };
      if (this.busy) {
        if (!this.held.some((held) => held.recordKey === request.recordKey))
          this.held.push(request);
        return { sessionId, recordId: '', created: true, deferred: true };
      }
      return { sessionId, recordId: this.write(request), created: true };
    },
  );
  resumeSession = vi.fn(async () => ({}));
  land(): void {
    this.busy = false;
    for (const request of this.held.splice(0)) this.write(request);
  }
  private write(request: RecordRequest): string {
    const uuid = `rec-${++this.next}`;
    this.records.push({
      uuid,
      type: 'user',
      subtype: request.kind,
      externalRecordKey: request.recordKey,
      systemPayload: request.payload,
    });
    this.keys.set(request.recordKey, uuid);
    return uuid;
  }
}

interface Turn {
  input: AgentAdapterTurnInput;
  finish(result?: Partial<AgentAdapterTurnResult>): void;
}

let runtimeDir: string;
let projectRoot: string;
const created: SessionAgentOrchestrator[] = [];

beforeEach(async () => {
  runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-orch-codex-'));
  projectRoot = path.join(runtimeDir, 'project');
  Storage.setRuntimeBaseDir(runtimeDir);
});
afterEach(async () => {
  for (const orchestrator of created.splice(0)) await orchestrator.dispose();
  await new Promise((resolve) => setTimeout(resolve, 50));
  Storage.setRuntimeBaseDir(null);
  await fs.rm(runtimeDir, { recursive: true, force: true, maxRetries: 3 });
});

function harness(extra: Partial<SessionAgentOrchestratorOptions> = {}) {
  const bridge = new FakeBridge();
  const hub = new SessionAgentEventHub(0);
  const turns: Turn[] = [];
  const orchestrator = new SessionAgentOrchestrator({
    workspaceCwd: projectRoot,
    bridge: bridge as unknown as SessionAgentBridge,
    hub,
    chainLimit: () => 0,
    readAgents: async () => [],
    loadRecords: async () => bridge.records,
    getAdapter: (program) => ({
      program,
      runTurn: (input) =>
        new Promise<AgentAdapterTurnResult>((resolve) => {
          input.signal.addEventListener(
            'abort',
            () => resolve({ status: 'cancelled', outputText: '' }),
            { once: true },
          );
          turns.push({
            input,
            finish: (result = {}) =>
              resolve({ status: 'completed', outputText: '', ...result }),
          });
        }),
    }),
    startTimers: false,
    recordWatchMs: 5,
    ...extra,
  });
  created.push(orchestrator);
  return { bridge, turns, orchestrator };
}

it.each([
  {
    text: '@codex deferred task',
    codexOffset: undefined,
    expected: 'deferred task',
  },
  {
    text: 'explain "@codex" @codex',
    codexOffset: 17,
    expected: 'explain "@codex"',
  },
])(
  'retries a deferred Codex mention once its record lands ($text)',
  async ({ text, codexOffset, expected }) => {
    const { orchestrator, bridge, turns } = harness({
      codexCwd: () => projectRoot,
    });
    bridge.busy = true;
    const post = {
      text,
      codexOffset,
      clientMessageId: 'deferred',
      builtinCodex: true as const,
    };
    const first = await orchestrator.mention(SESSION, post);
    expect(first.deferred).toBe(true);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0]!.finish({ status: 'failed', error: 'oops' });
    await vi.waitFor(async () => {
      const run = (await readSessionAgents(projectRoot, SESSION)).runs.find(
        (candidate) => candidate.id === first.runs[0]!.runId,
      );
      expect(run?.status).toBe('failed');
    });
    bridge.land();
    const replay = await orchestrator.mention(SESSION, post);
    expect(replay.runs).toMatchObject([{ runId: first.runs[0]!.runId }]);
    await orchestrator.retry(SESSION, first.runs[0]!.runId);
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns.map((turn) => turn.input.prompt)).toEqual([
      expected,
      expected,
    ]);
    turns[1]!.finish({ outputText: 'done' });
  },
);

it('reuses a deferred Codex run that finished before its record landed', async () => {
  const { orchestrator, bridge, turns } = harness({
    codexCwd: () => projectRoot,
  });
  bridge.busy = true;
  const post = {
    text: '@codex finished while deferred',
    clientMessageId: 'replayed',
    builtinCodex: true as const,
  };
  const first = await orchestrator.mention(SESSION, post);
  await vi.waitFor(() => expect(turns).toHaveLength(1));
  turns[0]!.finish({ outputText: 'first answer' });
  await vi.waitFor(async () => {
    const run = (await readSessionAgents(projectRoot, SESSION)).runs.find(
      (candidate) => candidate.id === first.runs[0]!.runId,
    );
    expect(run?.status).toBe('completed');
  });
  const replay = await orchestrator.mention(SESSION, post);
  expect(replay.deferred).toBe(true);
  expect(replay.runs).toMatchObject([
    { runId: first.runs[0]!.runId, status: 'completed' },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(turns).toHaveLength(1);
  bridge.land();
});

it('restores Codex identity on runs adopted after a restart', async () => {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_codex_restart',
      agentId: 'builtin:codex',
      status: 'running',
      triggerRecordIds: ['rec-1'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
    });
  });
  const { orchestrator } = harness({ codexCwd: () => projectRoot });
  expect(await orchestrator.snapshot(SESSION)).toMatchObject([
    {
      runId: 'sr_codex_restart',
      status: 'failed',
      recorded: false,
      retryable: true,
      author: {
        agentId: 'builtin:codex',
        name: 'Codex',
        program: 'codex',
        runtimeId: 'local',
      },
    },
  ]);
});

it('preserves remote runs and leases while collaboration is off, then adopts them', async () => {
  let collaboration = false;
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push(
      {
        id: 'sr_remote_queued',
        agentId: remote.id,
        status: 'queued',
        triggerRecordIds: ['rec-q'],
        chainDepth: 0,
        createdAt: 1,
        attempts: 0,
      },
      {
        id: 'sr_remote_running',
        agentId: remote.id,
        status: 'running',
        triggerRecordIds: ['rec-r'],
        chainDepth: 0,
        createdAt: 2,
        startedAt: 3,
        attempts: 1,
        lease: lease({ lastSequence: 4 }),
      },
    );
  });
  const { orchestrator } = harness({
    readAgents: async () => (collaboration ? [remote] : []),
    collaborationEnabled: () => collaboration,
  });
  await orchestrator.ready();
  let file = await readSessionAgents(projectRoot, SESSION);
  expect(file.runs).toMatchObject([
    { id: 'sr_remote_queued', status: 'queued' },
    {
      id: 'sr_remote_running',
      status: 'running',
      lease: lease({ lastSequence: 4 }),
    },
  ]);
  expect(await orchestrator.liveRuns()).toEqual([]);

  collaboration = true;
  await orchestrator.ready();
  file = await readSessionAgents(projectRoot, SESSION);
  expect(file.runs.find((run) => run.id === 'sr_remote_queued')?.status).toBe(
    'queued',
  );
  expect(file.runs.find((run) => run.id === 'sr_remote_running')).toMatchObject(
    {
      status: 'running',
      lease: { hostId: 'h1', leaseId: 'L1', attempt: 1, lastSequence: 4 },
    },
  );
  expect(
    file.runs.find((run) => run.id === 'sr_remote_running')?.lease?.expiresAt,
  ).toBeGreaterThan(1_234_567_890);
  expect(
    (await orchestrator.liveRuns()).map((run) => run.runId).sort(),
  ).toEqual(['sr_remote_queued', 'sr_remote_running']);
  expect(orchestrator.renewLease('h1', 'sr_remote_running', 1, 'L1').ok).toBe(
    true,
  );
});

it('keeps remote runs while recovering only Codex when collaboration is off', async () => {
  let collaboration = false;
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push(
      {
        id: 'sr_codex_mixed',
        agentId: 'builtin:codex',
        status: 'running',
        triggerRecordIds: ['rec-c'],
        chainDepth: 0,
        createdAt: 3,
        startedAt: 4,
        attempts: 1,
      },
      {
        id: 'sr_remote_mixed',
        agentId: remote.id,
        status: 'running',
        triggerRecordIds: ['rec-rm'],
        chainDepth: 0,
        createdAt: 5,
        startedAt: 6,
        attempts: 1,
        lease: lease({ leaseId: 'L2', lastSequence: 7 }),
      },
    );
  });
  const { orchestrator } = harness({
    codexCwd: () => projectRoot,
    readAgents: async () => (collaboration ? [remote] : []),
    collaborationEnabled: () => collaboration,
  });
  await orchestrator.ready();
  await vi.waitFor(async () => {
    const disk = await readSessionAgents(projectRoot, SESSION);
    expect(disk.runs.find((run) => run.id === 'sr_codex_mixed')).toMatchObject({
      status: 'failed',
      error: 'daemon restarted',
      recorded: false,
    });
  });
  let file = await readSessionAgents(projectRoot, SESSION);
  expect(file.runs.find((run) => run.id === 'sr_remote_mixed')).toMatchObject({
    status: 'running',
    lease: lease({ leaseId: 'L2', lastSequence: 7 }),
  });
  expect(await orchestrator.liveRuns()).toEqual([]);

  collaboration = true;
  await orchestrator.ready();
  file = await readSessionAgents(projectRoot, SESSION);
  expect(file.runs.find((run) => run.id === 'sr_codex_mixed')?.status).toBe(
    'failed',
  );
  expect(file.runs.find((run) => run.id === 'sr_remote_mixed')).toMatchObject({
    status: 'running',
    lease: { leaseId: 'L2', attempt: 1, lastSequence: 7 },
  });
  expect((await orchestrator.liveRuns()).map((run) => run.runId)).toEqual([
    'sr_remote_mixed',
  ]);
  expect(orchestrator.renewLease('h1', 'sr_remote_mixed', 1, 'L2').ok).toBe(
    true,
  );
  const frames = await orchestrator.snapshot(SESSION);
  expect(
    frames.find((frame) => frame.runId === 'sr_codex_mixed'),
  ).toMatchObject({
    status: 'failed',
    retryable: true,
    author: { agentId: 'builtin:codex', name: 'Codex', program: 'codex' },
  });
});

it('cancels a preserved remote run as the first request after collaboration returns', async () => {
  let collaboration = false;
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_remote_cancel',
      agentId: remote.id,
      status: 'running',
      triggerRecordIds: ['rec-cancel'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
      lease: lease(),
    });
  });
  const { orchestrator } = harness({
    readAgents: async () => (collaboration ? [remote] : []),
    collaborationEnabled: () => collaboration,
  });
  await orchestrator.ready();
  collaboration = true;
  expect(await orchestrator.cancel(SESSION, 'sr_remote_cancel')).toBe(true);
});

it('stops preserved remote runs as the first request after collaboration returns', async () => {
  let collaboration = false;
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push(
      {
        id: 'sr_remote_queued_stop',
        agentId: remote.id,
        status: 'queued',
        triggerRecordIds: ['rec-q'],
        chainDepth: 0,
        createdAt: 1,
        attempts: 0,
      },
      {
        id: 'sr_remote_running_stop',
        agentId: remote.id,
        status: 'running',
        triggerRecordIds: ['rec-r'],
        chainDepth: 0,
        createdAt: 2,
        startedAt: 3,
        attempts: 1,
        lease: lease(),
      },
    );
  });
  const { orchestrator } = harness({
    readAgents: async () => (collaboration ? [remote] : []),
    collaborationEnabled: () => collaboration,
  });
  await orchestrator.ready();
  collaboration = true;
  expect((await orchestrator.stopAll(SESSION, 'all')).sort()).toEqual([
    'sr_remote_queued_stop',
    'sr_remote_running_stop',
  ]);
});

it('keeps remote runs when collaboration turns off during the startup scan', async () => {
  let collaboration = true;
  let firstRosterRead = true;
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push(
      {
        id: 'sr_scan_queued',
        agentId: remote.id,
        status: 'queued',
        triggerRecordIds: ['rec-sq'],
        chainDepth: 0,
        createdAt: 1,
        attempts: 0,
      },
      {
        id: 'sr_scan_running',
        agentId: remote.id,
        status: 'running',
        triggerRecordIds: ['rec-sr'],
        chainDepth: 0,
        createdAt: 2,
        startedAt: 3,
        attempts: 1,
        lease: lease({ leaseId: 'L9', lastSequence: 2 }),
      },
    );
  });
  const { orchestrator } = harness({
    readAgents: async () => {
      if (firstRosterRead) {
        firstRosterRead = false;
        collaboration = false;
        return [];
      }
      return collaboration ? [remote] : [];
    },
    collaborationEnabled: () => collaboration,
  });
  await orchestrator.ready();
  const file = await readSessionAgents(projectRoot, SESSION);
  expect(file.runs.find((run) => run.id === 'sr_scan_queued')?.status).toBe(
    'queued',
  );
  expect(file.runs.find((run) => run.id === 'sr_scan_running')).toMatchObject({
    status: 'running',
    lease: lease({ leaseId: 'L9', lastSequence: 2 }),
  });
  expect(await orchestrator.liveRuns()).toEqual([]);

  collaboration = true;
  await orchestrator.ready();
  expect(
    (await orchestrator.liveRuns()).map((run) => run.runId).sort(),
  ).toEqual(['sr_scan_queued', 'sr_scan_running']);
  expect(orchestrator.renewLease('h1', 'sr_scan_running', 1, 'L9').ok).toBe(
    true,
  );
});

it('keeps a waiting squad intact when Codex finishes while collaboration is off', async () => {
  let collaboration = false;
  const lead: WorkspaceAgent = {
    id: 'ag_lead',
    name: 'lead',
    createdAt: 1,
    execution: { mode: 'local', provider: 'claude' },
  };
  const squad: SessionSquad = {
    id: 'sq_squad',
    name: 'crew',
    leaderAgentId: lead.id,
    members: [{ agentId: remote.id }],
    createdAt: 1,
    updatedAt: 1,
  };
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.squads = {
      sq_squad: {
        leaderAgentId: lead.id,
        startedByRecordId: 'rec-start',
        outstandingRunIds: ['sr_member'],
        active: true,
      },
    };
    file.runs.push({
      id: 'sr_member',
      agentId: remote.id,
      status: 'running',
      triggerRecordIds: ['rec-member'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
      lease: lease(),
    });
  });
  const { orchestrator, turns } = harness({
    codexCwd: () => projectRoot,
    readAgents: async () => (collaboration ? [lead, remote] : []),
    readSquads: async () => [squad],
    collaborationEnabled: () => collaboration,
  });
  await orchestrator.ready();
  const result = await orchestrator.mention(SESSION, {
    text: '@codex codex work',
    clientMessageId: 'codex-1',
    builtinCodex: true,
  });
  await vi.waitFor(() => expect(turns).toHaveLength(1));
  turns[0]!.finish({ outputText: 'codex done' });
  await vi.waitFor(async () => {
    const file = await readSessionAgents(projectRoot, SESSION);
    expect(
      file.runs.find((run) => run.id === result.runs[0]!.runId)?.status,
    ).toBe('completed');
  });
  let file = await readSessionAgents(projectRoot, SESSION);
  expect(file.squads?.['sq_squad']).toMatchObject({
    active: true,
    outstandingRunIds: ['sr_member'],
  });

  collaboration = true;
  await orchestrator.ready();
  file = await readSessionAgents(projectRoot, SESSION);
  expect(file.squads?.['sq_squad']).toMatchObject({
    active: true,
    outstandingRunIds: ['sr_member'],
  });
  const ack = await orchestrator.completeHostTurn('h1', {
    sessionId: SESSION,
    runId: 'sr_member',
    attempt: 1,
    leaseId: 'L1',
    result: { status: 'completed', outputText: 'member done' },
  });
  expect(ack).toEqual({ ok: true });
  await vi.waitFor(() => expect(turns).toHaveLength(2));
  expect(turns[1]!.input.prompt).toContain('member done');
});

it('propagates collaboration recovery failures and retries after the lock clears', async () => {
  let collaboration = false;
  let locked = true;
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push(
      {
        id: 'sr_lock_queued',
        agentId: remote.id,
        status: 'queued',
        triggerRecordIds: ['rec-lq'],
        chainDepth: 0,
        createdAt: 1,
        attempts: 0,
      },
      {
        id: 'sr_lock_running',
        agentId: remote.id,
        status: 'running',
        triggerRecordIds: ['rec-lr'],
        chainDepth: 0,
        createdAt: 2,
        startedAt: 3,
        attempts: 1,
        lease: lease({ leaseId: 'LL' }),
      },
    );
  });
  const lockError = Object.assign(
    new Error('Lock file is already being held'),
    {
      code: 'ELOCKED',
    },
  );
  let now = Date.now();
  let rosterReads = 0;
  const { orchestrator } = harness({
    now: () => now,
    readAgents: async () => {
      rosterReads++;
      if (locked) throw lockError;
      return collaboration ? [remote] : [];
    },
    collaborationEnabled: () => collaboration,
  });
  await orchestrator.ready();
  collaboration = true;
  await expect(orchestrator.ready()).rejects.toThrow('Lock file');
  await expect(orchestrator.stopAll(SESSION, 'all')).rejects.toThrow(
    'Lock file',
  );
  const recovering = { status: 503, code: 'session_agents_recovering' };
  await expect(
    orchestrator.cancel(SESSION, 'sr_lock_running'),
  ).rejects.toMatchObject(recovering);
  await expect(orchestrator.snapshot(SESSION)).rejects.toMatchObject(
    recovering,
  );
  expect(rosterReads).toBe(2);
  const disk = await readSessionAgents(projectRoot, SESSION);
  expect(disk.runs.find((run) => run.id === 'sr_lock_queued')?.status).toBe(
    'queued',
  );
  expect(disk.runs.find((run) => run.id === 'sr_lock_running')).toMatchObject({
    status: 'running',
    lease: { leaseId: 'LL', attempt: 1, expiresAt: 1_234_567_890 },
  });

  locked = false;
  now += 1001;
  expect((await orchestrator.stopAll(SESSION, 'all')).sort()).toEqual([
    'sr_lock_queued',
    'sr_lock_running',
  ]);
});

it('adopts preserved runs missing from the first startup scan after a roster read retry', async () => {
  let locked = true;
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push(
      {
        id: 'sr_scan_retry_queued',
        agentId: remote.id,
        status: 'queued',
        triggerRecordIds: ['rec-rq'],
        chainDepth: 0,
        createdAt: 1,
        attempts: 0,
      },
      {
        id: 'sr_scan_retry_running',
        agentId: remote.id,
        status: 'running',
        triggerRecordIds: ['rec-rr'],
        chainDepth: 0,
        createdAt: 2,
        startedAt: 3,
        attempts: 1,
        lease: lease({ leaseId: 'LS' }),
      },
    );
  });
  const lockError = Object.assign(
    new Error('Lock file is already being held'),
    {
      code: 'ELOCKED',
    },
  );
  const { orchestrator } = harness({
    readAgents: async () => {
      if (locked) throw lockError;
      return [remote];
    },
    collaborationEnabled: () => true,
  });
  await expect(orchestrator.ready()).rejects.toThrow('Lock file');
  const disk = await readSessionAgents(projectRoot, SESSION);
  expect(
    disk.runs.find((run) => run.id === 'sr_scan_retry_queued')?.status,
  ).toBe('queued');
  expect(
    disk.runs.find((run) => run.id === 'sr_scan_retry_running'),
  ).toMatchObject({
    status: 'running',
    lease: { leaseId: 'LS', attempt: 1 },
  });

  locked = false;
  await orchestrator.ready();
  expect(
    (await orchestrator.liveRuns()).map((run) => run.runId).sort(),
  ).toEqual(['sr_scan_retry_queued', 'sr_scan_retry_running']);
  expect(
    orchestrator.renewLease('h1', 'sr_scan_retry_running', 1, 'LS').ok,
  ).toBe(true);
});

it('adopts a late session file with its roster instead of orphaning remote runs', async () => {
  const { orchestrator } = harness({
    readAgents: async () => [remote],
    collaborationEnabled: () => true,
  });
  await orchestrator.ready();
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_late_remote',
      agentId: remote.id,
      status: 'queued',
      triggerRecordIds: ['rec-late'],
      chainDepth: 0,
      createdAt: 1,
      attempts: 0,
    });
  });
  await expect(orchestrator.retry(SESSION, 'sr_missing')).rejects.toThrow(
    'No such run.',
  );
  const frames = await orchestrator.snapshot(SESSION);
  expect(
    frames.find((frame) => frame.runId === 'sr_late_remote'),
  ).toMatchObject({
    status: 'queued',
    executionMode: 'managed-host',
  });
  expect((await orchestrator.liveRuns()).map((run) => run.runId)).toEqual([
    'sr_late_remote',
  ]);
});

it('resumes a repaired unreadable session for local Codex without collaboration', async () => {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_codex_unreadable',
      agentId: 'builtin:codex',
      status: 'running',
      triggerRecordIds: ['codex:recover'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
    });
  });
  const sessionFile = getSessionAgentsFilePath(projectRoot, SESSION);
  await fs.chmod(sessionFile, 0o000);
  let now = 1_000_000;
  const { orchestrator } = harness({
    codexCwd: () => projectRoot,
    collaborationEnabled: () => false,
    now: () => now,
  });
  try {
    await orchestrator.ready();
    expect(orchestrator.hasUnrecoveredSession(SESSION)).toBe(true);
    expect(orchestrator.hasPendingCollaborationRecovery()).toBe(true);
    await expect(orchestrator.snapshot(SESSION)).rejects.toMatchObject({
      status: 503,
      code: 'session_agents_recovering',
    });

    await fs.chmod(sessionFile, 0o644);
    now += 2_000;
    await orchestrator.ready();
    expect(orchestrator.hasUnrecoveredSession(SESSION)).toBe(false);
    expect(orchestrator.hasPendingCollaborationRecovery()).toBe(false);
    expect(
      (await orchestrator.snapshot(SESSION)).map((frame) => frame.runId),
    ).toEqual(['sr_codex_unreadable']);
  } finally {
    await fs.chmod(sessionFile, 0o644);
  }
});

it('keeps recovery pending while a session file is unreadable, then adopts and accepts its result', async () => {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_unreadable',
      agentId: remote.id,
      status: 'running',
      triggerRecordIds: ['rec-unreadable'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
      lease: lease({ leaseId: 'LU' }),
    });
  });
  await updateSessionAgents(projectRoot, OTHER_SESSION, (file) => {
    file.runs.push({
      id: 'sr_other_readable',
      agentId: remote.id,
      status: 'queued',
      triggerRecordIds: ['rec-other'],
      chainDepth: 0,
      createdAt: 1,
      attempts: 0,
    });
  });
  const sessionFile = getSessionAgentsFilePath(projectRoot, SESSION);
  await fs.chmod(sessionFile, 0o000);
  let now = 1_000_000;
  const { orchestrator, bridge } = harness({
    codexCwd: () => projectRoot,
    readAgents: async () => [remote],
    collaborationEnabled: () => true,
    now: () => now,
  });
  try {
    await orchestrator.ready();
    expect(orchestrator.hasPendingCollaborationRecovery()).toBe(true);
    expect(orchestrator.hasUnrecoveredSession(SESSION)).toBe(true);
    expect(orchestrator.hasUnrecoveredSession(OTHER_SESSION)).toBe(false);
    const recovering = {
      status: 503,
      code: 'session_agents_recovering',
    };
    await expect(orchestrator.snapshot(SESSION)).rejects.toMatchObject(
      recovering,
    );
    await expect(orchestrator.stopAll(SESSION, 'all')).rejects.toMatchObject(
      recovering,
    );
    await expect(
      orchestrator.cancel(SESSION, 'sr_unreadable'),
    ).rejects.toMatchObject(recovering);
    await expect(
      orchestrator.retry(SESSION, 'sr_unreadable'),
    ).rejects.toMatchObject(recovering);
    await expect(
      orchestrator.mention(SESSION, {
        text: '@codex still loading',
        clientMessageId: 'loading',
        builtinCodex: true,
      }),
    ).rejects.toMatchObject(recovering);
    expect(
      await orchestrator.completeHostTurn('h1', {
        sessionId: SESSION,
        runId: 'sr_unreadable',
        attempt: 1,
        leaseId: 'LU',
        result: { status: 'completed', outputText: 'late answer' },
      }),
    ).toEqual({ ok: false, reason: 'unknown_run' });
    expect(bridge.records).toHaveLength(0);
    expect(
      (await orchestrator.snapshot(OTHER_SESSION)).map((frame) => frame.runId),
    ).toEqual(['sr_other_readable']);
    expect(await orchestrator.stopAll(OTHER_SESSION, 'all')).toEqual([
      'sr_other_readable',
    ]);

    await fs.chmod(sessionFile, 0o644);
    now += 2_000;
    await orchestrator.ready();
    expect(orchestrator.hasPendingCollaborationRecovery()).toBe(false);
    expect(orchestrator.hasUnrecoveredSession(SESSION)).toBe(false);
    expect(
      (await orchestrator.snapshot(SESSION)).map((frame) => frame.runId),
    ).toEqual(['sr_unreadable']);
    expect(
      await orchestrator.completeHostTurn('h1', {
        sessionId: SESSION,
        runId: 'sr_unreadable',
        attempt: 1,
        leaseId: 'LU',
        result: { status: 'completed', outputText: 'late answer' },
      }),
    ).toEqual({ ok: true });
    const replies = bridge.records.filter(
      (record) => record.subtype === 'agent_message',
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]!.systemPayload).toMatchObject({
      displayText: 'late answer',
      status: 'completed',
    });
  } finally {
    await fs.chmod(sessionFile, 0o644);
  }
});

it('does not read the roster to reject an unadoptable lazy session', async () => {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_done',
      agentId: remote.id,
      status: 'completed',
      recorded: true,
      triggerRecordIds: ['rec-done'],
      chainDepth: 0,
      createdAt: 1,
      attempts: 1,
    });
  });
  let rosterReads = 0;
  const { orchestrator } = harness({
    readAgents: async () => {
      rosterReads += 1;
      return [remote];
    },
    collaborationEnabled: () => true,
  });
  await orchestrator.ready();
  expect(rosterReads).toBe(0);
  await expect(orchestrator.retry(SESSION, 'sr_done')).rejects.toMatchObject({
    status: 409,
    code: 'run_not_retryable',
  });
  expect(rosterReads).toBe(0);
});

it('persists recorded:false before a Codex reply lands so a restart offers retry', async () => {
  const { bridge, turns, orchestrator } = harness({
    codexCwd: () => projectRoot,
  });
  const original = bridge.appendExternalRecord.getMockImplementation()!;
  let release: (() => void) | undefined;
  let firstMessage = true;
  bridge.appendExternalRecord.mockImplementation(async (sessionId, request) => {
    if (request.kind === 'agent_message' && firstMessage) {
      firstMessage = false;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return original(sessionId, request);
  });
  const first = await orchestrator.mention(SESSION, {
    text: '@codex one',
    clientMessageId: 'm1',
    builtinCodex: true,
  });
  const firstRunId = first.runs[0]!.runId;
  await vi.waitFor(() => expect(turns).toHaveLength(1));
  turns[0]!.finish({ outputText: 'first answer' });
  await vi.waitFor(() => expect(release).toBeDefined());
  await orchestrator.mention(SESSION, {
    text: '@codex two',
    clientMessageId: 'm2',
    builtinCodex: true,
  });
  const disk = await readSessionAgents(projectRoot, SESSION);
  expect(disk.runs.find((run) => run.id === firstRunId)).toMatchObject({
    status: 'completed',
    recorded: false,
  });
  await orchestrator.dispose();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const restarted = harness({ codexCwd: () => projectRoot });
  await restarted.orchestrator.ready();
  const frames = await restarted.orchestrator.snapshot(SESSION);
  expect(frames.find((frame) => frame.runId === firstRunId)).toMatchObject({
    status: 'completed',
    recorded: false,
    retryable: true,
  });
});

it('clears a named Codex preview when its adapter throws', async () => {
  const bob: WorkspaceAgent = {
    id: 'ag_bob',
    name: 'bob',
    createdAt: 1,
    execution: { mode: 'local', provider: 'codex' },
  };
  const { bridge, orchestrator } = harness({
    codexCwd: () => projectRoot,
    readAgents: async () => [bob],
    getAdapter: (program) => ({
      program,
      runTurn: (input) => {
        input.onEvent({ type: 'text_delta', text: 'Checking files.' });
        input.onEvent({ type: 'text_delta', text: 'Partial reply' });
        return Promise.reject(new Error('unretryable'));
      },
    }),
  });
  await orchestrator.mention(SESSION, {
    text: '@bob work',
    clientMessageId: 'm-bob',
  });
  await vi.waitFor(() => {
    const payload = bridge.records.find(
      (record) => record.subtype === 'agent_message',
    )?.systemPayload as { displayText?: string; status?: string } | undefined;
    expect(payload).toMatchObject({ status: 'failed', displayText: '' });
  });
});
