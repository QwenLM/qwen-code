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
import {
  readSessionAgents,
  updateSessionAgents,
} from '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js';
import { SessionAgentEventHub } from './events.js';
import {
  SessionAgentOrchestrator,
  type SessionAgentBridge,
} from './orchestrator.js';

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const alice: WorkspaceAgent = {
  id: 'ag_alice',
  name: 'alice',
  createdAt: 1,
  execution: { mode: 'local', provider: 'claude' },
};

class FakeBridge {
  records: Array<{ uuid: string; type: string; subtype: string }> = [];
  private next = 0;
  private readonly keys = new Map<string, string>();

  appendExternalRecord = vi.fn(
    async (sessionId: string, request: { recordKey: string; kind: string }) => {
      const existing = this.keys.get(request.recordKey);
      if (existing) return { sessionId, recordId: existing, created: false };
      const uuid = `rec-${++this.next}`;
      this.keys.set(request.recordKey, uuid);
      this.records.push({ uuid, type: 'user', subtype: request.kind });
      return { sessionId, recordId: uuid, created: true };
    },
  );

  resumeSession = vi.fn(async () => ({}));
}

let runtimeDir: string;
let projectRoot: string;
const created: SessionAgentOrchestrator[] = [];

beforeEach(async () => {
  runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mention-replay-'));
  projectRoot = path.join(runtimeDir, 'project');
  Storage.setRuntimeBaseDir(runtimeDir);
});

afterEach(async () => {
  for (const orchestrator of created.splice(0)) await orchestrator.dispose();
  await new Promise((resolve) => setTimeout(resolve, 50));
  Storage.setRuntimeBaseDir(null);
  await fs.rm(runtimeDir, { recursive: true, force: true, maxRetries: 3 });
});

function makeOrchestrator(bridge: FakeBridge) {
  const turns: string[] = [];
  const orchestrator = new SessionAgentOrchestrator({
    workspaceCwd: projectRoot,
    bridge: bridge as unknown as SessionAgentBridge,
    hub: new SessionAgentEventHub(0),
    chainLimit: () => 0,
    readAgents: async () => [alice],
    readSquads: async () => [],
    loadRecords: async () => [],
    getAdapter: (program, context) => ({
      program,
      runTurn: async () => {
        turns.push(context.agentId);
        return { status: 'completed', outputText: 'done' };
      },
    }),
    startTimers: false,
    recordWatchMs: 5,
    collaborationEnabled: () => true,
  });
  created.push(orchestrator);
  return { orchestrator, turns };
}

it('does not answer a mention again after its run was trimmed from the file', async () => {
  const bridge = new FakeBridge();
  const post = { text: '@alice hello', clientMessageId: 'm_trim' };
  const first = makeOrchestrator(bridge);
  const { runs } = await first.orchestrator.mention(SESSION, post);
  await vi.waitFor(async () => {
    const file = await readSessionAgents(projectRoot, SESSION);
    expect(file.runs.find((run) => run.id === runs[0]!.runId)?.recorded).toBe(
      true,
    );
    expect(file.admittedMentionKeys).toContain('mention:m_trim');
  });
  await updateSessionAgents(projectRoot, SESSION, (file) => {
    const base = Date.now() + 10_000;
    for (let i = 0; i < 55; i += 1) {
      file.runs.push({
        id: `sr_fill_${i}`,
        agentId: alice.id,
        status: 'completed',
        triggerRecordIds: [`rec_fill_${i}`],
        chainDepth: 0,
        createdAt: base + i,
        startedAt: base + i,
        endedAt: base + i,
        attempts: 1,
        recorded: true,
      });
    }
  });
  const trimmed = await readSessionAgents(projectRoot, SESSION);
  expect(trimmed.runs.some((run) => run.id === runs[0]!.runId)).toBe(false);
  expect(trimmed.admittedMentionKeys).toContain('mention:m_trim');

  const second = makeOrchestrator(bridge);
  const replay = await second.orchestrator.mention(SESSION, post);
  expect(replay.runs).toEqual([]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(second.turns).toEqual([]);
  expect((await readSessionAgents(projectRoot, SESSION)).runs).toHaveLength(50);
});
