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
  RECORD_WATCH_MAX_MS,
  SESSION_AGENT_HOST_REMOVED_ERROR,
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
const alice: WorkspaceAgent = {
  id: 'ag_alice',
  name: 'alice',
  createdAt: 1,
  execution: { mode: 'local', provider: 'claude' },
};
const lead: WorkspaceAgent = {
  id: 'ag_lead',
  name: 'lead',
  createdAt: 1,
  execution: { mode: 'local', provider: 'claude' },
};
const remote: WorkspaceAgent = {
  id: 'ag_remote',
  name: 'remote',
  createdAt: 1,
  execution: { mode: 'managed-host', hostIds: ['h1'], provider: 'claude' },
};
const squad: SessionSquad = {
  id: 'sq_crew',
  name: 'crew',
  instructions: 'Keep it short.',
  leaderAgentId: 'ag_lead',
  members: [{ agentId: 'ag_alice' }],
  createdAt: 1,
  updatedAt: 1,
};

class FakeBridge {
  records: ConversationRecordLike[] = [];
  private next = 0;
  appendExternalRecord = vi.fn(
    async (sessionId: string, request: RecordRequest) => {
      const uuid = `rec-${++this.next}`;
      this.records.push({
        uuid,
        type: 'user',
        subtype: request.kind,
        externalRecordKey: request.recordKey,
        systemPayload: request.payload,
      });
      return { sessionId, recordId: uuid, created: true };
    },
  );
  resumeSession = vi.fn(async () => ({}));
}

interface Turn {
  context: { agentId?: string };
  input: AgentAdapterTurnInput;
  finish(result?: Partial<AgentAdapterTurnResult>): void;
}

let runtimeDir: string;
let projectRoot: string;
const created: SessionAgentOrchestrator[] = [];

beforeEach(async () => {
  runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-orch-collab-'));
  projectRoot = path.join(runtimeDir, 'project');
  Storage.setRuntimeBaseDir(runtimeDir);
});
afterEach(async () => {
  for (const orchestrator of created.splice(0)) await orchestrator.dispose();
  await new Promise((resolve) => setTimeout(resolve, 50));
  Storage.setRuntimeBaseDir(null);
  await fs.rm(runtimeDir, { recursive: true, force: true, maxRetries: 3 });
});

function harness(
  extra: Partial<SessionAgentOrchestratorOptions> = {},
  bridge = new FakeBridge(),
) {
  const turns: Turn[] = [];
  const orchestrator = new SessionAgentOrchestrator({
    workspaceCwd: projectRoot,
    bridge: bridge as unknown as SessionAgentBridge,
    hub: new SessionAgentEventHub(0),
    chainLimit: () => 0,
    readAgents: async () => [],
    loadRecords: async () => bridge.records,
    getAdapter: (program, context) => ({
      program,
      runTurn: (input) =>
        new Promise<AgentAdapterTurnResult>((resolve) => {
          input.signal.addEventListener(
            'abort',
            () => resolve({ status: 'cancelled', outputText: '' }),
            { once: true },
          );
          turns.push({
            context,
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

it('settles an intact session squad while another session stays unreadable', async () => {
  await updateSessionAgents(projectRoot, OTHER_SESSION, () => {});
  const corrupt = getSessionAgentsFilePath(projectRoot, OTHER_SESSION);
  await fs.chmod(corrupt, 0o000);
  const { bridge, turns, orchestrator } = harness({
    readAgents: async () => [lead, alice],
    readSquads: async () => [squad],
  });
  try {
    await orchestrator.ready();
    expect(orchestrator.hasUnrecoveredSession(OTHER_SESSION)).toBe(true);
    expect(orchestrator.hasPendingCollaborationRecovery()).toBe(true);
    expect(
      orchestrator.hasPendingCollaborationRecoveryForSession(OTHER_SESSION),
    ).toBe(true);
    expect(
      orchestrator.hasPendingCollaborationRecoveryForSession(SESSION),
    ).toBe(false);
    expect(orchestrator.hasActiveCollaborationRecovery()).toBe(false);

    const result = await orchestrator.mention(SESSION, {
      text: '@crew fix it',
      clientMessageId: 'm1',
    });
    expect(result.runs[0]?.agentId).toBe('ag_lead');
    await vi.waitFor(() =>
      expect(turns.some((turn) => turn.context.agentId === 'ag_lead')).toBe(
        true,
      ),
    );
    turns
      .find((turn) => turn.context.agentId === 'ag_lead')!
      .finish({ outputText: '@alice fix it' });
    await vi.waitFor(() =>
      expect(turns.some((turn) => turn.context.agentId === 'ag_alice')).toBe(
        true,
      ),
    );
    const write = bridge.appendExternalRecord.getMockImplementation()!;
    bridge.appendExternalRecord.mockImplementation(
      async (sessionId, request) => {
        if (
          request.kind === 'agent_message' &&
          request.payload.author.agentId === 'ag_alice'
        ) {
          throw new Error('disk full');
        }
        return write(sessionId, request);
      },
    );
    const aliceTurn = turns.find(
      (turn) => turn.context.agentId === 'ag_alice',
    )!;
    const aliceRunId = (
      await readSessionAgents(projectRoot, SESSION)
    ).runs.find((run) => run.agentId === 'ag_alice')!.id;
    aliceTurn.finish({ outputText: 'Fixed in auth.ts.' });
    await vi.waitFor(async () => {
      const file = await readSessionAgents(projectRoot, SESSION);
      expect(file.squads?.['sq_crew']).toMatchObject({
        active: true,
        pendingWakeRunIds: [aliceRunId],
      });
    });
  } finally {
    await fs.chmod(corrupt, 0o644).catch(() => {});
  }
});

it('clears an unrecovered session once its agents file is deleted', async () => {
  const file = getSessionAgentsFilePath(projectRoot, SESSION);
  await updateSessionAgents(projectRoot, SESSION, () => {});
  await fs.chmod(file, 0o000);
  const { orchestrator } = harness({
    readAgents: async () => [alice],
    collaborationEnabled: () => true,
  });
  try {
    await orchestrator.ready();
    expect(orchestrator.hasUnrecoveredSession(SESSION)).toBe(true);
    expect(orchestrator.hasPendingCollaborationRecovery()).toBe(true);

    await fs.rm(file);
    await orchestrator.ready();
    expect(orchestrator.hasUnrecoveredSession(SESSION)).toBe(false);
    expect(orchestrator.hasPendingCollaborationRecovery()).toBe(false);
    await expect(orchestrator.snapshot(SESSION)).resolves.toEqual([]);
  } finally {
    await fs.chmod(file, 0o644).catch(() => {});
  }
});

it('retries a failed directory scan for local Codex after permissions return', async () => {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_codex_scan',
      agentId: 'builtin:codex',
      status: 'running',
      triggerRecordIds: ['codex:scan'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
    });
  });
  const sessionFile = getSessionAgentsFilePath(projectRoot, SESSION);
  const sessionsDir = path.dirname(sessionFile);
  await fs.chmod(sessionFile, 0o000);
  await fs.chmod(sessionsDir, 0o000);
  let now = 1_000_000;
  const { orchestrator } = harness({
    codexCwd: () => projectRoot,
    collaborationEnabled: () => false,
    now: () => now,
  });
  const stdio = await import('../support/utils/stdioHelpers.js');
  const write = vi.spyOn(stdio, 'writeStderrLine').mockImplementation(() => {});
  try {
    await expect(orchestrator.ready()).rejects.toMatchObject({
      status: 503,
      code: 'session_agents_recovering',
      message: 'Session agent state is still recovering; retry shortly.',
    });
    expect(write).toHaveBeenCalledWith(
      expect.stringContaining('session agent scan failed'),
    );
    // The directory recovers first, the file later.
    await fs.chmod(sessionsDir, 0o755);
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
    expect(orchestrator.hasPendingCollaborationRecovery()).toBe(false);
    await expect(orchestrator.snapshot(SESSION)).resolves.toEqual([
      expect.objectContaining({
        runId: 'sr_codex_scan',
        status: 'failed',
        retryable: true,
      }),
    ]);
  } finally {
    write.mockRestore();
    await fs.chmod(sessionFile, 0o644).catch(() => {});
    await fs.chmod(sessionsDir, 0o755).catch(() => {});
  }
});

it('stops named collaboration runs while keeping built-in Codex alive', async () => {
  let collaboration = true;
  const { turns, orchestrator } = harness({
    codexCwd: () => projectRoot,
    readAgents: async () => [alice],
    collaborationEnabled: () => collaboration,
  });
  await orchestrator.ready();
  await orchestrator.mention(SESSION, {
    text: '@alice work',
    clientMessageId: 'named-1',
  });
  await orchestrator.mention(SESSION, {
    text: '@alice queued work',
    clientMessageId: 'named-2',
  });
  await orchestrator.mention(SESSION, {
    text: '@codex codex work',
    clientMessageId: 'codex-1',
    builtinCodex: true,
  });
  await vi.waitFor(() => expect(turns).toHaveLength(2));
  const named = turns.find((turn) => turn.context.agentId === 'ag_alice')!;
  const codex = turns.find((turn) => turn.context.agentId === 'builtin:codex')!;

  collaboration = false;
  await orchestrator.stopCollaborationRuns();
  expect(named.input.signal.aborted).toBe(true);
  expect(codex.input.signal.aborted).toBe(false);
  await vi.waitFor(async () => {
    const file = await readSessionAgents(projectRoot, SESSION);
    expect(
      file.runs.find(
        (run) => run.agentId === 'ag_alice' && run.status === 'failed',
      ),
    ).toMatchObject({
      error: 'stopped: agent collaboration was turned off',
      recorded: false,
    });
    expect(
      file.runs.filter(
        (run) =>
          run.agentId === 'ag_alice' &&
          run.error === 'stopped: agent collaboration was turned off',
      ),
    ).toHaveLength(2);
  });

  codex.finish({ outputText: 'codex done' });
  await vi.waitFor(async () => {
    const file = await readSessionAgents(projectRoot, SESSION);
    expect(
      file.runs.find((run) => run.agentId === 'builtin:codex')?.status,
    ).toBe('completed');
  });
});

it('counts an in-flight built-in mention as live work', async () => {
  const { bridge, orchestrator } = harness({ codexCwd: () => projectRoot });
  const original = bridge.appendExternalRecord.getMockImplementation()!;
  let release: (() => void) | undefined;
  bridge.appendExternalRecord.mockImplementationOnce(
    async (sessionId, request) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return original(sessionId, request);
    },
  );
  const pending = orchestrator.mention(SESSION, {
    text: '@codex hi',
    clientMessageId: 'm1',
    builtinCodex: true,
  });
  await vi.waitFor(() => expect(release).toBeDefined());
  expect(orchestrator.hasLiveBuiltinRuns()).toBe(true);
  release!();
  const result = await pending;
  expect(result.runs[0]?.agentId).toBe('builtin:codex');
  expect(orchestrator.hasLiveBuiltinRuns()).toBe(true);
});

it('does not wake the squad leader when collaboration stops a member run', async () => {
  let collaboration = true;
  const { turns, orchestrator } = harness({
    codexCwd: () => projectRoot,
    readAgents: async () => [lead, alice],
    readSquads: async () => [squad],
    collaborationEnabled: () => collaboration,
  });
  await orchestrator.ready();
  await orchestrator.mention(SESSION, {
    text: '@crew fix it',
    clientMessageId: 'm-crew',
  });
  await vi.waitFor(() =>
    expect(turns.some((turn) => turn.context.agentId === 'ag_lead')).toBe(true),
  );
  turns
    .find((turn) => turn.context.agentId === 'ag_lead')!
    .finish({ outputText: '@alice fix it' });
  await vi.waitFor(() =>
    expect(turns.some((turn) => turn.context.agentId === 'ag_alice')).toBe(
      true,
    ),
  );
  expect(turns).toHaveLength(2);

  collaboration = false;
  await orchestrator.stopCollaborationRuns();
  await vi.waitFor(async () => {
    const file = await readSessionAgents(projectRoot, SESSION);
    expect(file.runs.find((run) => run.agentId === 'ag_alice')).toMatchObject({
      status: 'failed',
      error: 'stopped: agent collaboration was turned off',
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(turns).toHaveLength(2);
  expect(orchestrator.hasPausedWakes()).toBe(false);
  expect(
    (await readSessionAgents(projectRoot, SESSION)).squads?.['sq_crew']
      ?.pendingWakeRunIds,
  ).toBeUndefined();
});

it('keeps concurrent snapshots and mentions waiting for an in-progress recovery', async () => {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_codex_old',
      agentId: 'builtin:codex',
      status: 'running',
      triggerRecordIds: ['codex:old'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
    });
  });
  const sessionFile = getSessionAgentsFilePath(projectRoot, SESSION);
  const sessionsDir = path.dirname(sessionFile);
  await fs.chmod(sessionsDir, 0o000);
  const { orchestrator } = harness({
    codexCwd: () => projectRoot,
    collaborationEnabled: () => false,
  });
  const store = await import(
    '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js'
  );
  const originalRead = store.readSessionAgents;
  let releaseRead: (() => void) | undefined;
  let markReadStarted: (() => void) | undefined;
  const readStarted = new Promise<void>((resolve) => {
    markReadStarted = resolve;
  });
  let holdNextRead = true;
  const readSpy = vi
    .spyOn(store, 'readSessionAgents')
    .mockImplementation(async (workspaceCwd, sessionId) => {
      if (holdNextRead) {
        holdNextRead = false;
        markReadStarted!();
        await new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
      }
      return originalRead(workspaceCwd, sessionId);
    });
  try {
    await expect(orchestrator.ready()).rejects.toMatchObject({ status: 503 });
    await fs.chmod(sessionsDir, 0o755);
    const recovery = orchestrator.ready();
    await readStarted;
    let snapshotDone = false;
    const snapshot = orchestrator.snapshot(SESSION).then((frames) => {
      snapshotDone = true;
      return frames;
    });
    let mentionDone = false;
    const mention = orchestrator
      .mention(SESSION, {
        text: '@codex concurrent',
        clientMessageId: 'm-concurrent',
        builtinCodex: true,
      })
      .finally(() => {
        mentionDone = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(snapshotDone).toBe(false);
    expect(mentionDone).toBe(false);

    releaseRead!();
    await recovery;
    await expect(snapshot).resolves.toEqual([
      expect.objectContaining({ runId: 'sr_codex_old' }),
    ]);
    const mentioned = await mention;
    await vi.waitFor(async () => {
      const frames = await orchestrator.snapshot(SESSION);
      expect(frames.map((frame) => frame.runId)).toEqual(
        expect.arrayContaining(['sr_codex_old', mentioned.runs[0]!.runId]),
      );
      const disk = await readSessionAgents(projectRoot, SESSION);
      expect(disk.runs.map((run) => run.id)).toEqual(
        expect.arrayContaining(['sr_codex_old', mentioned.runs[0]!.runId]),
      );
    });
  } finally {
    releaseRead?.();
    readSpy.mockRestore();
    await fs.chmod(sessionsDir, 0o755).catch(() => {});
  }
});

it('keeps pending Codex answers and publishes the final answer on completion', async () => {
  let failWrites = true;
  const { bridge, orchestrator } = harness({
    codexCwd: () => projectRoot,
    getAdapter: (program) => ({
      program,
      async runTurn(input) {
        input.onEvent({ type: 'text_delta', text: 'initial answer' });
        return { status: 'completed', outputText: 'corrected answer' };
      },
    }),
  });
  const original = bridge.appendExternalRecord.getMockImplementation()!;
  bridge.appendExternalRecord.mockImplementation(async (sessionId, request) => {
    if (request.kind === 'agent_message' && failWrites) {
      throw new Error('disk full');
    }
    return original(sessionId, request);
  });
  const result = await orchestrator.mention(SESSION, {
    text: '@codex answer',
    clientMessageId: 'm-answer',
    builtinCodex: true,
  });
  const runId = result.runs[0]!.runId;
  await vi.waitFor(
    async () => {
      const frames = await orchestrator.snapshot(SESSION);
      expect(frames.find((frame) => frame.runId === runId)).toMatchObject({
        status: 'completed',
        recorded: false,
        outputText: 'corrected answer',
      });
    },
    { timeout: 2_000 },
  );
  expect(orchestrator.hasLiveBuiltinRuns()).toBe(true);
  failWrites = false;
  await vi.waitFor(
    async () => {
      const file = await readSessionAgents(projectRoot, SESSION);
      expect(file.runs.find((run) => run.id === runId)?.recorded).toBe(true);
    },
    { timeout: 2_000 },
  );
  await vi.waitFor(() => expect(orchestrator.hasLiveBuiltinRuns()).toBe(false));
});

it('keeps unclaimed remote queue entries when collaboration turns off', async () => {
  let collaboration = true;
  const { orchestrator } = harness({
    readAgents: async () => [remote],
    collaborationEnabled: () => collaboration,
  });
  await orchestrator.ready();
  const { runs } = await orchestrator.mention(SESSION, {
    text: '@remote work',
    clientMessageId: 'm-remote',
  });
  const runId = runs[0]!.runId;
  await vi.waitFor(async () =>
    expect((await orchestrator.liveRuns()).map((run) => run.runId)).toContain(
      runId,
    ),
  );

  collaboration = false;
  await orchestrator.stopCollaborationRuns();
  expect(await orchestrator.liveRuns()).toEqual([]);
  expect(
    (await readSessionAgents(projectRoot, SESSION)).runs.find(
      (run) => run.id === runId,
    )?.status,
  ).toBe('queued');

  collaboration = true;
  await orchestrator.ready();
  expect((await orchestrator.liveRuns()).map((run) => run.runId)).toContain(
    runId,
  );
  expect(
    (await readSessionAgents(projectRoot, SESSION)).runs.find(
      (run) => run.id === runId,
    )?.status,
  ).toBe('queued');
});

it('holds a built-in retry in flight and rechecks running state before replacing', async () => {
  let blockRecords = false;
  let releaseRecords: (() => void) | undefined;
  const { bridge, turns, orchestrator } = harness({
    codexCwd: () => projectRoot,
    loadRecords: async () => {
      if (blockRecords) {
        await new Promise<void>((resolve) => {
          releaseRecords = resolve;
        });
      }
      return bridge.records;
    },
  });
  const first = await orchestrator.mention(SESSION, {
    text: '@codex retry me',
    clientMessageId: 'm-retry',
    builtinCodex: true,
  });
  await vi.waitFor(() => expect(turns).toHaveLength(1));
  turns[0]!.finish({ status: 'failed', error: 'boom' });
  const originalRunId = first.runs[0]!.runId;
  await vi.waitFor(async () => {
    const file = await readSessionAgents(projectRoot, SESSION);
    expect(file.runs.find((run) => run.id === originalRunId)?.status).toBe(
      'failed',
    );
  });

  blockRecords = true;
  const retry = orchestrator.retry(SESSION, originalRunId);
  await vi.waitFor(() => expect(releaseRecords).toBeDefined());
  expect(orchestrator.hasLiveBuiltinRuns()).toBe(true);
  await orchestrator.dispose();
  releaseRecords!();
  await expect(retry).rejects.toMatchObject({
    status: 503,
    code: 'orchestrator_stopped',
  });
  expect(
    (await readSessionAgents(projectRoot, SESSION)).runs.some(
      (run) => run.retryOf === originalRunId,
    ),
  ).toBe(false);
});

const crewOptions = {
  codexCwd: () => projectRoot,
  readAgents: async () => [lead, alice],
  readSquads: async () => [squad],
  recordWatchMs: 50,
};
async function waitPending(
  file: Awaited<ReturnType<typeof readSessionAgents>>,
  aliceRunId: string,
) {
  expect(file.runs.find((run) => run.id === aliceRunId)?.recorded).toBe(true);
  expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toEqual([aliceRunId]);
  await new Promise((resolve) => setTimeout(resolve, 100));
}
async function runToggleScan(start: boolean, next: boolean, runId: string) {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: runId,
      agentId: 'builtin:codex',
      status: 'running',
      triggerRecordIds: ['codex:scan'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
    });
  });
  const file = getSessionAgentsFilePath(projectRoot, SESSION);
  const dir = path.dirname(file);
  await fs.chmod(dir, 0o000);
  let collaboration = start;
  const { orchestrator } = harness({
    codexCwd: () => projectRoot,
    collaborationEnabled: () => collaboration,
  });
  try {
    await expect(orchestrator.ready()).rejects.toMatchObject({ status: 503 });
    await fs.chmod(dir, 0o755);
    const store = await import(
      '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js'
    );
    const original = store.readSessionAgents;
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const readStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let hold = true;
    const spy = vi
      .spyOn(store, 'readSessionAgents')
      .mockImplementation(async (cwd, id) => {
        if (hold) {
          hold = false;
          started!();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return original(cwd, id);
      });
    try {
      const scan = orchestrator.ready();
      await readStarted;
      const snapshot = orchestrator.snapshot(SESSION);
      collaboration = next;
      release!();
      await scan;
      expect(orchestrator.hasUnrecoveredSession(SESSION)).toBe(false);
      await expect(snapshot).resolves.toEqual([
        expect.objectContaining({ runId }),
      ]);
      await expect(orchestrator.snapshot(SESSION)).resolves.toEqual([
        expect.objectContaining({ runId }),
      ]);
    } finally {
      spy.mockRestore();
      release?.();
    }
  } finally {
    await fs.chmod(dir, 0o755).catch(() => {});
  }
}
it('keeps recovery state consistent when collaboration toggles mid-scan', async () => {
  await runToggleScan(false, true, 'sr_codex_on');
});
async function startPendingCrew(
  mode: 'deferred' | 'watch' | 'failOnce',
  recordWatchMs = 50,
  now: () => number = Date.now,
) {
  const bridge = new FakeBridge();
  let releaseWrite: (() => void) | undefined;
  const control = {
    collaboration: true,
    failWrites: true,
    agents: [lead, alice] as WorkspaceAgent[],
    squads: [squad],
  };
  const { turns, orchestrator } = harness(
    {
      ...crewOptions,
      recordWatchMs,
      now,
      readAgents: async () => control.agents,
      readSquads: async () => control.squads,
      collaborationEnabled: () => control.collaboration,
    },
    bridge,
  );
  const original = bridge.appendExternalRecord.getMockImplementation()!;
  let deferred = mode !== 'watch';
  bridge.appendExternalRecord.mockImplementation(async (sessionId, request) => {
    if (
      request.kind === 'agent_message' &&
      request.payload.author.agentId === 'ag_alice'
    ) {
      if (mode === 'watch') {
        if (control.failWrites) throw new Error('disk full');
      } else if (deferred) {
        deferred = false;
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        if (mode === 'failOnce') throw new Error('write failed');
        return { sessionId, recordId: '', created: true, deferred: true };
      }
    }
    return original(sessionId, request);
  });
  await orchestrator.ready();
  await orchestrator.mention(SESSION, {
    text: '@crew fix it',
    clientMessageId: 'm-crew',
  });
  const turn = async (agentId: string) => {
    await vi.waitFor(() =>
      expect(turns.some((item) => item.context.agentId === agentId)).toBe(true),
    );
    return turns.find((item) => item.context.agentId === agentId)!;
  };
  (await turn('ag_lead')).finish({ outputText: '@alice fix it' });
  const aliceTurn = await turn('ag_alice');
  const aliceRunId = (await readSessionAgents(projectRoot, SESSION)).runs.find(
    (run) => run.agentId === 'ag_alice',
  )!.id;
  aliceTurn.finish({ outputText: 'Fixed.' });
  if (mode === 'watch') {
    // Wait for the first failed write before changing collaboration state.
    await vi.waitFor(async () => {
      const file = await readSessionAgents(projectRoot, SESSION);
      expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toEqual([aliceRunId]);
    });
  } else {
    await vi.waitFor(() => expect(releaseWrite).toBeDefined());
  }
  return {
    bridge,
    turns,
    orchestrator,
    aliceRunId,
    control,
    releaseWrite: () => releaseWrite?.(),
  };
}
const waitRun = async (aliceRunId: string) =>
  vi.waitFor(async () =>
    waitPending(await readSessionAgents(projectRoot, SESSION), aliceRunId),
  );
it('flushes paused wakes after a quick off/on without a teardown tick', async () => {
  const first = await startPendingCrew('watch');
  first.control.collaboration = false;
  first.control.failWrites = false;
  await waitRun(first.aliceRunId);
  expect(first.turns).toHaveLength(2);
  first.control.collaboration = true;
  expect(first.orchestrator.hasPausedWakes()).toBe(true);
  await first.orchestrator.ready();
  await vi.waitFor(() => expect(first.turns).toHaveLength(3));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(first.turns).toHaveLength(3);
});
it('defers a member wake when its first write crosses collaboration off', async () => {
  const run = await startPendingCrew('deferred');
  run.control.collaboration = false;
  await run.orchestrator.stopCollaborationRuns();
  run.releaseWrite();
  await waitRun(run.aliceRunId);
  expect(run.turns).toHaveLength(2);
  run.control.collaboration = true;
  await run.orchestrator.ready();
  await vi.waitFor(() => expect(run.turns).toHaveLength(3));
});
it.each(['watch', 'failOnce'] as const)(
  'restores a persisted pending wake after a restart (%s)',
  async (mode) => {
    const first = await startPendingCrew(mode);
    first.control.collaboration = false;
    await first.orchestrator.stopCollaborationRuns();
    first.control.failWrites = false;
    first.releaseWrite();
    await waitRun(first.aliceRunId);
    await first.orchestrator.dispose();
    const second = harness(
      { ...crewOptions, collaborationEnabled: () => true },
      first.bridge,
    );
    await second.orchestrator.ready();
    await vi.waitFor(() => expect(second.turns).toHaveLength(1));
    expect(second.turns[0]!.context.agentId).toBe('ag_lead');
    await vi.waitFor(async () => {
      const file = await readSessionAgents(projectRoot, SESSION);
      expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toBeUndefined();
    });
  },
);
it('clears Codex preview and fails running steps on recorded cancel', async () => {
  let releaseWrite: (() => void) | undefined;
  const step = (status: 'running' | 'failed') =>
    ({ type: 'step', step: { id: 's1', title: 'e', status } }) as const;
  const { bridge, orchestrator } = harness({
    codexCwd: () => projectRoot,
    getAdapter: (program) => ({
      program,
      runTurn(input) {
        input.onEvent({ type: 'text_delta', text: 'commentary partial' });
        input.onEvent(step('running'));
        return new Promise<AgentAdapterTurnResult>((resolve) =>
          input.signal.addEventListener(
            'abort',
            () => {
              input.onEvent(step('failed'));
              resolve({ status: 'cancelled', outputText: '' });
            },
            { once: true },
          ),
        );
      },
    }),
  });
  const original = bridge.appendExternalRecord.getMockImplementation()!;
  bridge.appendExternalRecord.mockImplementation(async (sessionId, request) => {
    if (request.kind === 'agent_message') {
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
    }
    return original(sessionId, request);
  });
  const runId = (
    await orchestrator.mention(SESSION, {
      text: '@codex work',
      clientMessageId: 'm-step',
      builtinCodex: true,
    })
  ).runs[0]!.runId;
  const frameOf = async () =>
    (await orchestrator.snapshot(SESSION)).find((f) => f.runId === runId);
  await vi.waitFor(async () =>
    expect((await frameOf())?.steps?.[0]?.status).toBe('running'),
  );
  await orchestrator.cancel(SESSION, runId);
  await vi.waitFor(() => expect(releaseWrite).toBeDefined());
  expect(await frameOf()).toMatchObject({
    status: 'cancelled',
    recorded: false,
    outputText: '',
    steps: [expect.objectContaining({ status: 'failed' })],
  });
  releaseWrite!();
  await vi.waitFor(() => {
    const payload = bridge.records.find((r) => r.subtype === 'agent_message')
      ?.systemPayload as
      | { displayText?: string; steps?: Array<{ status: string }> }
      | undefined;
    expect(payload?.displayText).toBe('');
    expect(payload?.steps?.[0]?.status).toBe('failed');
  });
});
it('clears Codex preview when the adapter throws', async () => {
  const { bridge, orchestrator } = harness({
    codexCwd: () => projectRoot,
    getAdapter: (program) => ({
      program,
      runTurn: (input) => {
        input.onEvent({ type: 'text_delta', text: 'commentary partial' });
        return Promise.reject(new Error('adapter crashed'));
      },
    }),
  });
  await orchestrator.mention(SESSION, {
    text: '@codex work',
    clientMessageId: 'm-throw',
    builtinCodex: true,
  });
  await vi.waitFor(() => {
    const payload = bridge.records.at(-1)?.systemPayload as
      | { displayText?: string; status?: string }
      | undefined;
    expect(payload).toMatchObject({ status: 'failed', displayText: '' });
  });
});
it('adopts builtin runs when collaboration turns off mid-scan', async () => {
  await runToggleScan(true, false, 'sr_codex_off');
});

it('keeps a paused wake when a Codex turn finishes before recovery flushes it', async () => {
  const run = await startPendingCrew('deferred', 60_000);
  await run.orchestrator.mention(SESSION, {
    text: '@codex later',
    clientMessageId: 'm-codex',
    builtinCodex: true,
  });
  await vi.waitFor(() =>
    expect(
      run.turns.some((turn) => turn.context.agentId === 'builtin:codex'),
    ).toBe(true),
  );
  run.control.collaboration = false;
  await run.orchestrator.stopCollaborationRuns();
  run.releaseWrite();
  await vi.waitFor(async () =>
    expect(
      (await readSessionAgents(projectRoot, SESSION)).squads?.['sq_crew'],
    ).toMatchObject({ active: true, pendingWakeRunIds: [run.aliceRunId] }),
  );
  run.control.collaboration = true;
  run.turns
    .find((turn) => turn.context.agentId === 'builtin:codex')!
    .finish({ outputText: 'codex done' });
  await vi.waitFor(async () => {
    const file = await readSessionAgents(projectRoot, SESSION);
    expect(
      file.runs.find((item) => item.agentId === 'builtin:codex')?.status,
    ).toBe('completed');
    expect(file.squads?.['sq_crew']).toMatchObject({
      active: true,
      pendingWakeRunIds: [run.aliceRunId],
    });
  });
  await run.orchestrator.ready();
  await vi.waitFor(() => expect(run.turns).toHaveLength(4));
  expect(
    run.turns.filter((turn) => turn.context.agentId === 'ag_lead'),
  ).toHaveLength(2);
});

it('parks a paused wake whose leader is unavailable until it returns', async () => {
  const run = await startPendingCrew('watch');
  run.control.collaboration = false;
  run.control.failWrites = false;
  await waitRun(run.aliceRunId);
  run.control.agents = [alice];
  run.control.collaboration = true;
  const stdio = await import('../support/utils/stdioHelpers.js');
  const write = vi.spyOn(stdio, 'writeStderrLine').mockImplementation(() => {});
  try {
    await run.orchestrator.ready();
    expect(write).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('parked until'),
    );
  } finally {
    write.mockRestore();
  }
  expect(run.orchestrator.hasPendingCollaborationRecovery()).toBe(false);
  expect(run.orchestrator.hasPausedWakes()).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(run.turns).toHaveLength(2);
  let file = await readSessionAgents(projectRoot, SESSION);
  expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toEqual([run.aliceRunId]);
  expect(file.runs.filter((item) => item.agentId === 'ag_lead')).toHaveLength(
    1,
  );
  run.control.agents = [lead, alice];
  await run.orchestrator.ready();
  await vi.waitFor(() => expect(run.turns).toHaveLength(3));
  await vi.waitFor(async () => {
    file = await readSessionAgents(projectRoot, SESSION);
    expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toBeUndefined();
  });
});

it('drops recorded pending wakes when the leader is disabled at restart', async () => {
  const first = await startPendingCrew('watch');
  first.control.collaboration = false;
  first.control.failWrites = false;
  await waitRun(first.aliceRunId);
  await first.orchestrator.dispose();
  let agents: WorkspaceAgent[] = [alice];
  const second = harness(
    {
      ...crewOptions,
      readAgents: async () => agents,
      collaborationEnabled: () => true,
    },
    first.bridge,
  );
  await second.orchestrator.ready();
  await vi.waitFor(async () => {
    const file = await readSessionAgents(projectRoot, SESSION);
    expect(file.squads?.['sq_crew']?.active).toBe(false);
    expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toBeUndefined();
  });
  agents = [lead, alice];
  const mentioned = await second.orchestrator.mention(SESSION, {
    text: '@lead private',
    clientMessageId: 'm-private',
  });
  await vi.waitFor(() => expect(second.turns).toHaveLength(1));
  expect(second.turns[0]!.input.prompt).not.toContain('<squad_briefing');
  const file = await readSessionAgents(projectRoot, SESSION);
  expect(
    file.runs.find((item) => item.id === mentioned.runs[0]?.runId)?.squadId,
  ).toBeUndefined();
});

it('retries waking a leader when reading the conversation fails once', async () => {
  const first = await startPendingCrew('watch');
  first.control.collaboration = false;
  first.control.failWrites = false;
  await waitRun(first.aliceRunId);
  await first.orchestrator.dispose();
  let reads = 0;
  const second = harness(
    {
      ...crewOptions,
      collaborationEnabled: () => true,
      loadRecords: async () => {
        reads += 1;
        if (reads === 1) throw new Error('conversation busy');
        return first.bridge.records;
      },
    },
    first.bridge,
  );
  await second.orchestrator.ready();
  await vi.waitFor(() => expect(second.turns).toHaveLength(1));
  expect(second.turns[0]!.context.agentId).toBe('ag_lead');
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(second.orchestrator.hasPendingCollaborationRecovery()).toBe(false);
  const settledReads = reads;
  await second.orchestrator.ready();
  await second.orchestrator.snapshot(SESSION);
  second.orchestrator.sweep();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(reads).toBe(settledReads);
  expect(second.turns).toHaveLength(1);
  const file = await readSessionAgents(projectRoot, SESSION);
  expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toBeUndefined();
});

it('keeps a squad waiting while a member reply is written and rescanned', async () => {
  const corrupt = getSessionAgentsFilePath(projectRoot, OTHER_SESSION);
  await updateSessionAgents(projectRoot, OTHER_SESSION, (file) => {
    file.runs.push({
      id: 'sr_other',
      agentId: 'builtin:codex',
      status: 'running',
      triggerRecordIds: ['codex:other'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
    });
  });
  await fs.chmod(corrupt, 0o000);
  const bridge = new FakeBridge();
  let releaseWrite: (() => void) | undefined;
  let writes = 0;
  const { turns, orchestrator } = harness({ ...crewOptions }, bridge);
  const original = bridge.appendExternalRecord.getMockImplementation()!;
  bridge.appendExternalRecord.mockImplementation(async (sessionId, request) => {
    if (
      request.kind === 'agent_message' &&
      request.payload.author.agentId === 'ag_alice'
    ) {
      writes += 1;
      if (writes === 1) {
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        throw new Error('disk full');
      }
    }
    return original(sessionId, request);
  });
  try {
    await orchestrator.ready();
    await orchestrator.mention(SESSION, {
      text: '@crew fix it',
      clientMessageId: 'm-crew',
    });
    const turn = async (agentId: string) => {
      await vi.waitFor(() =>
        expect(turns.some((item) => item.context.agentId === agentId)).toBe(
          true,
        ),
      );
      return turns.find((item) => item.context.agentId === agentId)!;
    };
    (await turn('ag_lead')).finish({ outputText: '@alice fix it' });
    (await turn('ag_alice')).finish({ outputText: 'Fixed.' });
    await vi.waitFor(() => expect(releaseWrite).toBeDefined());
    const aliceRunId = (
      await readSessionAgents(projectRoot, SESSION)
    ).runs.find((item) => item.agentId === 'ag_alice')!.id;
    const frames = await orchestrator.snapshot(SESSION);
    expect(frames.filter((frame) => frame.runId === aliceRunId)).toHaveLength(
      1,
    );
    const during = await readSessionAgents(projectRoot, SESSION);
    expect(during.squads?.['sq_crew']?.active).toBe(true);
    expect(during.squads?.['sq_crew']?.outstandingRunIds).toContain(aliceRunId);
    releaseWrite!();
    await vi.waitFor(async () => {
      const file = await readSessionAgents(projectRoot, SESSION);
      expect(file.runs.find((item) => item.id === aliceRunId)?.recorded).toBe(
        true,
      );
      expect(file.squads?.['sq_crew']?.active).toBe(true);
      expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toBeUndefined();
    });
    await vi.waitFor(() =>
      expect(
        turns.filter((item) => item.context.agentId === 'ag_lead'),
      ).toHaveLength(2),
    );
    expect(
      bridge.records.filter(
        (record) =>
          record.subtype === 'agent_message' &&
          (record.systemPayload as { author?: { agentId?: string } }).author
            ?.agentId === 'ag_alice',
      ),
    ).toHaveLength(1);
  } finally {
    await fs.chmod(corrupt, 0o644).catch(() => {});
  }
});

it('keeps builtin Codex recoverable when the startup roster read fails', async () => {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_codex_roster',
      agentId: 'builtin:codex',
      status: 'running',
      triggerRecordIds: ['codex:roster'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
    });
  });
  let now = 1_000_000;
  let rosterReadable = false;
  const { orchestrator, turns } = harness({
    now: () => now,
    codexCwd: () => projectRoot,
    collaborationEnabled: () => true,
    readAgents: async () => {
      if (!rosterReadable) throw new Error('roster busy');
      return [];
    },
  });
  const stdio = await import('../support/utils/stdioHelpers.js');
  const write = vi.spyOn(stdio, 'writeStderrLine').mockImplementation(() => {});
  try {
    await expect(orchestrator.ready()).resolves.toBeUndefined();
    await expect(orchestrator.snapshot(SESSION)).resolves.toEqual([
      expect.objectContaining({
        runId: 'sr_codex_roster',
        status: 'failed',
        retryable: true,
      }),
    ]);
    await expect(orchestrator.cancel(SESSION, 'sr_codex_roster')).resolves.toBe(
      true,
    );
    await expect(orchestrator.stopAll(SESSION, 'all')).resolves.toEqual([]);
    const mentioned = await orchestrator.mention(SESSION, {
      text: '@codex hi',
      clientMessageId: 'm-retry',
      builtinCodex: true,
    });
    expect(mentioned.runs).toHaveLength(1);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(orchestrator.hasPendingCollaborationRecovery()).toBe(true);
    rosterReadable = true;
    now += 1001;
    await expect(orchestrator.ready()).resolves.toBeUndefined();
    expect(orchestrator.hasPendingCollaborationRecovery()).toBe(false);
  } finally {
    write.mockRestore();
  }
});

it('reruns recovery for a joining result request when collaboration turns on mid-scan', async () => {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_remote_a',
      agentId: remote.id,
      status: 'running',
      triggerRecordIds: ['rec-a'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
      lease: {
        hostId: 'h1',
        leaseId: 'LA',
        attempt: 1,
        expiresAt: Date.now() + 60_000,
        lastSequence: 0,
      },
    });
  });
  const corrupt = getSessionAgentsFilePath(projectRoot, OTHER_SESSION);
  await updateSessionAgents(projectRoot, OTHER_SESSION, (file) => {
    file.runs.push({
      id: 'sr_codex_b',
      agentId: 'builtin:codex',
      status: 'running',
      triggerRecordIds: ['codex:b'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
    });
  });
  await fs.chmod(corrupt, 0o000);
  let collaboration = false;
  const { bridge, orchestrator } = harness({
    codexCwd: () => projectRoot,
    readAgents: async () => [remote],
    collaborationEnabled: () => collaboration,
  });
  await orchestrator.ready();
  const store = await import(
    '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js'
  );
  const original = store.readSessionAgents;
  let release: (() => void) | undefined;
  let started: (() => void) | undefined;
  const readStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let hold = true;
  const spy = vi
    .spyOn(store, 'readSessionAgents')
    .mockImplementation(async (cwd, id) => {
      if (hold && id === OTHER_SESSION) {
        hold = false;
        started!();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return original(cwd, id);
    });
  try {
    const scan = orchestrator.ready();
    await readStarted;
    const late = orchestrator.ready().then(() =>
      orchestrator.completeHostTurn('h1', {
        sessionId: SESSION,
        runId: 'sr_remote_a',
        attempt: 1,
        leaseId: 'LA',
        result: { status: 'completed', outputText: 'late answer' },
      }),
    );
    await fs.chmod(corrupt, 0o644);
    collaboration = true;
    release!();
    await scan;
    await expect(late).resolves.toEqual({ ok: true });
    expect(
      bridge.records.find(
        (record) =>
          record.subtype === 'agent_message' &&
          (record.systemPayload as { displayText?: string }).displayText ===
            'late answer',
      ),
    ).toBeDefined();
    expect(orchestrator.hasUnrecoveredSession(OTHER_SESSION)).toBe(false);
  } finally {
    spy.mockRestore();
    release?.();
    await fs.chmod(corrupt, 0o644).catch(() => {});
  }
});

it('bounds repeated recovery passes when a session file stays unreadable', async () => {
  await updateSessionAgents(projectRoot, SESSION, () => {});
  const file = getSessionAgentsFilePath(projectRoot, SESSION);
  await fs.chmod(file, 0o000);
  const store = await import(
    '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js'
  );
  let reads = 0;
  const spy = vi
    .spyOn(store, 'readSessionAgents')
    .mockRejectedValue(new Error('EIO'));
  const now = 1_000_000;
  const { orchestrator } = harness({
    readAgents: async () => {
      reads += 1;
      return [remote];
    },
    collaborationEnabled: () => true,
    now: () => now,
  });
  try {
    await orchestrator.ready();
    expect(reads).toBe(1);
    await orchestrator.snapshot(OTHER_SESSION);
    expect(reads).toBe(2);
    await orchestrator.snapshot(OTHER_SESSION);
    expect(reads).toBe(2);
    expect(orchestrator.hasPendingCollaborationRecovery()).toBe(true);
  } finally {
    spy.mockRestore();
    await fs.chmod(file, 0o644).catch(() => {});
  }
});

it('stops only roster runs for the roster scope and only Codex for codex', async () => {
  const { turns, orchestrator } = harness({
    codexCwd: () => projectRoot,
    readAgents: async () => [lead, alice],
    readSquads: async () => [squad],
    collaborationEnabled: () => true,
  });
  await orchestrator.ready();
  await orchestrator.mention(SESSION, {
    text: '@crew fix it',
    clientMessageId: 'm-crew-scope',
  });
  await orchestrator.mention(SESSION, {
    text: '@codex hi',
    clientMessageId: 'm-codex-scope',
    builtinCodex: true,
  });
  await vi.waitFor(() => expect(turns).toHaveLength(2));
  const live = await orchestrator.liveRuns();
  const codexRun = live.find((run) => run.agentId === 'builtin:codex');
  const namedRun = live.find((run) => run.agentId !== 'builtin:codex');
  expect(codexRun).toBeDefined();
  expect(namedRun).toBeDefined();
  expect(await orchestrator.stopAll(SESSION, 'roster')).toEqual([
    namedRun!.runId,
  ]);
  expect((await orchestrator.liveRuns()).map((run) => run.runId)).toEqual([
    codexRun!.runId,
  ]);
  expect(await orchestrator.stopAll(SESSION, 'codex')).toEqual([
    codexRun!.runId,
  ]);
  expect(await orchestrator.liveRuns()).toEqual([]);
});

it('ends a running managed-host run when collaboration stops', async () => {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_managed',
      agentId: remote.id,
      status: 'running',
      triggerRecordIds: ['rec-managed'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
      lease: {
        hostId: 'h1',
        leaseId: 'LM',
        attempt: 1,
        expiresAt: Date.now() + 60_000,
        lastSequence: 0,
      },
    });
  });
  let collaboration = true;
  const { orchestrator } = harness({
    readAgents: async () => [remote],
    collaborationEnabled: () => collaboration,
  });
  await orchestrator.ready();
  expect((await orchestrator.liveRuns()).map((run) => run.runId)).toEqual([
    'sr_managed',
  ]);
  collaboration = false;
  await orchestrator.stopCollaborationRuns();
  expect(orchestrator.renewLease('h1', 'sr_managed', 1, 'LM').ok).toBe(false);
  collaboration = true;
  await orchestrator.ready();
  expect(await orchestrator.liveRuns()).toEqual([]);
  const run = (await readSessionAgents(projectRoot, SESSION)).runs.find(
    (item) => item.id === 'sr_managed',
  );
  expect(run).toMatchObject({
    status: 'offline',
    error: 'stopped: agent collaboration was turned off',
    recorded: false,
  });
  expect(run?.lease).toBeUndefined();
});

it('keeps a parked wake for an unrecorded reply through forced recovery', async () => {
  const run = await startPendingCrew('deferred', 60_000);
  run.control.collaboration = false;
  await run.orchestrator.stopCollaborationRuns();
  run.releaseWrite();
  await vi.waitFor(async () =>
    expect(
      (await readSessionAgents(projectRoot, SESSION)).squads?.['sq_crew']
        ?.pendingWakeRunIds,
    ).toEqual([run.aliceRunId]),
  );
  run.control.agents = [alice];
  run.control.collaboration = true;
  await run.orchestrator.ready();
  let file = await readSessionAgents(projectRoot, SESSION);
  expect(file.runs.find((item) => item.id === run.aliceRunId)?.recorded).toBe(
    false,
  );
  expect(file.squads?.['sq_crew']?.active).toBe(true);
  expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toEqual([run.aliceRunId]);
  run.control.agents = [lead, alice];
  await run.orchestrator.ready();
  await vi.waitFor(() => expect(run.turns).toHaveLength(3));
  await vi.waitFor(async () => {
    file = await readSessionAgents(projectRoot, SESSION);
    expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toBeUndefined();
  });
});

it('loads the conversation once for several recorded pending wakes', async () => {
  const first = await startPendingCrew('watch');
  first.control.collaboration = false;
  first.control.failWrites = false;
  await waitRun(first.aliceRunId);
  await first.orchestrator.dispose();
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_second_wake',
      agentId: alice.id,
      status: 'completed',
      triggerRecordIds: ['rec-second'],
      chainDepth: 1,
      createdAt: 1,
      startedAt: 2,
      endedAt: 3,
      attempts: 1,
      recorded: true,
    });
    const engagement = file.squads?.['sq_crew'];
    if (engagement) {
      engagement.pendingWakeRunIds = [first.aliceRunId, 'sr_second_wake'];
    }
  });
  let loads = 0;
  const second = harness(
    {
      ...crewOptions,
      readAgents: async () => [
        { ...lead, execution: { mode: 'managed-host', hostIds: ['h1'] } },
        alice,
      ],
      collaborationEnabled: () => true,
      loadRecords: async () => {
        loads += 1;
        return [
          ...first.bridge.records,
          {
            uuid: 'rec-second',
            type: 'user',
            subtype: 'agent_message',
            systemPayload: {
              runId: 'sr_second_wake',
              displayText: 'Second',
              author: { agentId: alice.id, name: alice.name },
            },
          },
        ];
      },
    },
    first.bridge,
  );
  await second.orchestrator.ready();
  expect(loads).toBe(1);
});

it('clears persisted pending wake ids on stopAll after a failed transcript restore', async () => {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_owed',
      agentId: alice.id,
      status: 'completed',
      triggerRecordIds: ['rec-owed'],
      chainDepth: 1,
      createdAt: 1,
      startedAt: 2,
      endedAt: 3,
      attempts: 1,
      recorded: true,
    });
    file.squads = {
      sq_crew: {
        startedByRecordId: 'rec-owed',
        leaderAgentId: lead.id,
        active: true,
        outstandingRunIds: [],
        pendingWakeRunIds: ['sr_owed'],
      },
    };
  });
  const { turns, orchestrator } = harness({
    ...crewOptions,
    collaborationEnabled: () => true,
    loadRecords: async () => {
      throw new Error('transcript unavailable');
    },
  });
  await orchestrator.ready();
  let file = await readSessionAgents(projectRoot, SESSION);
  expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toEqual(['sr_owed']);
  await orchestrator.stopAll(SESSION, 'all');
  file = await readSessionAgents(projectRoot, SESSION);
  expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toBeUndefined();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(turns).toHaveLength(0);
});

it('drops parked wakes when stopping all runs', async () => {
  const run = await startPendingCrew('watch');
  run.control.collaboration = false;
  run.control.failWrites = false;
  await waitRun(run.aliceRunId);
  expect(run.orchestrator.hasPausedWakes()).toBe(true);
  await run.orchestrator.stopAll(SESSION, 'all');
  expect(run.orchestrator.hasPausedWakes()).toBe(false);
  run.control.collaboration = true;
  await run.orchestrator.ready();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(run.turns).toHaveLength(2);
  const file = await readSessionAgents(projectRoot, SESSION);
  expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toBeUndefined();
});

it('drops a recorded pending wake when its reply is missing from the transcript', async () => {
  const first = await startPendingCrew('watch');
  first.control.collaboration = false;
  first.control.failWrites = false;
  await waitRun(first.aliceRunId);
  await first.orchestrator.dispose();
  const second = harness(
    {
      ...crewOptions,
      collaborationEnabled: () => true,
      loadRecords: async () => [],
    },
    first.bridge,
  );
  await second.orchestrator.ready();
  await vi.waitFor(async () => {
    const file = await readSessionAgents(projectRoot, SESSION);
    expect(file.squads?.['sq_crew']?.active).toBe(false);
    expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toBeUndefined();
  });
  expect(second.turns).toHaveLength(0);
  expect(second.orchestrator.hasPendingCollaborationRecovery()).toBe(false);
});

it('does not apply the built-in scan backoff to newly enabled Host results', async () => {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_leased',
      agentId: remote.id,
      status: 'running',
      triggerRecordIds: ['rec'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
      lease: {
        hostId: 'h1',
        leaseId: 'L',
        attempt: 1,
        expiresAt: 60000,
        lastSequence: 0,
      },
    });
  });
  const file = getSessionAgentsFilePath(projectRoot, OTHER_SESSION);
  await updateSessionAgents(projectRoot, OTHER_SESSION, () => {});
  await fs.chmod(file, 0);
  let enabled = false;
  const { orchestrator, bridge } = harness({
    now: () => 1000,
    readAgents: async () => [remote],
    collaborationEnabled: () => enabled,
  });
  try {
    await orchestrator.ready();
    await orchestrator.ready();
    expect(orchestrator.hasUnrecoveredSession(OTHER_SESSION)).toBe(true);
  } finally {
    await fs.chmod(file, 0o644);
  }
  enabled = true;
  await orchestrator.ready();
  const lease = {
    sessionId: SESSION,
    runId: 'sr_leased',
    attempt: 1,
    leaseId: 'L',
  };
  expect(
    orchestrator.acceptHostEvents('h1', {
      ...lease,
      sequence: 1,
      events: [{ type: 'text_delta', text: 'Hi' }],
    }),
  ).toMatchObject({ ok: true });
  expect(
    await orchestrator.completeHostTurn('h1', {
      ...lease,
      result: { status: 'completed', outputText: 'done' },
    }),
  ).toEqual({ ok: true });
  expect(bridge.records).toHaveLength(1);
});

it('does not renew a removed Host lease on a still-remote agent', async () => {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_removed',
      agentId: remote.id,
      status: 'running',
      triggerRecordIds: ['rec'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
      lease: {
        hostId: 'h2',
        leaseId: 'L',
        attempt: 1,
        expiresAt: 60000,
        lastSequence: 0,
      },
    });
  });
  const { orchestrator } = harness({ readAgents: async () => [remote] });
  expect(await orchestrator.snapshot(SESSION)).toMatchObject([
    { status: 'offline', retryable: true },
  ]);
  expect(await orchestrator.liveRuns()).toEqual([]);
  await vi.waitFor(async () => {
    const [run] = (await readSessionAgents(projectRoot, SESSION)).runs;
    expect(run?.status).toBe('offline');
    expect(run?.lease).toBeUndefined();
  });
});

it('marks a removed Host lease offline after its only Host made the agent local', async () => {
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    file.runs.push({
      id: 'sr_removed_local',
      agentId: remote.id,
      status: 'running',
      triggerRecordIds: ['rec'],
      chainDepth: 0,
      createdAt: 1,
      startedAt: 2,
      attempts: 1,
      lease: {
        hostId: 'h2',
        leaseId: 'L',
        attempt: 1,
        expiresAt: 60000,
        lastSequence: 0,
      },
    });
  });
  const { orchestrator } = harness({
    readAgents: async () => [
      { ...remote, execution: { mode: 'local' as const } },
    ],
  });
  expect(await orchestrator.snapshot(SESSION)).toMatchObject([
    {
      status: 'offline',
      error: SESSION_AGENT_HOST_REMOVED_ERROR,
      retryable: true,
    },
  ]);
  expect(await orchestrator.liveRuns()).toEqual([]);
  await vi.waitFor(async () => {
    const [run] = (await readSessionAgents(projectRoot, SESSION)).runs;
    expect(run?.status).toBe('offline');
    expect(run?.lease).toBeUndefined();
  });
});

it('never records a remote Codex preview on coordinator cancellation', async () => {
  const { orchestrator, bridge } = harness({
    readAgents: async () => [
      {
        ...remote,
        execution: { mode: 'managed-host', hostIds: ['h1'], provider: 'codex' },
      },
    ],
  });
  await orchestrator.mention(SESSION, {
    text: '@remote do it',
    clientMessageId: 'm',
  });
  const { runId, attempt, leaseId } = (await orchestrator.pickupForHost('h1', [
    'codex',
  ]))!;
  expect(
    orchestrator.acceptHostEvents('h1', {
      sessionId: SESSION,
      runId,
      attempt,
      leaseId,
      sequence: 1,
      events: [{ type: 'text_delta', text: 'Partial reply' }],
    }),
  ).toMatchObject({ ok: true });
  await orchestrator.cancel(SESSION, runId);
  expect(bridge.records.at(-1)?.systemPayload).toMatchObject({
    status: 'cancelled',
    displayText: '',
  });
});

it.each(['stop leader', 'stop member', 'disable', 'concurrent Codex'] as const)(
  'handles a reply still being written during %s',
  async (action) => {
    let enabled = true;
    const { orchestrator, bridge, turns } = harness({
      ...crewOptions,
      collaborationEnabled: () => enabled,
      readAgents: async () => (enabled ? [lead, alice] : []),
    });
    const member = action === 'stop member';
    const author = member ? alice : lead;
    const append = bridge.appendExternalRecord.getMockImplementation()!;
    let release: (() => void) | undefined;
    bridge.appendExternalRecord.mockImplementation(
      async (sessionId, request) => {
        if (
          !release &&
          request.kind === 'agent_message' &&
          request.payload.author.agentId === author.id
        ) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return append(sessionId, request);
      },
    );
    await orchestrator.mention(SESSION, {
      text: '@crew work',
      clientMessageId: 'm',
    });
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    turns[0]!.finish({ outputText: '@alice work' });
    if (member) {
      await vi.waitFor(() => expect(turns).toHaveLength(2));
      turns[1]!.finish({ outputText: 'done' });
    }
    await vi.waitFor(() => expect(release).toBeDefined());
    const read = () => readSessionAgents(projectRoot, SESSION);
    if (action === 'concurrent Codex') {
      await orchestrator.mention(SESSION, {
        text: '@codex quick',
        builtinCodex: true,
        clientMessageId: 'other',
      });
      await vi.waitFor(() => expect(turns).toHaveLength(2));
      turns[1]!.finish({ outputText: 'ok' });
      await vi.waitFor(async () =>
        expect((await read()).runs.at(-1)?.recorded).toBe(true),
      );
      expect((await read()).squads?.['sq_crew']?.active).toBe(true);
    } else if (action === 'disable') {
      enabled = false;
      await orchestrator.stopCollaborationRuns();
    } else {
      expect(await orchestrator.stopAll(SESSION)).toHaveLength(1);
    }
    release!();
    await vi.waitFor(async () =>
      expect(
        (await read()).runs.find((r) => r.agentId === author.id)?.recorded,
      ).toBe(true),
    );
    if (action === 'concurrent Codex') {
      await vi.waitFor(() => expect(turns).toHaveLength(3));
      turns[2]!.finish({ outputText: 'done' });
      await vi.waitFor(() => expect(turns[3]?.context.agentId).toBe(lead.id));
    } else {
      expect((await read()).runs).toHaveLength(member ? 2 : 1);
      expect(await orchestrator.liveRuns()).toEqual([]);
    }
  },
);

it('drains two parked wakes in one session without closing the second squad', async () => {
  const other = { ...lead, id: 'ag_other', name: 'other' };
  const bob = { ...alice, id: 'ag_bob', name: 'bob' };
  const secondSquad = {
    ...squad,
    id: 'sq_two',
    name: 'two',
    leaderAgentId: other.id,
    members: [{ agentId: bob.id }],
  };
  const bridge = new FakeBridge();
  let now = 0;
  const control = { collaboration: true, failWrites: true };
  const { orchestrator, turns } = harness(
    {
      codexCwd: () => projectRoot,
      readAgents: async () => [lead, alice, other, bob],
      readSquads: async () => [squad, secondSquad],
      recordWatchMs: 10,
      now: () => now,
      collaborationEnabled: () => control.collaboration,
    },
    bridge,
  );
  const original = bridge.appendExternalRecord.getMockImplementation()!;
  bridge.appendExternalRecord.mockImplementation(async (sessionId, request) => {
    if (
      control.failWrites &&
      request.kind === 'agent_message' &&
      (request.payload.author.agentId === alice.id ||
        request.payload.author.agentId === bob.id)
    ) {
      throw new Error('disk full');
    }
    return original(sessionId, request);
  });
  const turnFor = async (agentId: string) => {
    await vi.waitFor(() =>
      expect(turns.some((turn) => turn.context.agentId === agentId)).toBe(true),
    );
    return turns.filter((turn) => turn.context.agentId === agentId).at(-1)!;
  };
  await orchestrator.ready();
  await orchestrator.mention(SESSION, {
    text: '@crew fix',
    clientMessageId: 'm-crew-two',
  });
  (await turnFor(lead.id)).finish({ outputText: '@alice fix' });
  (await turnFor(alice.id)).finish({ outputText: 'alice done' });
  await orchestrator.mention(SESSION, {
    text: '@two fix',
    clientMessageId: 'm-two',
  });
  (await turnFor(other.id)).finish({ outputText: '@bob fix' });
  (await turnFor(bob.id)).finish({ outputText: 'bob done' });
  await vi.waitFor(async () => {
    const file = await readSessionAgents(projectRoot, SESSION);
    expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toHaveLength(1);
    expect(file.squads?.['sq_two']?.pendingWakeRunIds).toHaveLength(1);
  });
  control.collaboration = false;
  now = RECORD_WATCH_MAX_MS + 1;
  const pausedWakes = (orchestrator as unknown as { pausedWakes: unknown[] })
    .pausedWakes;
  await vi.waitFor(() => expect(pausedWakes).toHaveLength(2));
  control.collaboration = true;
  await orchestrator.ready();
  await vi.waitFor(() => {
    expect(
      turns.filter((turn) => turn.context.agentId === lead.id),
    ).toHaveLength(2);
    expect(
      turns.filter((turn) => turn.context.agentId === other.id),
    ).toHaveLength(2);
  });
  await vi.waitFor(async () => {
    const file = await readSessionAgents(projectRoot, SESSION);
    expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toBeUndefined();
    expect(file.squads?.['sq_two']?.pendingWakeRunIds).toBeUndefined();
  });
});

it('keeps parked wakes recoverable when a flush roster read fails', async () => {
  const bridge = new FakeBridge();
  let failWrites = true;
  let collaboration = true;
  let failFlushReads = false;
  let allowFirstRead = 0;
  const { orchestrator, turns } = harness(
    {
      ...crewOptions,
      recordWatchMs: 10,
      collaborationEnabled: () => collaboration,
      readAgents: async () => {
        if (failFlushReads) {
          if (allowFirstRead > 0) {
            allowFirstRead -= 1;
            return [lead, alice];
          }
          throw new Error('roster busy');
        }
        return [lead, alice];
      },
    },
    bridge,
  );
  const original = bridge.appendExternalRecord.getMockImplementation()!;
  bridge.appendExternalRecord.mockImplementation(async (sessionId, request) => {
    if (
      failWrites &&
      request.kind === 'agent_message' &&
      request.payload.author.agentId === alice.id
    ) {
      throw new Error('disk full');
    }
    return original(sessionId, request);
  });
  const turnFor = async (agentId: string) => {
    await vi.waitFor(() =>
      expect(turns.some((turn) => turn.context.agentId === agentId)).toBe(true),
    );
    return turns.filter((turn) => turn.context.agentId === agentId).at(-1)!;
  };
  await orchestrator.ready();
  await orchestrator.mention(SESSION, {
    text: '@crew fix it',
    clientMessageId: 'm-flush-roster',
  });
  (await turnFor(lead.id)).finish({ outputText: '@alice fix it' });
  (await turnFor(alice.id)).finish({ outputText: 'Fixed.' });
  const aliceRunId = (await readSessionAgents(projectRoot, SESSION)).runs.find(
    (run) => run.agentId === alice.id,
  )!.id;
  await vi.waitFor(async () => {
    const file = await readSessionAgents(projectRoot, SESSION);
    expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toEqual([aliceRunId]);
  });
  collaboration = false;
  failWrites = false;
  await vi.waitFor(() => expect(orchestrator.hasPausedWakes()).toBe(true));
  failFlushReads = true;
  allowFirstRead = 1;
  collaboration = true;
  await expect(orchestrator.ready()).resolves.toBeUndefined();
  expect(orchestrator.hasPausedWakes()).toBe(true);
  expect(orchestrator.hasPendingCollaborationRecovery()).toBe(true);
  expect(turns.filter((turn) => turn.context.agentId === lead.id)).toHaveLength(
    1,
  );
  failFlushReads = false;
  await expect(orchestrator.ready()).resolves.toBeUndefined();
  await vi.waitFor(() =>
    expect(
      turns.filter((turn) => turn.context.agentId === lead.id),
    ).toHaveLength(2),
  );
  expect(orchestrator.hasPausedWakes()).toBe(false);
  expect(orchestrator.hasPendingCollaborationRecovery()).toBe(false);
});

it('does not start a mentioned agent after stopAll during its record write', async () => {
  const { orchestrator, bridge, turns } = harness({
    ...crewOptions,
    collaborationEnabled: () => true,
  });
  const append = bridge.appendExternalRecord.getMockImplementation()!;
  let release: (() => void) | undefined;
  let holding = false;
  bridge.appendExternalRecord.mockImplementation(async (sessionId, request) => {
    if (!holding && request.kind === 'agent_mention') {
      holding = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return append(sessionId, request);
  });
  expect(await orchestrator.stopAll(SESSION, 'all')).toEqual([]);
  const mention = orchestrator.mention(SESSION, {
    text: '@alice do it',
    clientMessageId: 'm-stop',
  });
  await vi.waitFor(() => expect(release).toBeDefined());
  expect(await orchestrator.stopAll(SESSION, 'all')).toEqual([]);
  release!();
  await expect(mention).rejects.toMatchObject({
    status: 503,
    code: 'mention_stopped',
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(turns).toHaveLength(0);
  expect((await readSessionAgents(projectRoot, SESSION)).runs).toHaveLength(0);
  const retried = await orchestrator.mention(SESSION, {
    text: '@alice do it',
    clientMessageId: 'm-stop',
  });
  expect(retried.runs).toHaveLength(1);
  await vi.waitFor(() => expect(turns).toHaveLength(1));
});

it('does not start a mentioned agent when stopAll lands during the ready wait', async () => {
  const { orchestrator, turns } = harness({
    ...crewOptions,
    collaborationEnabled: () => true,
    readAgents: async () => [lead, alice],
  });
  let releaseReady: (() => void) | undefined;
  let readyCall = 0;
  const ready = vi.spyOn(orchestrator, 'ready').mockImplementation(async () => {
    readyCall += 1;
    if (readyCall === 1) {
      await new Promise<void>((resolve) => {
        releaseReady = resolve;
      });
    }
  });
  try {
    const mention = orchestrator.mention(SESSION, {
      text: '@alice do it',
      clientMessageId: 'm-stop-ready',
    });
    await vi.waitFor(() => expect(releaseReady).toBeDefined());
    await orchestrator.stopAll(SESSION, 'all');
    releaseReady!();
    await expect(mention).rejects.toMatchObject({
      status: 503,
      code: 'mention_stopped',
    });
    expect(turns).toHaveLength(0);
  } finally {
    ready.mockRestore();
  }
});

it('does not start a mentioned agent when collaboration turns off during its record write', async () => {
  let enabled = true;
  const { orchestrator, bridge, turns } = harness({
    ...crewOptions,
    collaborationEnabled: () => enabled,
    readAgents: async () => (enabled ? [lead, alice] : []),
  });
  const append = bridge.appendExternalRecord.getMockImplementation()!;
  let release: (() => void) | undefined;
  let holding = false;
  bridge.appendExternalRecord.mockImplementation(async (sessionId, request) => {
    if (!holding && request.kind === 'agent_mention') {
      holding = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return append(sessionId, request);
  });
  const mention = orchestrator.mention(SESSION, {
    text: '@alice do it',
    clientMessageId: 'm-stop-off',
  });
  await vi.waitFor(() => expect(release).toBeDefined());
  enabled = false;
  await orchestrator.stopCollaborationRuns();
  enabled = true;
  release!();
  await expect(mention).rejects.toMatchObject({
    status: 503,
    code: 'agent_collaboration_disabled',
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(turns).toHaveLength(0);
  expect((await readSessionAgents(projectRoot, SESSION)).runs).toHaveLength(0);
});

it('does not dispatch a stopped reply mention after collaboration is re-enabled', async () => {
  let enabled = true;
  const { orchestrator, bridge, turns } = harness({
    ...crewOptions,
    collaborationEnabled: () => enabled,
    readAgents: async () => (enabled ? [lead, alice] : []),
  });
  const append = bridge.appendExternalRecord.getMockImplementation()!;
  let release: (() => void) | undefined;
  let holding = false;
  bridge.appendExternalRecord.mockImplementation(async (sessionId, request) => {
    if (
      !holding &&
      request.kind === 'agent_message' &&
      request.payload.author.agentId === lead.id
    ) {
      holding = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return append(sessionId, request);
  });
  await orchestrator.mention(SESSION, {
    text: '@crew work',
    clientMessageId: 'm',
  });
  await vi.waitFor(() => expect(turns).toHaveLength(1));
  turns[0]!.finish({ outputText: '@alice work' });
  await vi.waitFor(() => expect(release).toBeDefined());
  enabled = false;
  await orchestrator.stopCollaborationRuns();
  enabled = true;
  release!();
  await vi.waitFor(async () => {
    const file = await readSessionAgents(projectRoot, SESSION);
    expect(file.runs.find((run) => run.agentId === lead.id)?.recorded).toBe(
      true,
    );
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(turns).toHaveLength(1);
  expect(
    (await readSessionAgents(projectRoot, SESSION)).runs.some(
      (run) => run.agentId === alice.id,
    ),
  ).toBe(false);
});

it('settles an independent squad even with a wake parked in the same session', async () => {
  // A later recovery tick force-settles all squads. Keep the backoff in
  // effect so the assertion measures settlement by the second leader.
  const { control, orchestrator, turns, aliceRunId } = await startPendingCrew(
    'watch',
    50,
    () => 10_000,
  );
  control.collaboration = false;
  control.failWrites = false;
  await waitRun(aliceRunId);
  const other = { ...lead, id: 'ag_other', name: 'other' };
  control.agents = [alice, other];
  control.squads.push({
    ...squad,
    id: 'sq_two',
    name: 'two',
    leaderAgentId: other.id,
  });
  control.collaboration = true;
  await orchestrator.ready();
  await orchestrator.ready();
  expect(orchestrator.hasPausedWakes()).toBe(true);
  await orchestrator.mention(SESSION, {
    text: '@two status',
    clientMessageId: 'second',
  });
  await vi.waitFor(() => expect(turns).toHaveLength(3));
  turns[2]!.finish({ outputText: 'done' });
  const file = await vi.waitFor(async () => {
    const saved = await readSessionAgents(projectRoot, SESSION);
    expect(saved.runs.find((run) => run.agentId === other.id)?.recorded).toBe(
      true,
    );
    return saved;
  });
  expect(orchestrator.hasPausedWakes()).toBe(true);
  expect(file.squads?.['sq_two']?.active).toBe(false);
  expect(file.squads?.['sq_crew']?.pendingWakeRunIds).toEqual([aliceRunId]);
});
