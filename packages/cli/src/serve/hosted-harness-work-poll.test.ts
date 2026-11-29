/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { type Request, type Response } from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import { createHostedHarnessContract } from './hosted-harness-contract.js';
import {
  resolveHostedHarnessWorkUrl,
  startHostedHarnessWorkPoll,
} from './hosted-harness-work-poll.js';

vi.mock('../utils/stdioHelpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/stdioHelpers.js')>()),
  writeStderrLineSafe: vi.fn(),
}));

const BOOT_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const contract = {
  ...createHostedHarnessContract(
    `sha256:${'a'.repeat(64)}`,
    BOOT_ID,
    [],
    'pod-a',
    true,
  ),
  instanceId: 'pod-a',
};
const claim = {
  tenantId: 'tenant-a',
  sessionId: SESSION_ID,
  placementEpoch: 2,
  pullHeld: false,
  reservedUntil: 1_764_260_000_000,
  load: { passiveManagedRuntimeRecovery: true, harnessPlacement: { x: 1 } },
};

type Reply = { status: number; body: unknown } | undefined;

const servers = new Set<Server>();
const stops = new Set<() => Promise<void>>();

afterEach(async () => {
  await Promise.all([...stops].map((stop) => stop()));
  stops.clear();
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  servers.clear();
  vi.mocked(writeStderrLineSafe).mockClear();
});

async function listen(app: express.Express): Promise<string> {
  const server = createServer(app);
  servers.add(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Answers poll n with answer(n); undefined holds it open. */
async function controlPlane(
  answer: (poll: number) => Reply,
  answerReply: (reply: number) => Reply = () => ({ status: 200, body: {} }),
) {
  const polls: Array<{
    authorization?: string;
    body: Record<string, unknown>;
    at: number;
  }> = [];
  const replies: Array<{
    requestId: string;
    authorization?: string;
    body: Record<string, unknown>;
  }> = [];
  const app = express();
  app.use(express.json());
  app.post('/internal/managed-harness-work/v1/poll', (req, res) => {
    polls.push({
      authorization: req.get('authorization'),
      body: req.body as Record<string, unknown>,
      at: Date.now(),
    });
    const reply = answer(polls.length);
    if (reply) res.status(reply.status).json(reply.body);
  });
  app.use((req, res, next) => {
    const match =
      /^\/internal\/managed-harness-work\/v1\/requests\/([^/]+):reply$/u.exec(
        req.path,
      );
    if (req.method !== 'POST' || !match) {
      next();
      return;
    }
    replies.push({
      requestId: decodeURIComponent(match[1]!),
      authorization: req.get('authorization'),
      body: req.body as Record<string, unknown>,
    });
    const reply = answerReply(replies.length);
    if (reply) res.status(reply.status).json(reply.body);
  });
  return { url: new URL(await listen(app)), polls, replies };
}

async function harness(status = 200) {
  const loads: Array<{
    path: string;
    headers: Record<string, string | undefined>;
    body: unknown;
  }> = [];
  const app = express();
  app.use(express.json());
  app.post('/session/:id/load', (req, res) => {
    loads.push({
      path: req.path,
      headers: {
        authorization: req.get('authorization'),
        protocol: req.get('x-qwen-harness-protocol-version'),
        bootId: req.get('x-qwen-harness-boot-id'),
      },
      body: req.body,
    });
    res.status(status).json(status === 200 ? {} : { code: 'load_refused' });
  });
  const url = await listen(app);
  return { selfUrl: () => url, loads };
}

async function unaryHarness(
  handle?: (req: Request, res: Response) => void,
): Promise<{
  selfUrl: () => string;
  calls: Array<{
    method: string;
    path: string;
    headers: Request['headers'];
    body: Buffer;
  }>;
}> {
  const calls: Array<{
    method: string;
    path: string;
    headers: Request['headers'];
    body: Buffer;
  }> = [];
  const app = express();
  app.use(express.raw({ type: () => true, limit: '20mb' }));
  app.use((req, res) => {
    calls.push({
      method: req.method,
      path: req.url,
      headers: req.headers,
      body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
    });
    if (handle) {
      handle(req, res);
      return;
    }
    res.setHeader('X-Qwen-Harness-Boot-Id', BOOT_ID);
    res.status(200).json({ accepted: true });
  });
  const url = await listen(app);
  return { selfUrl: () => url, calls };
}

function workRequest(
  requestId: string,
  path: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    requestId,
    tenantId: 'tenant-a',
    sessionId: SESSION_ID,
    placementEpoch: 2,
    method: 'POST',
    path,
    headers: { 'content-type': 'application/json' },
    body: '',
    deadline: Date.now() + 5_000,
    ...overrides,
  };
}

function replyBytes(reply: { body: Record<string, unknown> }): Buffer {
  return Buffer.from(String(reply.body['body']), 'base64');
}

type WorkPollOptions = Parameters<typeof startHostedHarnessWorkPoll>[0];
type TestPollOverrides = Partial<
  Pick<
    WorkPollOptions,
    | 'owns'
    | 'stopWriterRenewal'
    | 'pauseMs'
    | 'retryCapMs'
    | 'refusedMs'
    | 'stallMs'
    | 'watchdogIntervalMs'
  >
>;

function start(
  workUrl: URL,
  selfUrl: () => string,
  freeSlots: () => number = () => 3,
  delays: TestPollOverrides = {},
) {
  const stop = startHostedHarnessWorkPoll({
    workUrl,
    selfUrl,
    token: 'harness-secret',
    contract,
    freeSlots,
    owns: () => true,
    stopWriterRenewal: () => true,
    pauseMs: 20,
    ...delays,
  });
  stops.add(stop);
  return stop;
}

function logged(): string[] {
  return vi.mocked(writeStderrLineSafe).mock.calls.map(([line]) => line);
}

describe('Hosted Harness work poll', () => {
  it('polls as this process and loads a new claim through its own load route', async () => {
    const java = await controlPlane((poll) =>
      poll === 1 ? { status: 200, body: { claims: [claim] } } : undefined,
    );
    const self = await harness();
    start(java.url, self.selfUrl);

    await vi.waitFor(() => expect(self.loads).toHaveLength(1));
    expect(java.polls[0]).toMatchObject({
      authorization: 'Bearer harness-secret',
      body: {
        instanceId: 'pod-a',
        bootId: BOOT_ID,
        capabilityDigest: contract.capabilityDigest,
        features: contract.features,
        capabilities: contract,
        freeSlots: 3,
        waitMillis: 20_000,
      },
    });
    expect(contract.features).toContain('work-pull/1');
    expect(contract.features).not.toContain('holder-channel/1');
    expect(self.loads[0]).toEqual({
      path: `/session/${SESSION_ID}/load`,
      headers: {
        authorization: 'Bearer harness-secret',
        protocol: '1',
        bootId: BOOT_ID,
      },
      body: claim.load,
    });
  });

  it('loads a re-offered claim once, leaves a failed load to lapse, and paces the re-offers', async () => {
    const java = await controlPlane(() => ({
      status: 200,
      body: { claims: [claim] },
    }));
    const self = await harness(409);
    start(java.url, self.selfUrl, () => 3, { pauseMs: 50 });

    await vi.waitFor(() => {
      expect(java.polls.length).toBeGreaterThan(4);
      expect(logged()).toContain(
        `qwen serve: claimed Session ${SESSION_ID} at placement 2 did not load: 409 load_refused`,
      );
    });
    expect(self.loads).toHaveLength(1);
    // The first reply carried a new claim, so the second poll followed at
    // once; every later reply only re-offered it.
    for (let index = 2; index < 5; index += 1)
      expect(
        java.polls[index]!.at - java.polls[index - 1]!.at,
      ).toBeGreaterThanOrEqual(40);
  });

  it('keeps a failed claim lapsed across an empty reply but loads a new placement epoch', async () => {
    const next = {
      ...claim,
      placementEpoch: 3,
      load: { ...claim.load, harnessPlacement: { x: 3 } },
    };
    // An empty reply can be a deadline that passed while a reservation was
    // still live, so the failed claim is re-offered after it.
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [claim] } }
        : poll === 2
          ? { status: 200, body: { claims: [] } }
          : poll === 3
            ? { status: 200, body: { claims: [claim, next] } }
            : undefined,
    );
    const self = await harness(409);
    start(java.url, self.selfUrl);

    await vi.waitFor(() =>
      expect(self.loads.map((load) => load.body)).toContainEqual(next.load),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(self.loads.map((load) => load.body)).toEqual([
      claim.load,
      next.load,
    ]);
  });

  it('polls only while a cold-open slot is free', async () => {
    const java = await controlPlane(() => undefined);
    const self = await harness();
    let slots = 0;
    start(java.url, self.selfUrl, () => slots, { pauseMs: 10 });

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(java.polls).toHaveLength(0);
    slots = 2;
    await vi.waitFor(() => expect(java.polls).toHaveLength(1));
    expect(java.polls[0]!.body['freeSlots']).toBe(2);
  });

  it('executes a unary request with exact bytes and allowlisted headers, then replies once', async () => {
    const input = Buffer.from([0, 1, 2, 127, 128, 255, 65]);
    const output = Buffer.from([255, 0, 254, 66]);
    const request = workRequest('request-unary', '/unary?x=1', {
      headers: {
        authorization: 'Bearer wrong',
        'content-type': 'application/octet-stream',
        accept: 'application/octet-stream',
        'accept-encoding': 'identity',
        'x-qwen-client-id': 'client-a',
        'x-qwen-harness-protocol-version': '1',
        'x-qwen-harness-boot-id': BOOT_ID,
        'x-not-forwarded': 'secret',
      },
      body: input.toString('base64'),
    });
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [], requests: [request] } }
        : undefined,
    );
    const self = await unaryHarness((_req, res) => {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('X-Qwen-Harness-Boot-Id', BOOT_ID);
      res.setHeader('X-Not-Returned', 'secret');
      res.status(201).end(output);
    });
    start(java.url, self.selfUrl);

    await vi.waitFor(() => expect(java.replies).toHaveLength(1));
    expect(self.calls).toHaveLength(1);
    expect(self.calls[0]).toMatchObject({
      method: 'POST',
      path: '/unary?x=1',
      headers: {
        authorization: 'Bearer harness-secret',
        'content-type': 'application/octet-stream',
        accept: 'application/octet-stream',
        'accept-encoding': 'identity',
        'x-qwen-client-id': 'client-a',
        'x-qwen-harness-protocol-version': '1',
        'x-qwen-harness-boot-id': BOOT_ID,
        'content-length': String(input.length),
      },
    });
    expect(self.calls[0]!.body.equals(input)).toBe(true);
    expect(self.calls[0]!.headers['x-not-forwarded']).toBeUndefined();
    expect(java.replies[0]).toMatchObject({
      requestId: 'request-unary',
      authorization: 'Bearer harness-secret',
      body: {
        instanceId: 'pod-a',
        bootId: BOOT_ID,
        status: 201,
        headers: {
          'content-type': 'application/octet-stream',
          'x-qwen-harness-boot-id': BOOT_ID,
        },
      },
    });
    expect(java.replies[0]!.body['headers']).not.toHaveProperty(
      'x-not-returned',
    );
    expect(replyBytes(java.replies[0]!).equals(output)).toBe(true);
  });

  it('waits for a matching claim load before executing its request', async () => {
    const request = workRequest('request-after-load', '/after-load');
    const pullClaim = { ...claim, pullHeld: true };
    const java = await controlPlane((poll) =>
      poll === 1
        ? {
            status: 200,
            body: { claims: [pullClaim], requests: [request] },
          }
        : undefined,
    );
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const calls: string[] = [];
    const app = express();
    app.use(express.json());
    app.post('/session/:id/load', async (_req, res) => {
      calls.push('load-start');
      await loadGate;
      calls.push('load-end');
      res.status(200).json({});
    });
    app.post('/after-load', (_req, res) => {
      calls.push('request');
      res.setHeader('X-Qwen-Harness-Boot-Id', BOOT_ID);
      res.status(200).json({});
    });
    const url = await listen(app);
    start(java.url, () => url);

    await vi.waitFor(() => expect(calls).toEqual(['load-start']));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toEqual(['load-start']);
    releaseLoad();
    await vi.waitFor(() => expect(java.replies).toHaveLength(1));
    expect(calls).toEqual(['load-start', 'load-end', 'request']);
  });

  it('returns empty 204 and non-2xx responses without JSON coercion', async () => {
    const noContent = workRequest('request-204', '/no-content', {
      method: 'DELETE',
    });
    const failure = workRequest('request-error', '/error', { method: 'GET' });
    const java = await controlPlane((poll) =>
      poll === 1
        ? {
            status: 200,
            body: { claims: [], requests: [noContent, failure] },
          }
        : undefined,
    );
    const self = await unaryHarness((req, res) => {
      res.setHeader('X-Qwen-Harness-Boot-Id', BOOT_ID);
      if (req.url === '/no-content') {
        res.status(204).end();
        return;
      }
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(422).end(Buffer.from('{"code":"unprocessable"}'));
    });
    start(java.url, self.selfUrl);

    await vi.waitFor(() => expect(java.replies).toHaveLength(2));
    const empty = java.replies.find(
      (reply) => reply.requestId === 'request-204',
    )!;
    const error = java.replies.find(
      (reply) => reply.requestId === 'request-error',
    )!;
    expect(empty.body['status']).toBe(204);
    expect(replyBytes(empty)).toHaveLength(0);
    expect(error.body).toMatchObject({
      status: 422,
      headers: { 'content-type': 'application/problem+json' },
    });
    expect(replyBytes(error).toString()).toBe('{"code":"unprocessable"}');
    expect(self.calls.map((call) => call.method).sort()).toEqual([
      'DELETE',
      'GET',
    ]);
  });

  it('runs slow requests in parallel and never follows a redirect', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = workRequest('request-slow', '/slow');
    const fast = workRequest('request-fast', '/fast');
    const redirect = workRequest('request-redirect', '/redirect', {
      method: 'GET',
    });
    const java = await controlPlane((poll) =>
      poll === 1
        ? {
            status: 200,
            body: { claims: [], requests: [slow, fast, redirect] },
          }
        : undefined,
    );
    const self = await unaryHarness((req, res) => {
      res.setHeader('X-Qwen-Harness-Boot-Id', BOOT_ID);
      if (req.url === '/slow') {
        void gate.then(() => res.status(200).json({ slow: true }));
        return;
      }
      if (req.url === '/redirect') {
        res.setHeader('Location', '/redirect-target');
        res.status(302).end();
        return;
      }
      res.status(200).json({ fast: true });
    });
    start(java.url, self.selfUrl);

    await vi.waitFor(() => expect(java.replies).toHaveLength(2));
    expect(java.replies.map((reply) => reply.requestId).sort()).toEqual([
      'request-fast',
      'request-redirect',
    ]);
    expect(
      java.replies.find((reply) => reply.requestId === 'request-redirect')!
        .body['status'],
    ).toBe(302);
    expect(self.calls.some((call) => call.path === '/redirect-target')).toBe(
      false,
    );
    release();
    await vi.waitFor(() => expect(java.replies).toHaveLength(3));
  });

  it('refuses the event stream before execution', async () => {
    const stream = workRequest(
      'request-stream',
      `/session/${SESSION_ID}/events?cursor=0`,
      { method: 'GET' },
    );
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [], requests: [stream] } }
        : undefined,
    );
    const self = await unaryHarness();
    start(java.url, self.selfUrl);

    await vi.waitFor(() => expect(java.replies).toHaveLength(1));
    expect(self.calls).toHaveLength(0);
    expect(java.replies[0]!.body['status']).toBe(400);
    expect(JSON.parse(replyBytes(java.replies[0]!).toString())).toMatchObject({
      code: 'hosted_harness_streaming_refused',
    });
  });

  it('rejects non-origin-form paths and lets expired work lapse before execution', async () => {
    const invalid = workRequest('request-path', '//127.0.0.1/other');
    const expired = workRequest('request-expired', '/must-not-run', {
      deadline: Date.now() - 1,
    });
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [], requests: [invalid] } }
        : poll === 2
          ? { status: 200, body: { claims: [], requests: [expired] } }
          : undefined,
    );
    const self = await unaryHarness();
    start(java.url, self.selfUrl, () => 3, { pauseMs: 10 });

    await vi.waitFor(() => expect(java.polls.length).toBeGreaterThanOrEqual(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(self.calls).toHaveLength(0);
    expect(java.replies).toHaveLength(0);
    expect(logged()).toContain(
      'qwen serve: Harness work poll failed: invalid reply',
    );
  });

  it('does not re-execute an operation when its reply POST fails', async () => {
    const request = workRequest('request-reply-failure', '/mutate');
    const java = await controlPlane(
      () => ({ status: 200, body: { claims: [], requests: [request] } }),
      () => ({ status: 503, body: {} }),
    );
    const self = await unaryHarness();
    start(java.url, self.selfUrl, () => 3, { pauseMs: 10 });

    await vi.waitFor(() => expect(java.polls.length).toBeGreaterThan(3));
    expect(java.replies).toHaveLength(1);
    expect(self.calls).toHaveLength(1);
  });

  it('polls held work at zero slots and pauses again when ownership is pruned', async () => {
    let slots = 1;
    let owned = true;
    let releasePrune = false;
    const pullClaim = { ...claim, pullHeld: true };
    const java = await controlPlane((poll) => {
      if (poll === 1) {
        slots = 0;
        return { status: 200, body: { claims: [pullClaim] } };
      }
      if (poll === 2) return { status: 200, body: { claims: [] } };
      if (poll === 3 && !releasePrune) return undefined;
      return { status: 200, body: { claims: [] } };
    });
    const self = await harness();
    start(java.url, self.selfUrl, () => slots, {
      owns: () => owned,
      pauseMs: 10,
    });

    await vi.waitFor(() => expect(java.polls.length).toBeGreaterThanOrEqual(2));
    expect(java.polls[1]!.body['freeSlots']).toBe(0);
    await vi.waitFor(() => expect(java.polls.length).toBeGreaterThanOrEqual(3));
    owned = false;
    releasePrune = true;
    const pausedAt = java.polls.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(java.polls).toHaveLength(pausedAt);
  });

  it('stops renewal only for pull-held residents after a poll stall and cleans up on stop', async () => {
    const otherSession = '44444444-4444-4444-8444-444444444444';
    const java = await controlPlane((poll) =>
      poll === 1
        ? {
            status: 200,
            body: {
              claims: [
                { ...claim, pullHeld: true },
                {
                  ...claim,
                  sessionId: otherSession,
                  placementEpoch: 3,
                  pullHeld: false,
                },
              ],
            },
          }
        : { status: 403, body: { code: 'harness_work_poller_refused' } },
    );
    const self = await harness();
    const stopWriterRenewal = vi
      .fn(() => true)
      .mockImplementationOnce(() => false);
    const stop = start(java.url, self.selfUrl, () => 3, {
      stopWriterRenewal,
      stallMs: 60,
      watchdogIntervalMs: 5,
      refusedMs: 10,
      pauseMs: 5,
    });

    await vi.waitFor(() => expect(stopWriterRenewal).toHaveBeenCalledTimes(2));
    expect(stopWriterRenewal).toHaveBeenCalledWith(SESSION_ID, 2);
    expect(stopWriterRenewal).not.toHaveBeenCalledWith(otherSession, 3);
    await stop();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(stopWriterRenewal).toHaveBeenCalledTimes(2);
  });

  it('backs off longer after a refusal than after a failure, logging each change once', async () => {
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 403, body: { code: 'harness_work_poller_refused' } }
        : poll === 2 || poll === 3
          ? { status: 503, body: {} }
          : poll === 4
            ? { status: 200, body: { claims: [{ sessionId: 7 }] } }
            : poll === 5
              ? { status: 200, body: { claims: [] } }
              : undefined,
    );
    const self = await harness();
    start(java.url, self.selfUrl, () => 3, { pauseMs: 10, refusedMs: 300 });

    await vi.waitFor(() => expect(java.polls).toHaveLength(6), {
      timeout: 3_000,
    });
    expect(java.polls[1]!.at - java.polls[0]!.at).toBeGreaterThanOrEqual(290);
    expect(java.polls[2]!.at - java.polls[1]!.at).toBeLessThan(290);
    expect(self.loads).toHaveLength(0);
    expect(logged()).toEqual([
      'qwen serve: Harness work poll failed: 403 harness_work_poller_refused',
      'qwen serve: Harness work poll failed: 503',
      'qwen serve: Harness work poll failed: invalid reply',
      'qwen serve: Harness work poll recovered',
    ]);
  });

  it('doubles failed-poll backoff up to its cap', async () => {
    const java = await controlPlane(() => ({ status: 503, body: {} }));
    const self = await harness();
    start(java.url, self.selfUrl, () => 3, {
      pauseMs: 40,
      retryCapMs: 100,
    });

    await vi.waitFor(
      () => expect(java.polls.length).toBeGreaterThanOrEqual(6),
      {
        timeout: 3_000,
      },
    );
    const polls = java.polls.slice(0, 6);
    const backoffs = polls
      .slice(1)
      .map((poll, index) => poll.at - polls[index]!.at);
    expect(backoffs[0]).toBeGreaterThanOrEqual(30);
    expect(backoffs[1]).toBeGreaterThanOrEqual(70);
    for (const backoff of backoffs.slice(2)) {
      expect(backoff).toBeGreaterThanOrEqual(90);
      expect(backoff).toBeLessThan(300);
    }
  });

  it('retries a control plane it cannot reach', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) =>
      closed.listen(0, '127.0.0.1', resolve),
    );
    const { port } = closed.address() as AddressInfo;
    await new Promise((resolve) => closed.close(resolve));
    const self = await harness();
    start(new URL(`http://127.0.0.1:${port}`), self.selfUrl, () => 3, {
      pauseMs: 10,
    });

    await vi.waitFor(() =>
      expect(logged()[0]).toMatch(
        /^qwen serve: Harness work poll failed: .*ECONNREFUSED/u,
      ),
    );
  });

  it('stops a held poll at once', async () => {
    const java = await controlPlane(() => undefined);
    const self = await harness();
    const stop = start(java.url, self.selfUrl);
    await vi.waitFor(() => expect(java.polls).toHaveLength(1));

    const started = Date.now();
    await stop();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('accepts only an HTTP(S) origin, with plain HTTP on loopback alone', () => {
    expect(resolveHostedHarnessWorkUrl('http://127.0.0.1:8081').href).toBe(
      'http://127.0.0.1:8081/',
    );
    expect(
      resolveHostedHarnessWorkUrl('https://managed-agent.internal').href,
    ).toBe('https://managed-agent.internal/');
    for (const invalid of [
      'not a url',
      'ftp://127.0.0.1',
      'http://127.0.0.1:8081/internal',
      'http://user:pass@127.0.0.1:8081',
      'http://127.0.0.1:8081/?x=1',
    ])
      expect(() => resolveHostedHarnessWorkUrl(invalid)).toThrow(
        'QWEN_MANAGED_HARNESS_WORK_URL must be an HTTP(S) origin.',
      );
    expect(() =>
      resolveHostedHarnessWorkUrl('http://managed-agent.internal'),
    ).toThrow('must use HTTPS outside the loopback interface');
  });
});
