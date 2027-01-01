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
  SWARM_POST_EXTERNALIZE_CHARS,
  SWARM_POST_SUMMARY_CHARS,
  SWARM_POST_WARN_CHARS,
  SWARM_WORKER_STATIC_PREFIX,
  SwarmOrchestrator,
  SwarmStore,
  buildCoordinatorActivationPrompt,
  buildWorkerBriefPrompt,
  formatWakePartition,
  partitionWakePosts,
  type SwarmBoardMessage,
  type SwarmMemberRecord,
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
    push: (event) => {
      queue.push(event);
      wake();
    },
    close: () => {
      closed = true;
      wake();
    },
    iterable: {
      [Symbol.asyncIterator]: () => ({
        async next() {
          while (queue.length === 0 && !closed) {
            await new Promise<void>((resolve) => {
              notify = resolve;
            });
          }
          return queue.length > 0
            ? { value: queue.shift()!, done: false }
            : { value: undefined as unknown as BridgeEvent, done: true };
        },
      }),
    },
  };
}

function createFakeRuntime(baseDir: string, workspaceCwd: string) {
  let spawnCounter = 0;
  const streams = new Map<string, FakeEventStream>();
  const prompts: Array<{
    sessionId: string;
    text: string;
    modelPrompt?: string;
  }> = [];
  const closedSessions: string[] = [];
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
    workspaceId: 'ws-test',
    workspaceCwd,
    sessionRuntimeBaseDir: baseDir,
    primary: true,
    trusted: true,
    clientMcpSenderRegistry: registry,
    bridge: {
      spawnOrAttach: vi.fn(
        async (req: {
          workspaceCwd: string;
          sessionId?: string;
          initialCwd?: { path: string };
        }) => {
          const sessionId = req.sessionId ?? `worker-session-${++spawnCounter}`;
          ensureStream(sessionId);
          return {
            sessionId,
            currentCwd: req.initialCwd
              ? await fs.realpath(req.initialCwd.path)
              : workspaceCwd,
          };
        },
      ),
      sendPrompt: vi.fn(
        async (
          sessionId: string,
          req: { prompt: Array<{ text?: string }> },
          _signal?: AbortSignal,
          opts?: { modelPrompt?: string },
        ) => {
          const text = req.prompt.map((b) => b.text ?? '').join('\n');
          prompts.push({ sessionId, text, modelPrompt: opts?.modelPrompt });
          return { stopReason: 'end_turn' };
        },
      ),
      subscribeEvents: vi.fn(
        (sessionId: string) => ensureStream(sessionId).iterable,
      ),
      addSessionRuntimeMcpServer: vi.fn(async () => ({
        added: true,
        toolCount: 6,
      })),
      removeSessionRuntimeMcpServer: vi.fn(async () => ({ removed: true })),
      cancelSession: vi.fn(async () => {}),
      closeSession: vi.fn(async (sessionId: string) => {
        closedSessions.push(sessionId);
        streams.get(sessionId)?.close();
      }),
      updateSessionMetadata: vi.fn(() => ({})),
      setSessionModel: vi.fn(
        async (_sessionId: string, req: { modelId: string }) => ({
          modelId: req.modelId,
        }),
      ),
      getSessionContextStatus: vi.fn(async () => ({
        state: {
          models: {
            currentModelId: 'qwen/qwen3-coder',
            availableModels: [
              {
                modelId: 'qwen/qwen3-coder',
                name: 'Qwen3 Coder',
                _meta: { authType: 'qwen-oauth', baseModelId: 'qwen3-coder' },
              },
              {
                modelId: 'qwen/qwen3-max',
                name: 'Qwen3 Max',
                _meta: { authType: 'qwen-oauth', baseModelId: 'qwen3-max' },
              },
              ...(
                [
                  ['anthropic/claude-sonnet-4', 'Claude Sonnet 4', 'anthropic'],
                  ['openai/gpt-5.2', 'GPT 5.2', 'openai'],
                  ['google/gemini-2.5-pro', 'Gemini 2.5 Pro', 'google'],
                  ['deepseek/deepseek-r1', 'DeepSeek R1', 'deepseek'],
                  ['zhipu/glm-4.7', 'GLM 4.7', 'zhipu'],
                  ['moonshot/kimi-k2', 'Kimi K2', 'moonshot'],
                  ['minimax/minimax-m1', 'MiniMax M1', 'minimax'],
                  ['meta/llama-4-maverick', 'Llama 4', 'meta'],
                  ['openai/gpt-5.2-mini', 'GPT 5.2 Mini', 'openai'],
                ] as const
              ).map(([modelId, name, provider]) => ({
                modelId,
                name,
                provider,
              })),
            ],
          },
        },
      })),
    },
  } as unknown as WorkspaceRuntime;

  return { runtime, registry, streams, prompts, closedSessions, ensureStream };
}

function makePost(
  seq: number,
  agent: string,
  text: string,
  opts: { mentions?: string[]; all?: boolean; refs?: number[] } = {},
): SwarmBoardMessage {
  return {
    seq,
    ts: 1000 + seq,
    agent,
    text,
    mentions: opts.mentions ?? [],
    all: opts.all ?? false,
    refs: opts.refs ?? [],
  };
}

function makeMember(
  name: string,
  overrides: Partial<SwarmMemberRecord> = {},
): SwarmMemberRecord {
  return {
    name,
    role: 'worker',
    addedBy: 'coordinator',
    agentId: `agent-${name}`,
    workspaceMode: 'inherit',
    workspacePath: '/tmp/ws',
    state: 'waiting',
    postsCount: 0,
    lastPostSeq: 0,
    lastReadSeq: 0,
    mentionsOnly: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('Swarm Wave 1 P0 efficiency optimizations', () => {
  let tmpDir: string;
  let workspaceCwd: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-p0-'));
    workspaceCwd = path.join(tmpDir, 'repo');
    await fs.mkdir(workspaceCwd, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('1. selective wake + light digest pointers + dead field removal', () => {
    it('partitions unseen posts into full hits + up to 5 1-hop refs + max 10 digests when mentionsOnly !== false', () => {
      const earlierRefs = Array.from({ length: 7 }, (_, i) =>
        makePost(i + 1, 'coord', `Spec item ${i + 1}`),
      );
      const nonMatchingUnseen = Array.from({ length: 13 }, (_, i) =>
        makePost(
          10 + i,
          'bob',
          `Line one\nLine two ${'x'.repeat(100)} #post-${10 + i}`,
          { mentions: ['carol'] },
        ),
      );
      const selfPost = makePost(23, 'alice', 'My own progress note');
      const hit = makePost(
        24,
        'coordinator',
        '@alice check #1 #2 #3 #4 #5 #6 #7',
        {
          mentions: ['alice'],
          refs: [1, 2, 3, 4, 5, 6, 7],
        },
      );
      const allPosts = [...earlierRefs, ...nonMatchingUnseen, selfPost, hit];
      const unseen = [...nonMatchingUnseen, selfPost, hit];
      const alice = makeMember('alice', { mentionsOnly: true });

      const partition = partitionWakePosts(unseen, allPosts, alice);
      // Up to 5 most recent referenced posts (#3..#7) + direct hit (#24), sorted ascending
      expect(partition.fullPosts.map((p) => p.seq)).toEqual([
        3, 4, 5, 6, 7, 24,
      ]);
      // 13 non-matching posts from bob (alice's own #23 excluded) -> 10 most recent + 3 omitted
      expect(partition.digestPosts.map((p) => p.seq)).toEqual([
        13, 14, 15, 16, 17, 18, 19, 20, 21, 22,
      ]);
      expect(partition.omittedDigestCount).toBe(3);

      const rendered = formatWakePartition(partition);
      expect(rendered).toContain('[Direct / Mentioned Messages]');
      expect(rendered).toContain(
        '[Other Board Activity (digest only; call read_board(seqs) if relevant)]',
      );
      expect(rendered).toContain(
        '... and 3 older posts not delivered; call read_board(seqs) if needed',
      );
      // Digest lines are single-line and truncated near 80 chars
      const digestLine = rendered
        .split('\n')
        .find((l) => l.startsWith('#13 @bob -> @carol: '));
      expect(digestLine).toBeDefined();
      expect(digestLine!.endsWith('...')).toBe(true);
      expect(digestLine!.length).toBeLessThan(120);
    });

    it('caps full delivery at 20 and reports the overflow when mentionsOnly === false', () => {
      const posts = Array.from({ length: 35 }, (_, i) =>
        makePost(i + 1, 'bob', `Update ${i + 1}`),
      );
      const alice = makeMember('alice', { mentionsOnly: false });
      const partition = partitionWakePosts(posts, posts, alice);
      expect(partition.fullPosts.map((p) => p.seq)).toEqual(
        Array.from({ length: 20 }, (_, i) => i + 16),
      );
      // The wake claim advances the cursor past #1..#15, so the overflow has
      // to stay reachable instead of vanishing without a trace.
      expect(partition.digestPosts.map((p) => p.seq)).toEqual([
        6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
      ]);
      expect(partition.omittedDigestCount).toBe(5);

      const rendered = formatWakePartition(partition);
      expect(rendered).toContain(
        '[Other Board Activity (digest only; call read_board(seqs) if relevant)]',
      );
      expect(rendered).toContain('#6 @bob: Update 6');
      expect(rendered).toContain(
        '... and 5 older posts not delivered; call read_board(seqs) if needed',
      );
    });

    it('delivers partitioned wake prompts via deliverPendingWakeForMember and wait() without injecting full unrelated chatter', async () => {
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
      await swarm.activateSwarm('coord', { swarmId: 'demo' });
      await swarm.addWorkers('demo', 'coordinator', {
        name: 'alice',
        brief: 'own auth',
      });
      await swarm.addWorkers('demo', 'coordinator', {
        name: 'bob',
        brief: 'own billing',
      });
      const store = swarm.getActiveSwarmForSession('coord')!.store;
      // Park alice at seq 1
      fake.ensureStream('worker-session-1').push({
        type: 'turn_complete',
      } as BridgeEvent);
      await vi.waitFor(async () => {
        const m = (await store.readRoster()).find((x) => x.name === 'alice');
        expect(m?.state).toBe('waiting');
      });

      const noiseBody = `SECRET_UNRELATED_LONG_BODY_${'Z'.repeat(200)}`;
      await swarm.postMessage('demo', 'bob', {
        text: `@coordinator ${noiseBody}`,
      });
      // Post mentioning alice referencing #1
      await swarm.postMessage('demo', 'coordinator', {
        text: '@alice please check #1 now',
      });

      const aliceWake = fake.prompts
        .filter((p) => p.sessionId === 'worker-session-1')
        .at(-1);
      expect(aliceWake?.text).toContain('[Direct / Mentioned Messages]');
      expect(aliceWake?.text).toContain('@alice please check #1 now');
      expect(aliceWake?.text).toContain('own auth'); // 1-hop ref #1
      expect(aliceWake?.text).toContain('[Other Board Activity');
      expect(aliceWake?.text).not.toContain('Z'.repeat(120));

      // Verify wait() MCP tool also renders partitioned full + digest posts
      const mcp = fake.registry.lookup(SWARM_MCP_SERVER_NAME)!;
      const waitMcpResp = (await mcp(
        {
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'swarm_wait', arguments: { since: 1 } },
        },
        { sessionId: 'worker-session-1' },
      )) as { result: { content: Array<{ text: string }> } };
      expect(waitMcpResp.result.content[0]?.text).toContain(
        '[Direct / Mentioned Messages]',
      );
      expect(waitMcpResp.result.content[0]?.text).toContain(
        '[Other Board Activity',
      );
      expect(waitMcpResp.result.content[0]?.text).not.toContain(
        'Z'.repeat(120),
      );

      const waitRes = await swarm.wait('demo', 'alice', { since: 1 });
      expect(waitRes.parked).toBe(false);
      expect(
        waitRes.messages.some((m) => m.text.includes('please check #1')),
      ).toBe(true);
      expect(waitRes.digestMessages?.some((m) => m.agent === 'bob')).toBe(true);
      await swarm.stopSwarm('coord');
    });

    it('omits dead lastNudgedSeq on writes while tolerating legacy roster.json on read', async () => {
      const { store } = await SwarmStore.create({
        sessionRuntimeBaseDir: tmpDir,
        sessionId: 'coord',
        workspaceCwd,
        swarmId: 'legacy-test',
      });
      const rosterRaw = await fs.readFile(
        path.join(store.dir, 'roster.json'),
        'utf8',
      );
      expect(rosterRaw).not.toContain('lastNudgedSeq');

      // Simulate legacy roster.json containing lastNudgedSeq
      const parsed = JSON.parse(rosterRaw) as Array<Record<string, unknown>>;
      parsed[0]!['lastNudgedSeq'] = 42;
      await fs.writeFile(
        path.join(store.dir, 'roster.json'),
        JSON.stringify(parsed),
      );
      const readBack = await store.readRoster();
      expect(readBack).toHaveLength(1);
      expect(readBack[0]!.name).toBe('coordinator');
    });
  });

  describe('2. agent-side P2P direct messages (dm.jsonl)', () => {
    it('persists to dm.jsonl (never board.jsonl), enforces guards, supports idempotency, delivers idle immediately, and coalesces while working', async () => {
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
      await swarm.activateSwarm('coord', { swarmId: 'demo' });
      await swarm.addWorkers('demo', 'coordinator', {
        name: 'alice',
        brief: 'code',
      });
      await swarm.addWorkers('demo', 'coordinator', {
        name: 'bob',
        brief: 'verify',
      });

      const mcp = fake.registry.lookup(SWARM_MCP_SERVER_NAME)!;
      const callTool = (
        sessionId: string,
        name: string,
        args: Record<string, unknown>,
      ) =>
        mcp(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          },
          { sessionId },
        ) as Promise<{
          result: { isError?: boolean; content: Array<{ text: string }> };
        }>;

      // Guards: self-DM, prototype key, unknown target
      for (const badTo of ['alice', 'toString', 'ghost']) {
        const errResp = await callTool(
          'worker-session-1',
          'send_direct_message',
          {
            to: badTo,
            text: 'rejected',
          },
        );
        expect(errResp.result.isError).toBe(true);
      }

      // Bob is currently working -> two DMs from alice queue and coalesce on turn_complete
      const promptsBefore = fake.prompts.filter(
        (p) => p.sessionId === 'worker-session-2',
      ).length;
      const dm1 = await callTool('worker-session-1', 'send_direct_message', {
        to: 'bob',
        text: 'Check line 42',
        request_id: 'dm-req-1',
      });
      expect(dm1.result.isError).toBeUndefined();
      expect(dm1.result.content[0]?.text).toContain('queued');

      // Idempotent retry with same request_id
      const dm1Dup = await callTool('worker-session-1', 'send_direct_message', {
        to: 'bob',
        text: 'Check line 42',
        request_id: 'dm-req-1',
      });
      expect(dm1Dup.result.content[0]?.text).toContain('deduplicated');

      const dm2 = await callTool('worker-session-1', 'send_direct_message', {
        to: 'bob',
        text: 'Also check line 88',
      });
      expect(dm2.result.content[0]?.text).toContain('queued');
      expect(
        fake.prompts.filter((p) => p.sessionId === 'worker-session-2').length,
      ).toBe(promptsBefore);

      // Turn completes -> both DMs delivered coalesced in a SINGLE prompt
      fake.ensureStream('worker-session-2').push({
        type: 'turn_complete',
      } as BridgeEvent);
      await vi.waitFor(() => {
        expect(
          fake.prompts.filter((p) => p.sessionId === 'worker-session-2').length,
        ).toBe(promptsBefore + 1);
      });
      const bobCoalesced = fake.prompts
        .filter((p) => p.sessionId === 'worker-session-2')
        .at(-1)!;
      expect(bobCoalesced.text).toContain('Check line 42');
      expect(bobCoalesced.text).toContain('Also check line 88');
      expect(bobCoalesced.modelPrompt).toContain(
        'send_direct_message(to: "alice")',
      );

      // Coordinator is waiting -> Worker-to-Coordinator DM delivers immediately
      const coordPromptsBefore = fake.prompts.filter(
        (p) => p.sessionId === 'coord',
      ).length;
      const toCoord = await callTool(
        'worker-session-1',
        'send_direct_message',
        {
          to: 'coordinator',
          text: 'Private blocker note',
        },
      );
      expect(toCoord.result.content[0]?.text).toContain('delivered');
      expect(fake.prompts.filter((p) => p.sessionId === 'coord').length).toBe(
        coordPromptsBefore + 1,
      );

      // Persisted in dm.jsonl and NEVER written to board.jsonl
      const store = swarm.getActiveSwarmForSession('coord')!.store;
      const dmRecords = await store.readDirectMessages();
      expect(dmRecords).toHaveLength(3);
      expect(dmRecords.map((m) => m.seq)).toEqual([1, 2, 3]);
      expect(await store.readDirectMessages('bob')).toHaveLength(2);
      const boardPosts = await store.readBoard();
      expect(boardPosts).toHaveLength(2); // Only the 2 initial briefs

      // Stopped worker WITH active mcpOwner (after turn_error) still receives DM immediately;
      // rejected prompt rolls back and retries on next turn_complete.
      fake.ensureStream('worker-session-2').push({
        type: 'turn_error',
      } as BridgeEvent);
      await vi.waitFor(async () => {
        const b = (await store.readRoster()).find((m) => m.name === 'bob');
        expect(b?.state).toBe('stopped');
      });
      vi.mocked(fake.runtime.bridge.sendPrompt).mockRejectedValueOnce(
        new Error('queue full'),
      );
      const dmFail = await callTool('worker-session-1', 'send_direct_message', {
        to: 'bob',
        text: 'Retryable DM after turn_error',
      });
      expect(dmFail.result.isError).toBeUndefined();
      expect(dmFail.result.content[0]?.text).toContain('Warning:');
      expect(
        (await store.readRoster()).find((m) => m.name === 'bob')?.state,
      ).toBe('stopped');
      // Next turn_complete flushes the re-queued DM cleanly
      const bobCountBeforeRetry = fake.prompts.filter(
        (p) => p.sessionId === 'worker-session-2',
      ).length;
      fake.ensureStream('worker-session-2').push({
        type: 'turn_complete',
      } as BridgeEvent);
      await vi.waitFor(() => {
        expect(
          fake.prompts.filter((p) => p.sessionId === 'worker-session-2').length,
        ).toBe(bobCountBeforeRetry + 1);
      });
      expect(
        fake.prompts.filter((p) => p.sessionId === 'worker-session-2').at(-1)
          ?.text,
      ).toContain('Retryable DM after turn_error');

      // Killed & unattached targets are rejected
      await swarm.killWorker('demo', 'coordinator', 'bob');
      expect(
        (
          await callTool('worker-session-1', 'send_direct_message', {
            to: 'bob',
            text: 'after kill',
          })
        ).result.isError,
      ).toBe(true);
      await swarm.stopSwarm('coord');
    });
  });

  describe('3. filtered read_board + safe-cursor invariant', () => {
    it('filters by from, mentions, and case-insensitive substring search without advancing lastDeliveredSeq', async () => {
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
      await swarm.activateSwarm('coord', { swarmId: 'demo' });
      await swarm.addWorkers('demo', 'coordinator', {
        name: 'alice',
        brief: 'own auth',
      });
      await swarm.addWorkers('demo', 'coordinator', {
        name: 'bob',
        brief: 'own db',
      });
      const store = swarm.getActiveSwarmForSession('coord')!.store;
      const aliceRecord = async () =>
        (await store.readRoster()).find((m) => m.name === 'alice')!;

      // Wait for alice to park, then keep alice working during posts
      fake.ensureStream('worker-session-1').push({
        type: 'turn_complete',
      } as BridgeEvent);
      await vi.waitFor(async () =>
        expect((await aliceRecord()).state).toBe('waiting'),
      );
      // Wake alice so she is working at seq 3
      await swarm.postMessage('demo', 'coordinator', {
        text: '@alice wake #3',
      });
      await vi.waitFor(async () =>
        expect((await aliceRecord()).lastDeliveredSeq).toBe(3),
      );

      // While alice is working, post #4 (@alice), #5 (from bob with regex-like text), #6 (@all)
      await swarm.postMessage('demo', 'coordinator', {
        text: '@alice urgent fix #4',
      });
      await swarm.postMessage('demo', 'bob', {
        text: 'Found Error [A+(B|C)*] in AuthToken',
      });
      await swarm.postMessage('demo', 'coordinator', {
        text: '@all freeze schema',
      });

      // Filtered reads: from, mentions, mentions=all, search (case-insensitive substring, safe with regex metachars)
      const byFrom = await swarm.readBoard('demo', 'alice', { from: 'bob' });
      expect(byFrom.messages.map((m) => m.seq)).toEqual([5]);

      const byMentions = await swarm.readBoard('demo', 'alice', {
        mentions: 'alice',
      });
      expect(byMentions.messages.map((m) => m.seq)).toEqual([1, 3, 4]);

      const byAll = await swarm.readBoard('demo', 'alice', { mentions: 'all' });
      expect(byAll.messages.map((m) => m.seq)).toEqual([6]);

      const bySearch = await swarm.readBoard('demo', 'alice', {
        search: '[a+(b|c)*] in authtoken',
      });
      expect(bySearch.messages.map((m) => m.seq)).toEqual([5]);

      // Safe-cursor rule: NONE of the filtered reads advanced lastDeliveredSeq beyond 3!
      expect((await aliceRecord()).lastDeliveredSeq).toBe(3);

      // When alice finishes turn, #4 and #6 are still delivered!
      fake.ensureStream('worker-session-1').push({
        type: 'turn_complete',
      } as BridgeEvent);
      await vi.waitFor(async () =>
        expect((await aliceRecord()).lastDeliveredSeq).toBe(6),
      );
      const lastPrompt = fake.prompts
        .filter((p) => p.sessionId === 'worker-session-1')
        .at(-1)!;
      expect(lastPrompt.text).toContain('urgent fix #4');
      expect(lastPrompt.text).toContain('freeze schema');
      await swarm.stopSwarm('coord');
    });
  });

  describe('4. oversized post protection', () => {
    it('warns above 1500 chars and atomically externalizes >8000 chars while preserving tail @mentions', async () => {
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
      await swarm.activateSwarm('coord', { swarmId: 'demo' });
      await swarm.addWorkers('demo', 'coordinator', {
        name: 'alice',
        brief: 'code',
      });
      fake.ensureStream('worker-session-1').push({
        type: 'turn_complete',
      } as BridgeEvent);
      await vi.waitFor(async () => {
        const m = (
          await swarm.getActiveSwarmForSession('coord')!.store.readRoster()
        ).find((x) => x.name === 'alice');
        expect(m?.state).toBe('waiting');
      });

      // Soft warning (> 1500, <= 8000)
      const mediumText = 'm'.repeat(SWARM_POST_WARN_CHARS + 50);
      const warnRes = await swarm.postMessage('demo', 'coordinator', {
        text: mediumText,
      });
      expect(warnRes.warnings?.some((w) => w.includes('concise'))).toBe(true);
      const store = swarm.getActiveSwarmForSession('coord')!.store;
      const post2 = (await store.readBoard()).find(
        (p) => p.seq === warnRes.seq,
      )!;
      expect(post2.text).toBe(mediumText);
      expect(post2.attachmentPath).toBeUndefined();

      // Hard externalization (> 8000) with @alice at the very end
      const hugeText = `${'H'.repeat(SWARM_POST_EXTERNALIZE_CHARS + 200)}\n@alice please inspect #1`;
      const hugeRes = await swarm.postMessage('demo', 'coordinator', {
        text: hugeText,
      });
      expect(hugeRes.mentions).toEqual(['alice']);
      expect(hugeRes.warnings?.some((w) => w.includes('attachments'))).toBe(
        true,
      );

      const post3 = (await store.readBoard()).find(
        (p) => p.seq === hugeRes.seq,
      )!;
      expect(post3.attachmentPath).toBe(
        path.join(store.dir, 'attachments', `post-${hugeRes.seq}.txt`),
      );
      expect(post3.text.startsWith('H'.repeat(SWARM_POST_SUMMARY_CHARS))).toBe(
        true,
      );
      expect(post3.text.length).toBeLessThan(SWARM_POST_SUMMARY_CHARS + 300);
      expect(await fs.readFile(post3.attachmentPath!, 'utf8')).toBe(hugeText);
      // Tail @alice mention still woke alice
      expect(
        fake.prompts.filter((p) => p.sessionId === 'worker-session-1').at(-1)
          ?.text,
      ).toContain(post3.attachmentPath!);
      await swarm.stopSwarm('coord');
    });
  });

  describe('5. in-memory head cache', () => {
    it('serves head from memory across bridge events and mutations without redundant readBoard() calls', async () => {
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
      await swarm.activateSwarm('coord', { swarmId: 'demo' });
      await swarm.addWorkers('demo', 'coordinator', {
        name: 'alice',
        brief: 'code',
      });
      const store = swarm.getActiveSwarmForSession('coord')!.store;
      expect(await store.getHead()).toBe(1);

      const readBoardSpy = vi.spyOn(store, 'readBoard');
      const events: number[] = [];
      swarm.subscribe((e) => events.push(e.head));

      await swarm.updatePlan('demo', 'coordinator', { goal: 'New goal' });
      await swarm.setTitle('demo', 'coordinator', 'New title');
      for (const type of [
        'permission_request',
        'permission_resolved',
        'turn_complete',
      ]) {
        fake.ensureStream('worker-session-1').push({ type } as BridgeEvent);
      }
      await vi.waitFor(() => expect(events.length).toBeGreaterThanOrEqual(5));
      await swarm.switchModel('demo', 'coordinator', {
        name: 'alice',
        model: 'openai/gpt-5.2',
      });
      await swarm.killWorker('demo', 'coordinator', 'alice');

      expect(readBoardSpy).not.toHaveBeenCalled();
      expect(events.every((h) => h === 1)).toBe(true);
      await swarm.stopSwarm('coord');
    });
  });

  describe('6. bounded-concurrency addWorkers + cold-resume + zombie kill', () => {
    it('runs multi-worker add concurrently capped at 4 and isolates partial failures without rolling back siblings', async () => {
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      let inFlight = 0;
      let maxInFlight = 0;
      let spawnIndex = 0;
      vi.mocked(fake.runtime.bridge.spawnOrAttach).mockImplementation(
        async (req) => {
          const myIndex = ++spawnIndex;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 25));
          inFlight -= 1;
          if (myIndex === 3) {
            throw new Error('transient spawn failure');
          }
          const sid = `worker-concurrent-${myIndex}`;
          fake.ensureStream(sid);
          return {
            sessionId: sid,
            workspaceCwd,
            attached: false,
            currentCwd: req.initialCwd
              ? await fs.realpath(req.initialCwd.path)
              : workspaceCwd,
          };
        },
      );

      const createdWorktrees: string[] = [];
      const removedWorktrees: string[] = [];
      const swarm = new SwarmOrchestrator(fake.runtime, {
        stallWatchdogMs: 0,
        worktreeOps: {
          async createWorktree({ worktreePath }) {
            createdWorktrees.push(worktreePath);
            await fs.mkdir(worktreePath, { recursive: true });
          },
          async removeWorktree({ worktreePath }) {
            removedWorktrees.push(worktreePath);
            await fs.rm(worktreePath, { recursive: true, force: true });
          },
        },
      });
      await swarm.activateSwarm('coord', { swarmId: 'demo' });
      const res = await swarm.addWorkers('demo', 'coordinator', {
        name: 'shard',
        brief: 'process shard',
        n: 6,
        workspace: 'branch',
      });

      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBeLessThanOrEqual(4);
      expect(res.added).toHaveLength(5);
      expect(res.failed).toHaveLength(1);
      expect(res.failed![0]!.error).toContain('transient spawn failure');
      expect(createdWorktrees).toHaveLength(6);
      expect(removedWorktrees).toHaveLength(1);

      const roster = await swarm
        .getActiveSwarmForSession('coord')!
        .store.readRoster();
      // Coordinator + 5 succeeded workers; failed worker was rolled back cleanly
      expect(roster).toHaveLength(6);
      await swarm.stopSwarm('coord');
    });

    it('supports cold-resume of stopped worker via resume: true and allows kill + name reuse when unattachable', async () => {
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
      await swarm.activateSwarm('coord', { swarmId: 'demo' });
      await swarm.addWorkers('demo', 'coordinator', {
        name: 'alice',
        brief: 'initial work',
      });
      await swarm.addWorkers('demo', 'coordinator', {
        name: 'bob',
        brief: 'other work',
      });
      // Simulate daemon restart: stop then re-activate same swarmId
      await swarm.stopSwarm('coord');
      await swarm.activateSwarm('coord', { swarmId: 'demo' });
      // Post an unread board message while alice is stopped
      await swarm.postMessage('demo', 'coordinator', {
        text: '@alice resume from #1',
      });

      // Resume alice by existing sessionId
      const resumed = await swarm.addWorkers('demo', 'coordinator', {
        name: 'alice',
        resume: true,
      });
      expect(resumed.resumed).toBe(true);
      expect(resumed.added).toEqual([
        { name: 'alice', sessionId: 'worker-session-1' },
      ]);
      expect(fake.runtime.bridge.spawnOrAttach).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: 'worker-session-1',
          sessionScope: 'thread',
        }),
      );
      const resumePrompt = fake.prompts
        .filter((p) => p.sessionId === 'worker-session-1')
        .at(-1)!;
      expect(resumePrompt.text).toContain('Swarm Worker Resumed: @alice');
      expect(resumePrompt.text).toContain('resume from #1');

      // When bob's old session cannot be attached, error guides kill + re-add
      vi.mocked(fake.runtime.bridge.spawnOrAttach).mockRejectedValueOnce(
        new Error('session expired'),
      );
      await expect(
        swarm.addWorkers('demo', 'coordinator', { name: 'bob', resume: true }),
      ).rejects.toThrow('swarm(action: "kill", name: "bob")');

      // Kill stopped zombie bob (no active mcpOwner) -> retire slot -> re-add "bob" cleanly
      await expect(
        swarm.killWorker('demo', 'coordinator', 'bob'),
      ).resolves.toEqual({ name: 'bob' });
      const readded = await swarm.addWorkers('demo', 'coordinator', {
        name: 'bob',
        brief: 'fresh bob',
      });
      expect(readded.added).toHaveLength(1);
      expect(readded.added[0]!.name).toBe('bob');
      await swarm.stopSwarm('coord');
    });
  });

  describe('7. cross-family listModels default + reasoning_effort passthrough', () => {
    it('returns currentModel plus up to 8 distinct cross-family models when all=false', async () => {
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
      await swarm.activateSwarm('coord', { swarmId: 'demo' });

      const listed = await swarm.listModels('demo', false);
      expect(listed.currentModel).toBe('qwen/qwen3-coder');
      // currentModel + 8 distinct models = 9 total
      expect(listed.models).toHaveLength(9);
      expect(listed.models[0]).toMatchObject({
        id: 'qwen/qwen3-coder',
        isCurrent: true,
      });
      // Prioritizes distinct model families (anthropic, openai, google, deepseek, zhipu, moonshot, minimax, meta)
      // over a second qwen model (qwen3-max)
      const ids = listed.models.map((m) => m.id);
      expect(ids).toContain('anthropic/claude-sonnet-4');
      expect(ids).toContain('openai/gpt-5.2');
      expect(ids).toContain('google/gemini-2.5-pro');
      expect(ids).toContain('deepseek/deepseek-r1');
      expect(ids).not.toContain('qwen/qwen3-max');
      expect(
        listed.models.find((m) => m.id === 'anthropic/claude-sonnet-4')
          ?.provider,
      ).toBe('anthropic');
      await swarm.stopSwarm('coord');
    });

    it('resolves coordinator currentModelId when reasoning_effort is set without model', async () => {
      const fake = createFakeRuntime(tmpDir, workspaceCwd);
      const swarm = new SwarmOrchestrator(fake.runtime, { stallWatchdogMs: 0 });
      await swarm.activateSwarm('coord', { swarmId: 'demo' });

      const mcp = fake.registry.lookup(SWARM_MCP_SERVER_NAME)!;
      const callAdd = (args: Record<string, unknown>) =>
        mcp(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'swarm', arguments: { action: 'add', ...args } },
          },
          { sessionId: 'coord' },
        ) as Promise<{ result: { isError?: boolean } }>;

      const resp = await callAdd({
        name: 'verifier',
        brief: 'verify changes',
        reasoning_effort: 'high',
      });
      expect(resp.result.isError).toBeUndefined();

      const spawnCall = vi.mocked(fake.runtime.bridge.spawnOrAttach).mock
        .calls[0]?.[0];
      expect(spawnCall?.startupConfig).toEqual({
        modelServiceId: 'qwen/qwen3-coder',
        reasoningEffort: 'high',
      });
      expect(spawnCall?.modelServiceId).toBeUndefined();

      // Rejects invalid reasoning_effort
      const badResp = await callAdd({
        name: 'bad',
        brief: 'bad effort',
        reasoning_effort: 'turbo',
      });
      expect(badResp.result.isError).toBe(true);
      await swarm.stopSwarm('coord');
    });
  });

  describe('8. static KV-cache-friendly Worker prefix + Coordinator tactical prompt', () => {
    it('keeps a byte-identical static prefix across workers and puts dynamic fields at the bottom', () => {
      const briefA = makePost(1, 'coordinator', '@alice build parser');
      const briefB = makePost(2, 'coordinator', '@bob verify parser');
      const promptA = buildWorkerBriefPrompt('alice', briefA, '/tmp/wt-a');
      const promptB = buildWorkerBriefPrompt('bob', briefB, '/tmp/wt-b');

      expect(promptA.startsWith(SWARM_WORKER_STATIC_PREFIX)).toBe(true);
      expect(promptB.startsWith(SWARM_WORKER_STATIC_PREFIX)).toBe(true);
      expect(promptA.slice(0, SWARM_WORKER_STATIC_PREFIX.length)).toBe(
        promptB.slice(0, SWARM_WORKER_STATIC_PREFIX.length),
      );
      expect(promptA.indexOf('@alice')).toBeGreaterThan(
        SWARM_WORKER_STATIC_PREFIX.length,
      );
      expect(promptA.indexOf('/tmp/wt-a')).toBeGreaterThan(
        SWARM_WORKER_STATIC_PREFIX.length,
      );
    });

    it('includes key tactical rules in Coordinator activation prompt', () => {
      const prompt = buildCoordinatorActivationPrompt('Ship Wave 1');
      expect(prompt).toContain('# Swarm Coordinator Activated');
      expect(prompt).toContain('<3 min');
      expect(prompt).toContain('2-4 member');
      expect(prompt).toContain('swarm(action: "models")');
      expect(prompt).toContain('reasoning_effort');
      expect(prompt).toContain('send_direct_message');
      expect(prompt).toContain('branch');
      expect(prompt).toContain('Swarm Goal:\nShip Wave 1');
    });
  });
});
