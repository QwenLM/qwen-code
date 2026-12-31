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
  DEFAULT_SWARM_KV_WARMING_INTERVAL_MS,
  DEFAULT_SWARM_KV_WARMING_MIN_CONTEXT_TOKENS,
  SWARM_KV_WARMING_PROMPT,
  SwarmKvWarmingController,
  SwarmOrchestrator,
  normalizeKvCacheWarmingConfig,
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

function createKvWarmingFakeRuntime(baseDir: string, workspaceCwd: string) {
  let spawnCounter = 0;
  let coordinatorContextTokens = 48_000;
  const streams = new Map<string, FakeEventStream>();
  const btwCalls: Array<{
    sessionId: string;
    question: string;
    signal?: AbortSignal;
  }> = [];
  const registry = new ClientMcpSenderRegistry();

  const ensureStream = (sessionId: string) => {
    let s = streams.get(sessionId);
    if (!s) {
      s = createFakeEventStream();
      streams.set(sessionId, s);
    }
    return s;
  };

  let btwHandler:
    | ((
        sessionId: string,
        question: string,
        signal?: AbortSignal,
      ) => Promise<{ sessionId: string; answer: string | null }>)
    | undefined;

  const runtime = {
    workspaceId: 'ws-kv-warm',
    workspaceCwd,
    sessionRuntimeBaseDir: baseDir,
    primary: true,
    trusted: true,
    clientMcpSenderRegistry: registry,
    bridge: {
      spawnOrAttach: vi.fn(async () => {
        const sessionId = `worker-${++spawnCounter}`;
        ensureStream(sessionId);
        return { sessionId, currentCwd: workspaceCwd, workspaceCwd };
      }),
      sendPrompt: vi.fn(async () => ({ stopReason: 'end_turn' })),
      subscribeEvents: vi.fn(
        (sessionId: string) => ensureStream(sessionId).iterable,
      ),
      addSessionRuntimeMcpServer: vi.fn(async () => ({
        added: true,
        toolCount: 10,
      })),
      removeSessionRuntimeMcpServer: vi.fn(async () => ({ removed: true })),
      cancelSession: vi.fn(async () => {}),
      closeSession: vi.fn(async (sessionId: string) => {
        streams.get(sessionId)?.close();
      }),
      updateSessionMetadata: vi.fn(() => ({})),
      getSessionContextUsageStatus: vi.fn(async (sessionId: string) => ({
        v: 1,
        sessionId,
        workspaceCwd,
        usage: {
          modelName: 'qwen-main',
          totalTokens: coordinatorContextTokens,
          contextWindowSize: 200_000,
          breakdown: {
            systemPrompt: 2000,
            builtinTools: 3000,
            mcpTools: 1000,
            memoryFiles: 0,
            skills: 0,
            messages: Math.max(0, coordinatorContextTokens - 6000),
            freeSpace: 100_000,
            autocompactBuffer: 20_000,
          },
          builtinTools: [],
          mcpTools: [],
          memoryFiles: [],
          skills: [],
        },
        formattedText: '',
      })),
      generateSessionBtw: vi.fn(
        async (sessionId: string, question: string, signal?: AbortSignal) => {
          btwCalls.push({ sessionId, question, signal });
          if (btwHandler) {
            return btwHandler(sessionId, question, signal);
          }
          return { sessionId, answer: 'OK' };
        },
      ),
    },
  } as unknown as WorkspaceRuntime;

  return {
    runtime,
    streams,
    btwCalls,
    setCoordinatorContextTokens(tokens: number) {
      coordinatorContextTokens = tokens;
    },
    setBtwHandler(
      fn: (
        sessionId: string,
        question: string,
        signal?: AbortSignal,
      ) => Promise<{ sessionId: string; answer: string | null }>,
    ) {
      btwHandler = fn;
    },
  };
}

describe('SwarmKvWarmingController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('defaults to disabled with 240s interval and 32K token threshold', () => {
    const resolved = normalizeKvCacheWarmingConfig();
    expect(resolved).toEqual({
      enabled: false,
      intervalMs: DEFAULT_SWARM_KV_WARMING_INTERVAL_MS,
      minContextTokens: DEFAULT_SWARM_KV_WARMING_MIN_CONTEXT_TOKENS,
    });
    expect(() => normalizeKvCacheWarmingConfig({ intervalMs: 500 })).toThrow();
    expect(() =>
      normalizeKvCacheWarmingConfig({ minContextTokens: -1 }),
    ).toThrow();
  });

  it('warms periodically only above threshold, aborts in-flight probes on cancel, and leaves zero leaked timers', async () => {
    let eligible = true;
    let tokens = 40_000;
    const abortedSignals: boolean[] = [];
    let warmResolve: ((v: boolean) => void) | null = null;
    const warmContext = vi.fn(async (signal: AbortSignal) => {
      signal.addEventListener('abort', () => abortedSignals.push(true));
      if (warmResolve) {
        return new Promise<boolean>((resolve) => {
          warmResolve = resolve;
        });
      }
      return true;
    });

    const controller = new SwarmKvWarmingController({
      config: { enabled: true, intervalMs: 1_000, minContextTokens: 32_000 },
      isEligible: async () => eligible,
      readContextTokens: async () => tokens,
      warmContext,
    });

    controller.arm();
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(warmContext).toHaveBeenCalledTimes(1);
    expect(controller.getStatus()).toMatchObject({
      enabled: true,
      warmCount: 1,
      lastContextTokens: 40_000,
    });
    expect(vi.getTimerCount()).toBe(1);

    // Block next warm call in-flight and cancel immediately
    warmResolve = () => {};
    await vi.advanceTimersByTimeAsync(1_000);
    expect(warmContext).toHaveBeenCalledTimes(2);
    controller.cancel({ resetCycle: true });
    expect(abortedSignals).toEqual([true]);
    expect(vi.getTimerCount()).toBe(0);

    // Below threshold suppresses further polling until resetCycle
    warmResolve = null;
    tokens = 12_000;
    controller.arm();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(warmContext).toHaveBeenCalledTimes(2);
    expect(controller.getStatus().skippedBelowThresholdCount).toBe(1);
    expect(vi.getTimerCount()).toBe(0);

    // Re-arming without resetCycle stays suppressed
    controller.arm();
    expect(vi.getTimerCount()).toBe(0);

    // After wake (resetCycle) with grown context, warming resumes
    tokens = 50_000;
    controller.cancel({ resetCycle: true });
    controller.arm();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(warmContext).toHaveBeenCalledTimes(3);

    eligible = false;
    controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('backs off exponentially and stops after consecutive failures until next cycle', async () => {
    const warmContext = vi.fn(async () => false);
    const controller = new SwarmKvWarmingController({
      config: { enabled: true, intervalMs: 1_000, minContextTokens: 1_000 },
      isEligible: async () => true,
      readContextTokens: async () => 50_000,
      warmContext,
      maxConsecutiveFailures: 2,
    });

    controller.arm();
    // 1st failure at 1s -> next delay 2s
    await vi.advanceTimersByTimeAsync(1_000);
    expect(warmContext).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(warmContext).toHaveBeenCalledTimes(1);
    // 2nd failure at +2s -> hits cap (2) and stops scheduling
    await vi.advanceTimersByTimeAsync(1_000);
    expect(warmContext).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);

    controller.dispose();
  });
});

describe('SwarmOrchestrator gated parent KV-cache warming', () => {
  const realSetTimeout = globalThis.setTimeout;
  let tmpDir: string;
  let workspaceCwd: string;

  const waitForCondition = async (
    predicate: () => boolean | Promise<boolean>,
    timeoutMs = 2_000,
  ) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for async I/O condition');
  };

  beforeEach(async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-kv-warm-'));
    workspaceCwd = path.join(tmpDir, 'repo');
    await fs.mkdir(workspaceCwd, { recursive: true });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('remains disabled by default when kvCacheWarming is not opted in', async () => {
    const fake = createKvWarmingFakeRuntime(tmpDir, workspaceCwd);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord-off', { swarmId: 'kv-off' });
    await swarm.addWorkers('kv-off', 'coordinator', {
      name: 'worker',
      brief: 'Long task',
    });

    await vi.advanceTimersByTimeAsync(600_000);
    expect(fake.btwCalls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    await swarm.stopSwarm('coord-off');
  });

  it('warms a parked coordinator only while workers are active above threshold, and stops cleanly on wake, worker idle, or stop', async () => {
    const fake = createKvWarmingFakeRuntime(tmpDir, workspaceCwd);
    fake.setCoordinatorContextTokens(48_000);
    const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
    await swarm.activateSwarm('coord-on', {
      swarmId: 'kv-on',
      kvCacheWarming: {
        enabled: true,
        intervalMs: 2_000,
        minContextTokens: 32_000,
      },
    });

    // No active workers yet -> no warming
    await vi.advanceTimersByTimeAsync(6_000);
    expect(fake.btwCalls).toHaveLength(0);

    // Spawn working worker while coordinator is parked (waiting)
    await swarm.addWorkers('kv-on', 'coordinator', {
      name: 'worker',
      brief: 'Run long build',
    });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(2_000);
    await waitForCondition(() => fake.btwCalls.length === 1);
    expect(fake.btwCalls[0]).toMatchObject({
      sessionId: 'coord-on',
      question: SWARM_KV_WARMING_PROMPT,
    });

    const status = await swarm.getStatus('kv-on', 'coordinator');
    expect(status.kvCacheWarming).toMatchObject({
      enabled: true,
      warmCount: 1,
      lastContextTokens: 48_000,
    });

    // Worker posts @coordinator -> wakes coordinator -> warming stops immediately
    await swarm.postMessage('kv-on', 'worker', {
      text: '@coordinator checkpoint update',
    });
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(6_000);
    await new Promise<void>((resolve) => realSetTimeout(resolve, 30));
    expect(fake.btwCalls).toHaveLength(1);

    // Coordinator finishes turn (parks again) while worker is still working -> warming resumes
    fake.streams.get('coord-on')?.push({
      type: 'turn_complete',
      sessionId: 'coord-on',
    } as unknown as BridgeEvent);
    await waitForCondition(() => vi.getTimerCount() === 1);
    vi.advanceTimersByTime(2_000);
    await waitForCondition(() => fake.btwCalls.length === 2);

    // Last active worker finishes -> warming stops immediately with zero leaked timers
    fake.streams.get('worker-1')?.push({
      type: 'turn_complete',
      sessionId: 'worker-1',
    } as unknown as BridgeEvent);
    await waitForCondition(async () => {
      const s = await swarm.getStatus('kv-on', 'coordinator');
      return s.members.find((m) => m.name === 'worker')?.state === 'waiting';
    });
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(6_000);
    await new Promise<void>((resolve) => realSetTimeout(resolve, 30));
    expect(fake.btwCalls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);

    // Spawn second worker below context threshold -> skipped without calling generateSessionBtw
    fake.setCoordinatorContextTokens(12_000);
    await swarm.addWorkers('kv-on', 'coordinator', {
      name: 'worker2',
      brief: 'Another task',
    });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(2_000);
    await waitForCondition(async () => {
      const s = await swarm.getStatus('kv-on', 'coordinator');
      return s.kvCacheWarming.skippedBelowThresholdCount === 1;
    });
    expect(fake.btwCalls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);

    // Stop Swarm while in-flight warming probe is active -> aborts probe & leaves zero timers
    fake.setCoordinatorContextTokens(64_000);
    let aborted = false;
    fake.setBtwHandler(
      (_sid, _q, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    );
    // Wake & re-park coordinator so threshold suppression resets
    await swarm.postMessage('kv-on', 'worker2', { text: '@coordinator ping' });
    fake.streams.get('coord-on')?.push({
      type: 'turn_complete',
      sessionId: 'coord-on',
    } as unknown as BridgeEvent);
    await waitForCondition(() => vi.getTimerCount() === 1);
    vi.advanceTimersByTime(2_000);
    await waitForCondition(() => fake.btwCalls.length === 3);

    await swarm.stopSwarm('coord-on');
    expect(aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
