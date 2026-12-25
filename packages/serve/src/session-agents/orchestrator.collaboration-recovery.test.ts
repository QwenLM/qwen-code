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

function harness(extra: Partial<SessionAgentOrchestratorOptions> = {}) {
  const bridge = new FakeBridge();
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
  const sessionsDir = path.dirname(
    getSessionAgentsFilePath(projectRoot, SESSION),
  );
  await fs.chmod(sessionsDir, 0o000);
  const { orchestrator } = harness({
    codexCwd: () => projectRoot,
    collaborationEnabled: () => false,
  });
  try {
    await expect(orchestrator.ready()).rejects.toMatchObject({
      status: 503,
      code: 'session_agents_recovering',
      message: 'Session agent state is still recovering; retry shortly.',
    });
    await fs.chmod(sessionsDir, 0o755);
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
});
