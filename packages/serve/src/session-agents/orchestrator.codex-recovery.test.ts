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
import type {
  AgentAdapterTurnInput,
  AgentAdapterTurnResult,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import type { ConversationRecordLike } from '@qwen-code/qwen-code-core/agents/session-agents/conversation-delta.js';
import {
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

it('retries a deferred Codex mention once its record lands', async () => {
  const { orchestrator, bridge, turns } = harness({
    codexCwd: () => projectRoot,
  });
  bridge.busy = true;
  const post = {
    text: '@codex deferred task',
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
  expect(turns[1]!.input.prompt).toBe('deferred task');
  turns[1]!.finish({ outputText: 'done' });
});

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
