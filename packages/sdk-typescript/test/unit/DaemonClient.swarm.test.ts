/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { SseFramingError } from '../../src/daemon/sse.js';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';
import type {
  DaemonSessionSwarmActivateRequest,
  DaemonSessionSwarmSnapshotResponse,
} from '../../src/daemon/session-swarm-types.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function recordingFetch(
  responder: (url: string, init?: RequestInit) => Response,
) {
  const calls: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
  }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((value, key) => {
        headers[key] = value;
      });
    }
    calls.push({ url, method: init?.method ?? 'GET', headers });
    return responder(url, init);
  };
  return { fetch: fetchImpl, calls };
}

describe('DaemonClient Swarm API', () => {
  it('pins board, private and stop actions to the displayed Swarm', async () => {
    const bodies: unknown[] = [];
    const { fetch, calls } = recordingFetch((_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return jsonResponse(200, {});
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'coord',
        workspaceCwd: '/ws',
        clientId: 'client-1',
        attached: false,
      },
    });
    const swarmId = 'sw-1';
    await session.postSwarmMessage({ swarmId, text: 'board' });
    await session.sendSwarmDirectMessage({
      swarmId,
      memberName: 'api',
      text: 'private',
    });
    await session.stopSwarm(swarmId);
    await session.stopSwarm();
    expect(bodies).toEqual([
      { swarmId, text: 'board' },
      { swarmId, memberName: 'api', text: 'private' },
      { swarmId },
      {},
    ]);
    expect(
      calls.every((call) => call.headers['x-qwen-client-id'] === 'client-1'),
    ).toBe(true);
  });

  it('reads session Swarm snapshot with optional swarmId, sinceSeq, etag, and rosterKey', async () => {
    const response = {
      state: 'live' as const,
      unchanged: true as const,
      etag: 'etag-2',
      head: 4,
      revision: 5,
      swarmId: 'sw-1',
    };
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, response));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    expect(
      await client.sessionSwarm(
        'session/1',
        {
          swarmId: 'sw-1',
          sinceSeq: 0,
          etag: 'etag-2',
          rosterKey: 'rk-1',
        },
        'client-1',
      ),
    ).toEqual(response);

    const sessionClient = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'session/1',
        workspaceCwd: '/ws',
        clientId: 'client-1',
        attached: false,
      },
    });
    expect(await sessionClient.swarm({ swarmId: 'sw-1', sinceSeq: 3 })).toEqual(
      response,
    );

    expect(calls).toMatchObject([
      {
        url: 'http://daemon/session/session%2F1/swarm?swarmId=sw-1&sinceSeq=0&etag=etag-2&rosterKey=rk-1',
        method: 'GET',
        headers: { 'x-qwen-client-id': 'client-1' },
      },
      {
        url: 'http://daemon/session/session%2F1/swarm?swarmId=sw-1&sinceSeq=3',
        method: 'GET',
        headers: { 'x-qwen-client-id': 'client-1' },
      },
    ]);
  });

  it.each([
    jsonResponse(200, {}),
    new Response(null, { headers: { 'content-type': 'text/event-stream' } }),
  ])('rejects invalid Swarm event responses', async (response) => {
    const { fetch } = recordingFetch(() => response);
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.sessionSwarmEvents('sess-1').next(),
    ).rejects.toBeInstanceOf(SseFramingError);
  });

  it('parses v=1 swarm_updated frames from GET /session/:id/swarm/events', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            ': connected\n\n' +
              'event: swarm_updated\n' +
              `data: ${JSON.stringify({ v: 1, type: 'swarm_updated', sessionId: 'sess-1', swarmId: 'sw-1', head: 3, revision: 4, reason: 'post_added' })}\n\n`,
          ),
        );
        controller.close();
      },
    });
    const { fetch } = recordingFetch(
      () =>
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const received = [];
    for await (const ev of client.sessionSwarmEvents('sess-1')) {
      received.push(ev);
    }
    expect(received).toEqual([
      {
        type: 'swarm_updated',
        sessionId: 'sess-1',
        swarmId: 'sw-1',
        head: 3,
        revision: 4,
        reason: 'post_added',
      },
    ]);
  });

  it('passes through Wave 1–3 snapshot fields and activation options', async () => {
    const snapshot: DaemonSessionSwarmSnapshotResponse = {
      state: 'persisted',
      unchanged: false,
      etag: 'etag-w3',
      revision: 3,
      rosterKey: 'rk-w3',
      swarm: {
        swarmId: 'sw-w3',
        sessionId: 'sess-w3',
        title: 'Wave 1-3 Swarm',
        createdAt: 1000,
        updatedAt: 2000,
        head: 2,
        revision: 3,
        rosterKey: 'rk-w3',
      },
      members: [
        {
          name: 'api',
          role: 'worker',
          addedBy: 'coordinator',
          agentId: 'worker-api',
          model: 'qwen3-coder',
          reasoningEffort: 'high',
          workspaceMode: 'branch',
          workspacePath: '/ws/.worktrees/api',
          forkedFrom: 'coordinator',
          resetCount: 1,
          state: 'waiting',
          postsCount: 2,
          lastPostSeq: 2,
          lastReadSeq: 2,
          createdAt: 1000,
        },
      ],
      plan: null,
      usage: {
        schemaVersion: 1,
        budgetTokens: 50_000,
        totalOutputTokens: 12_400,
        workflowOutputTokens: 4_000,
        memberOutputTokens: 8_400,
        memberTokensByName: { api: 8_400 },
        workflowRuns: [
          {
            runId: 'wf-1',
            title: 'Audit handlers',
            itemCount: 5,
            dispatchedCount: 5,
            outputTokens: 4_000,
            status: 'completed',
            startedAt: 1100,
            completedAt: 1500,
          },
        ],
        updatedAt: 1900,
      },
      dream: {
        schemaVersion: 1,
        swarmId: 'sw-w3',
        status: 'merged',
        entryCount: 3,
        writtenFiles: ['.qwen/team-memory/api.md'],
        skippedDuplicateCount: 1,
        rejectedInvalidCount: 0,
        rejectedSecretCount: 0,
        mergedCommitSha: 'abcdef1234567890',
        startedAt: 1950,
        completedAt: 2000,
      },
      head: 2,
      posts: [
        {
          seq: 1,
          agent: 'qa',
          text: 'Auth header missing on retry',
          mentions: ['api'],
          all: false,
          refs: [],
          messageType: 'fail',
          scope: 'src/auth.ts',
          basis: 'vitest auth.test.ts:42',
          ts: 1200,
        },
        {
          seq: 2,
          agent: 'api',
          text: 'Fixed retry auth header',
          mentions: ['qa'],
          all: false,
          refs: [1],
          messageType: 'patch_summary',
          scope: 'src/auth.ts',
          basis: 'git diff --stat HEAD',
          resolvesFailSeqs: [1],
          attachmentPath: 'attachments/post-2.txt',
          ts: 1600,
        },
      ],
      incremental: false,
    };
    const activateReq: DaemonSessionSwarmActivateRequest = {
      title: 'Wave 1-3 Swarm',
      budget: { maxTokens: 50_000 },
      budgetTokens: 50_000,
      kvCacheWarming: { enabled: true, intervalMs: 240_000 },
      dreamConsolidation: { enabled: true, maxEntries: 10 },
    };
    const bodies: unknown[] = [];
    const { fetch } = recordingFetch((_url, init) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      return jsonResponse(200, snapshot);
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const fetched = await client.sessionSwarm('sess-w3', { swarmId: 'sw-w3' });
    expect(fetched).toEqual(snapshot);
    if (fetched.state !== 'not_found' && !fetched.unchanged) {
      expect(fetched.usage?.totalOutputTokens).toBe(12_400);
      expect(fetched.dream?.mergedCommitSha).toBe('abcdef1234567890');
      expect(fetched.members[0]?.reasoningEffort).toBe('high');
      expect(fetched.members[0]?.forkedFrom).toBe('coordinator');
      expect(fetched.members[0]?.resetCount).toBe(1);
      expect(fetched.posts[1]?.messageType).toBe('patch_summary');
      expect(fetched.posts[1]?.resolvesFailSeqs).toEqual([1]);
      expect(fetched.posts[1]?.attachmentPath).toBe('attachments/post-2.txt');
    }

    await client.activateSessionSwarm('sess-w3', activateReq, 'client-1');
    expect(bodies).toEqual([activateReq]);
  });
});
