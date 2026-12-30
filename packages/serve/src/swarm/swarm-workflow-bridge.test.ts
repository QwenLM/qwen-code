/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { ClientMcpSenderRegistry } from '../acp-http/client-mcp-sender-registry.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  SWARM_MCP_SERVER_NAME,
  SwarmOrchestrator,
  SwarmWorkflowVerificationError,
  validateWorkflowItems,
  verifyInputIdSetEquality,
  type SwarmLiveOrPersistedSnapshot,
  type SwarmWorkflowDispatchFactory,
  type SwarmWorktreeOperations,
} from './index.js';

interface FakeEventStream {
  push(event: BridgeEvent): void;
  close(): void;
  iterable: AsyncIterable<BridgeEvent>;
}

function createFakeEventStream(): FakeEventStream {
  const queue: BridgeEvent[] = [];
  let closed = false;
  let notify: (() => void) | null = null;
  const wake = () => {
    notify?.();
    notify = null;
  };
  return {
    push(event: BridgeEvent) {
      queue.push(event);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            while (queue.length === 0 && !closed) {
              await new Promise<void>((resolve) => {
                notify = resolve;
              });
            }
            if (queue.length > 0) {
              return { value: queue.shift()!, done: false };
            }
            return { value: undefined as unknown as BridgeEvent, done: true };
          },
        };
      },
    },
  };
}

function createFakeRuntime(
  baseDir: string,
  workspaceCwd: string,
  memberCandidateTokensBySession: Record<string, number> = {},
) {
  let spawnCounter = 0;
  const streams = new Map<string, FakeEventStream>();
  const registry = new ClientMcpSenderRegistry();

  const ensureStream = (sessionId: string) => {
    let s = streams.get(sessionId);
    if (!s) {
      s = createFakeEventStream();
      streams.set(sessionId, s);
    }
    return s;
  };

  const runtime = {
    workspaceId: 'ws-workflow-test',
    workspaceCwd,
    sessionRuntimeBaseDir: baseDir,
    primary: true,
    trusted: true,
    clientMcpSenderRegistry: registry,
    bridge: {
      spawnOrAttach: vi.fn(async () => {
        const sessionId = `worker-session-${++spawnCounter}`;
        ensureStream(sessionId);
        return { sessionId, currentCwd: workspaceCwd };
      }),
      sendPrompt: vi.fn(async () => ({ stopReason: 'end_turn' })),
      addSessionRuntimeMcpServer: vi.fn(async () => ({ added: true })),
      removeSessionRuntimeMcpServer: vi.fn(async () => ({ removed: true })),
      subscribeEvents: vi.fn(
        (sessionId: string) => ensureStream(sessionId).iterable,
      ),
      cancelSession: vi.fn(async () => {}),
      closeSession: vi.fn(async (sessionId: string) => {
        streams.get(sessionId)?.close();
      }),
      getSessionStatsStatus: vi.fn(async (sessionId: string) => ({
        v: 1,
        sessionId,
        workspaceCwd,
        sessionStartTimeMs: 0,
        durationMs: 0,
        promptCount: 1,
        models: {
          'test-model': {
            api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 },
            tokens: {
              prompt: 100,
              candidates: memberCandidateTokensBySession[sessionId] ?? 0,
              total: 100 + (memberCandidateTokensBySession[sessionId] ?? 0),
              cached: 0,
              thoughts: 0,
            },
          },
        },
        sources: [],
        tools: {
          totalCalls: 0,
          totalSuccess: 0,
          totalFail: 0,
          totalDurationMs: 0,
          byName: {},
        },
        files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
        skills: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      })),
    },
  } as unknown as WorkspaceRuntime;

  return {
    runtime,
    registry,
    streams,
    ensureStream,
    memberCandidateTokensBySession,
  };
}

const noopWorktreeOps: SwarmWorktreeOperations = {
  createWorktree: vi.fn(async () => {}),
  removeWorktree: vi.fn(async () => {}),
};

describe('Swarm workflow bridge — set-equality verification helpers', () => {
  it('passes when observed IDs match expected IDs regardless of order', () => {
    const diff = verifyInputIdSetEquality(['a', 'b', 'c'], ['c', 'a', 'b']);
    expect(diff).toEqual({
      expectedCount: 3,
      actualCount: 3,
      missingIds: [],
      unexpectedIds: [],
      duplicateIds: [],
      equal: true,
    });
  });

  it('catches same-length dropped+duplicated ID swaps (cannot be fooled by length)', () => {
    const diff = verifyInputIdSetEquality(['a', 'b', 'c'], ['a', 'a', 'c']);
    expect(diff.equal).toBe(false);
    expect(diff.missingIds).toEqual(['b']);
    expect(diff.duplicateIds).toEqual(['a']);
    expect(diff.unexpectedIds).toEqual([]);
  });

  it('catches same-length dropped+unexpected ID substitutions', () => {
    const diff = verifyInputIdSetEquality(['a', 'b'], ['a', 'z']);
    expect(diff.equal).toBe(false);
    expect(diff.missingIds).toEqual(['b']);
    expect(diff.unexpectedIds).toEqual(['z']);
    expect(diff.duplicateIds).toEqual([]);
  });

  it('rejects empty manifests, duplicate IDs, and prototype keys', () => {
    expect(() => validateWorkflowItems([])).toThrow(
      SwarmWorkflowVerificationError,
    );
    expect(() => validateWorkflowItems([{ id: 'x' }, { id: 'x' }])).toThrow(
      /duplicate=\[x\]/,
    );
    expect(() => validateWorkflowItems([{ id: 'toString' }])).toThrow(
      SwarmWorkflowVerificationError,
    );
    expect(() => validateWorkflowItems([{ id: '   ' }])).toThrow(
      SwarmWorkflowVerificationError,
    );
  });
});

describe('Hybrid Swarm Workflow Bridge (PR 3a)', () => {
  let tmpDir: string;
  let workspaceDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-wf-'));
    workspaceDir = path.join(tmpDir, 'workspace');
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('delegates an enumerable batch via coordinator MCP, verifies IDs, persists journal and team usage, and blocks workers', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceDir);
    const dispatchedSteps: string[] = [];
    const dispatchFactory: SwarmWorkflowDispatchFactory = ({ onTokens }) => ({
      dispatch: async (prompt, opts) => {
        const id = opts.stepId ?? opts.label ?? '';
        dispatchedSteps.push(id);
        onTokens(120, opts);
        return `audited:${id}:${prompt.length}`;
      },
    });

    const orchestrator = new SwarmOrchestrator(fake.runtime, {
      worktreeOps: noopWorktreeOps,
      workflowDispatchFactory: dispatchFactory,
    });
    const events: string[] = [];
    orchestrator.subscribe((ev) => events.push(ev.reason));

    const activated = (await orchestrator.activateSwarm('coord-wf-1', {
      title: 'Hybrid Audit',
      budgetTokens: 1000,
    })) as SwarmLiveOrPersistedSnapshot;

    const mcpDispatch = fake.registry.lookup(SWARM_MCP_SERVER_NAME)!;
    const coordCall = (payload: unknown) =>
      mcpDispatch(payload, { sessionId: 'coord-wf-1' });

    const wfResp = (await coordCall({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'swarm_workflow',
        arguments: {
          title: 'File Audit Batch',
          items: [
            { id: 'pkg-a', payload: { file: 'a.ts' } },
            { id: 'pkg-b', payload: { file: 'b.ts' } },
            { id: 'pkg-c', payload: { file: 'c.ts' } },
          ],
          script: `
            const out = await parallel(
              args.items.map((item) => async () => ({
                id: item.id,
                result: await agent('Audit ' + item.payload.file, { stepId: item.id }),
              })),
            );
            return out;
          `,
        },
      },
    })) as {
      result: {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent: {
          runId: string;
          results: Array<{ id: string; result: string }>;
          verification: {
            expectedCount: number;
            dispatchedCount: number;
            collectedCount: number;
          };
          usage: {
            outputTokens: number;
            teamTotalOutputTokens: number;
            teamBudgetTokens: number | null;
            remainingBudgetTokens: number | null;
          };
        };
      };
    };

    expect(wfResp.result.isError).toBeUndefined();
    expect(dispatchedSteps.sort()).toEqual(['pkg-a', 'pkg-b', 'pkg-c']);
    expect(wfResp.result.structuredContent.results.map((r) => r.id)).toEqual([
      'pkg-a',
      'pkg-b',
      'pkg-c',
    ]);
    expect(wfResp.result.structuredContent.verification).toEqual({
      expectedCount: 3,
      dispatchedCount: 3,
      collectedCount: 3,
    });
    expect(wfResp.result.structuredContent.usage).toEqual({
      outputTokens: 360,
      teamTotalOutputTokens: 360,
      teamBudgetTokens: 1000,
      remainingBudgetTokens: 640,
    });

    // Workflow journal is persisted under the Swarm's own directory.
    const journalPath = path.join(
      tmpDir,
      'swarms',
      'coord-wf-1',
      activated.swarmId,
      'workflows',
      `${wfResp.result.structuredContent.runId}.jsonl`,
    );
    const journalStat = await fs.stat(journalPath);
    expect(journalStat.isFile()).toBe(true);
    expect(journalStat.size).toBeGreaterThan(0);

    // Team usage is surfaced in both snapshot and swarm(action: "status").
    const snapshot = (await orchestrator.getSnapshot(
      'coord-wf-1',
    )) as SwarmLiveOrPersistedSnapshot;
    expect(snapshot.usage?.budgetTokens).toBe(1000);
    expect(snapshot.usage?.workflowOutputTokens).toBe(360);
    expect(snapshot.usage?.totalOutputTokens).toBe(360);
    expect(snapshot.usage?.workflowRuns).toHaveLength(1);
    expect(snapshot.usage?.workflowRuns[0]).toMatchObject({
      runId: wfResp.result.structuredContent.runId,
      title: 'File Audit Batch',
      itemCount: 3,
      dispatchedCount: 3,
      outputTokens: 360,
      status: 'completed',
    });

    const statusResp = (await coordCall({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'swarm', arguments: { action: 'status' } },
    })) as { result: { content: Array<{ text: string }> } };
    expect(statusResp.result.content[0]!.text).toContain(
      'Usage: 360 / 1000 output tokens (workflows: 360, peers: 0, runs: 1)',
    );

    expect(events).toContain('workflow_started');
    expect(events).toContain('workflow_completed');

    // Workers do not see swarm_workflow and cannot invoke it directly.
    await orchestrator.addWorkers(activated.swarmId, 'coordinator', {
      name: 'helper',
      brief: 'Assist',
    });
    const workerSessionId = (
      await orchestrator.getStatus(activated.swarmId, 'coordinator')
    ).members.find((m) => m.name === 'helper')!.sessionId!;

    const workerTools = (await mcpDispatch(
      { jsonrpc: '2.0', id: 12, method: 'tools/list' },
      { sessionId: workerSessionId },
    )) as { result: { tools: Array<{ name: string }> } };
    expect(workerTools.result.tools.map((t) => t.name)).not.toContain(
      'swarm_workflow',
    );

    const workerAttempt = (await mcpDispatch(
      {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'swarm_workflow',
          arguments: {
            items: [{ id: 'a' }],
            script: 'return [{ id: "a", result: "x" }];',
          },
        },
      },
      { sessionId: workerSessionId },
    )) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(workerAttempt.result.isError).toBe(true);
    expect(workerAttempt.result.content[0]!.text).toContain(
      'Only the Swarm Coordinator',
    );

    await orchestrator.dispose();
  });

  it('deterministically fails pre-dispatch when a script drops, duplicates, or invents an input ID', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceDir);
    const invokedIds: string[] = [];
    const dispatchFactory: SwarmWorkflowDispatchFactory = ({ onTokens }) => ({
      dispatch: async (_prompt, opts) => {
        invokedIds.push(opts.stepId ?? opts.label ?? '');
        onTokens(50, opts);
        return 'ok';
      },
    });

    const orchestrator = new SwarmOrchestrator(fake.runtime, {
      worktreeOps: noopWorktreeOps,
      workflowDispatchFactory: dispatchFactory,
    });
    const activated = (await orchestrator.activateSwarm('coord-wf-2', {
      title: 'Pre-dispatch Verification',
    })) as SwarmLiveOrPersistedSnapshot;

    // 1. Script silently drops item 'b' even though it fabricates a collected entry for 'b'.
    await expect(
      orchestrator.runWorkflowBatch(activated.swarmId, 'coordinator', {
        items: [{ id: 'a' }, { id: 'b' }],
        script: `
          const resA = await agent('Work a', { stepId: 'a' });
          return [
            { id: 'a', result: resA },
            { id: 'b', result: 'fabricated-without-dispatch' },
          ];
        `,
      }),
    ).rejects.toThrow(/pre_dispatch.*missing=\[b\]/);

    // 2. Script duplicates 'a' instead of dispatching 'b' (same count = 2):
    //    pre-dispatch rejects the duplicate BEFORE invoking the underlying dispatch a second time.
    invokedIds.length = 0;
    await expect(
      orchestrator.runWorkflowBatch(activated.swarmId, 'coordinator', {
        items: [{ id: 'a' }, { id: 'b' }],
        script: `
          await agent('Work a1', { stepId: 'a' });
          await agent('Work a2', { stepId: 'a' });
          return [{ id: 'a', result: '1' }, { id: 'b', result: '2' }];
        `,
      }),
    ).rejects.toThrow(/pre_dispatch.*duplicate=\[a\]/);
    expect(invokedIds).toEqual(['a']);

    // 3. Script dispatches an unknown ID 'z': rejected before underlying dispatch runs.
    invokedIds.length = 0;
    await expect(
      orchestrator.runWorkflowBatch(activated.swarmId, 'coordinator', {
        items: [{ id: 'a' }],
        script: `
          await agent('Work z', { stepId: 'z' });
          return [{ id: 'a', result: '1' }];
        `,
      }),
    ).rejects.toThrow(/pre_dispatch.*unexpected=\[z\]/);
    expect(invokedIds).toEqual([]);

    // Actual tokens spent before failure are still recorded in the Swarm ledger.
    const snapshot = (await orchestrator.getSnapshot(
      'coord-wf-2',
    )) as SwarmLiveOrPersistedSnapshot;
    expect(snapshot.usage?.workflowOutputTokens).toBe(100);
    expect(snapshot.usage?.workflowRuns.map((r) => r.status)).toEqual([
      'failed',
      'failed',
      'failed',
    ]);

    await orchestrator.dispose();
  });

  it('deterministically fails post-collection when returned results drop or duplicate an input ID', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceDir);
    const dispatchFactory: SwarmWorkflowDispatchFactory = ({ onTokens }) => ({
      dispatch: async (_prompt, opts) => {
        onTokens(40, opts);
        return `done:${opts.stepId}`;
      },
    });

    const orchestrator = new SwarmOrchestrator(fake.runtime, {
      worktreeOps: noopWorktreeOps,
      workflowDispatchFactory: dispatchFactory,
    });
    const activated = (await orchestrator.activateSwarm('coord-wf-3', {
      title: 'Post-collection Verification',
    })) as SwarmLiveOrPersistedSnapshot;

    // Dispatches both 'a' and 'b', but drops 'b' and duplicates 'a' in the returned array (length still 2!).
    await expect(
      orchestrator.runWorkflowBatch(activated.swarmId, 'coordinator', {
        items: [{ id: 'a' }, { id: 'b' }],
        script: `
          const a = await agent('Work a', { stepId: 'a' });
          await agent('Work b', { stepId: 'b' });
          return [
            { id: 'a', result: a },
            { id: 'a', result: a },
          ];
        `,
      }),
    ).rejects.toThrow(/post_collection.*missing=\[b\].*duplicate=\[a\]/);

    // Spend from both dispatched subagents is still accounted in team usage.
    const snapshot = (await orchestrator.getSnapshot(
      'coord-wf-3',
    )) as SwarmLiveOrPersistedSnapshot;
    expect(snapshot.usage?.workflowOutputTokens).toBe(80);
    expect(snapshot.usage?.workflowRuns[0]?.status).toBe('failed');

    await orchestrator.dispose();
  });

  it('enforces unified Swarm team budget across persistent members and sequential workflow runs', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceDir, {
      'coord-wf-4': 250,
    });
    let dispatches = 0;
    const dispatchFactory: SwarmWorkflowDispatchFactory = ({ onTokens }) => ({
      dispatch: async (_prompt, opts) => {
        dispatches += 1;
        onTokens(150, opts);
        return `ok:${opts.stepId}`;
      },
    });

    const orchestrator = new SwarmOrchestrator(fake.runtime, {
      worktreeOps: noopWorktreeOps,
      workflowDispatchFactory: dispatchFactory,
    });
    const activated = (await orchestrator.activateSwarm('coord-wf-4', {
      title: 'Unified Budget',
      budgetTokens: 500,
    })) as SwarmLiveOrPersistedSnapshot;

    // Coordinator already spent 250 tokens -> remaining team budget is 250.
    // First workflow spends 150 tokens -> succeeds (total 400 / 500).
    const first = await orchestrator.runWorkflowBatch(
      activated.swarmId,
      'coordinator',
      {
        items: [{ id: 'item-1' }],
        script: `
          const res = await agent('First', { stepId: 'item-1' });
          return { 'item-1': res };
        `,
      },
    );
    expect(first.usage).toEqual({
      outputTokens: 150,
      teamTotalOutputTokens: 400,
      teamBudgetTokens: 500,
      remainingBudgetTokens: 100,
    });

    // Second workflow has 2 sequential items (150 each); after the first item
    // pushes team spend to 550 >= 500, the second item is blocked by WorkflowBudgetExceededError.
    dispatches = 0;
    await expect(
      orchestrator.runWorkflowBatch(activated.swarmId, 'coordinator', {
        items: [{ id: 'item-2' }, { id: 'item-3' }],
        script: `
          const r2 = await agent('Second', { stepId: 'item-2' });
          const r3 = await agent('Third', { stepId: 'item-3' });
          return [{ id: 'item-2', result: r2 }, { id: 'item-3', result: r3 }];
        `,
      }),
    ).rejects.toThrow(/token budget exceeded/i);
    expect(dispatches).toBe(1);

    const snapshot = (await orchestrator.getSnapshot(
      'coord-wf-4',
    )) as SwarmLiveOrPersistedSnapshot;
    expect(snapshot.usage?.memberOutputTokens).toBe(250);
    expect(snapshot.usage?.workflowOutputTokens).toBe(300);
    expect(snapshot.usage?.totalOutputTokens).toBe(550);
    expect(snapshot.usage?.workflowRuns.map((r) => r.status)).toEqual([
      'completed',
      'budget_exceeded',
    ]);

    // A third workflow when team budget is already exhausted fails immediately with 0 dispatches.
    dispatches = 0;
    await expect(
      orchestrator.runWorkflowBatch(activated.swarmId, 'coordinator', {
        items: [{ id: 'item-4' }],
        script: `return [{ id: 'item-4', result: await agent('Fourth', { stepId: 'item-4' }) }];`,
      }),
    ).rejects.toThrow(/token budget exceeded/i);
    expect(dispatches).toBe(0);

    await orchestrator.dispose();
  });

  it('propagates Swarm stop/cancel to in-flight workflow runs and records cancelled status', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceDir);
    let signalObserved: AbortSignal | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const dispatchFactory: SwarmWorkflowDispatchFactory = ({
      signal,
      onTokens,
    }) => ({
      dispatch: async (_prompt, opts) => {
        signalObserved = signal;
        onTokens(35, opts);
        markStarted();
        return await new Promise<string>((_resolve, reject) => {
          if (signal.aborted) {
            reject(new DOMException('Cancelled', 'AbortError'));
            return;
          }
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('Cancelled', 'AbortError')),
            { once: true },
          );
        });
      },
    });

    const orchestrator = new SwarmOrchestrator(fake.runtime, {
      worktreeOps: noopWorktreeOps,
      workflowDispatchFactory: dispatchFactory,
    });
    const activated = (await orchestrator.activateSwarm('coord-wf-5', {
      title: 'Cancel Propagation',
    })) as SwarmLiveOrPersistedSnapshot;

    const runPromise = orchestrator.runWorkflowBatch(
      activated.swarmId,
      'coordinator',
      {
        items: [{ id: 'slow-1' }],
        script: `
          const res = await agent('Slow work', { stepId: 'slow-1' });
          return [{ id: 'slow-1', result: res }];
        `,
      },
    );

    await started;
    expect(signalObserved?.aborted).toBe(false);

    await orchestrator.stopSwarm('coord-wf-5');
    expect(signalObserved?.aborted).toBe(true);
    await expect(runPromise).rejects.toThrow(/abort|cancel/i);

    const persisted = (await orchestrator.getSnapshot(
      'coord-wf-5',
    )) as SwarmLiveOrPersistedSnapshot;
    expect(persisted.state).toBe('persisted');
    expect(persisted.usage?.workflowOutputTokens).toBe(35);
    expect(persisted.usage?.workflowRuns[0]?.status).toBe('cancelled');
  });

  it('rejects syntactically invalid scripts before recording a run and preserves item ids literally named "results"', async () => {
    const fake = createFakeRuntime(tmpDir, workspaceDir);
    const dispatchFactory: SwarmWorkflowDispatchFactory = ({ onTokens }) => ({
      dispatch: async (_prompt, opts) => {
        onTokens(10, opts);
        return `ok:${opts.stepId}`;
      },
    });
    const orchestrator = new SwarmOrchestrator(fake.runtime, {
      worktreeOps: noopWorktreeOps,
      workflowDispatchFactory: dispatchFactory,
    });
    const activated = (await orchestrator.activateSwarm('coord-wf-6', {
      title: 'Edge Cases',
    })) as SwarmLiveOrPersistedSnapshot;

    await expect(
      orchestrator.runWorkflowBatch(activated.swarmId, 'coordinator', {
        items: [{ id: 'a' }],
        script: 'return [;',
      }),
    ).rejects.toThrow(/Invalid Swarm workflow script/);

    const afterBadScript = (await orchestrator.getSnapshot(
      'coord-wf-6',
    )) as SwarmLiveOrPersistedSnapshot;
    expect(afterBadScript.usage?.workflowRuns).toHaveLength(0);

    const res = await orchestrator.runWorkflowBatch(
      activated.swarmId,
      'coordinator',
      {
        items: [{ id: 'results' }, { id: 'meta' }],
        script: `
          const r = await agent('R', { stepId: 'results' });
          const m = await agent('M', { stepId: 'meta' });
          return { results: r, meta: m };
        `,
      },
    );
    expect(res.results).toEqual([
      { id: 'results', result: 'ok:results' },
      { id: 'meta', result: 'ok:meta' },
    ]);

    await orchestrator.dispose();
  });
});
