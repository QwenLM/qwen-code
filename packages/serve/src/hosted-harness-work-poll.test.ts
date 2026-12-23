/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeStderrLineSafe } from './support/utils/stdioHelpers.js';
import { createHostedHarnessContract } from './hosted-harness-contract.js';
import {
  createHostedHarnessLocalDispatch,
  type HostedHarnessLocalDispatch,
} from './hosted-harness-local-dispatch.js';
import {
  resolveHostedHarnessWorkUrl,
  startHostedHarnessWorkPoll,
} from './hosted-harness-work-poll.js';

vi.mock('./support/utils/stdioHelpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./support/utils/stdioHelpers.js')>()),
  writeStderrLineSafe: vi.fn(),
}));

const BOOT_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const DEFAULT_CAPABILITIES = { v: 1, features: ['hosted_harness_private_v1'] };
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
  vi.unstubAllEnvs();
  vi.mocked(writeStderrLineSafe).mockClear();
});

async function listen(app: express.Express): Promise<string> {
  const server = createServer(app);
  servers.add(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Answers poll n with answer(n); undefined holds it open. */
async function controlPlane(answer: (poll: number) => Reply) {
  const polls: Array<{
    authorization?: string;
    body: Record<string, unknown>;
    at: number;
  }> = [];
  const replies: Array<{
    target: string;
    authorization?: string;
    body: unknown;
  }> = [];
  const abandons: Array<{ authorization?: string; body: unknown }> = [];
  const app = express();
  app.use(express.json());
  app.post(
    /^\/internal\/managed-harness-work\/v1\/claims:abandon$/,
    (req, res) => {
      abandons.push({
        authorization: req.get('authorization'),
        body: req.body,
      });
      res.status(204).end();
    },
  );
  app.post('/internal/managed-harness-work/v1/requests/:target', (req, res) => {
    replies.push({
      target: req.params.target,
      authorization: req.get('authorization'),
      body: req.body,
    });
    res.status(204).end();
  });
  app.post('/internal/managed-harness-work/v1/poll', (req, res) => {
    polls.push({
      authorization: req.get('authorization'),
      body: req.body as Record<string, unknown>,
      at: Date.now(),
    });
    const reply = answer(polls.length);
    if (reply) res.status(reply.status).json(reply.body);
  });
  return { url: new URL(await listen(app)), polls, replies, abandons };
}

function localDispatch(app: express.Express): HostedHarnessLocalDispatch {
  return createHostedHarnessLocalDispatch(app, {
    token: 'harness-secret',
    host: () => '127.0.0.1:0',
  });
}

async function harness(status = 200, code = 'load_refused') {
  const loads: Array<{
    path: string;
    headers: Record<string, string | undefined>;
    body: unknown;
  }> = [];
  const app = express();
  app.use(express.json());
  app.get('/capabilities', (_req, res) => {
    res.json(DEFAULT_CAPABILITIES);
  });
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
    res.status(status).json(status === 200 ? {} : { code });
  });
  const calls: Array<{
    authorization?: string;
    bootId?: string;
    body: unknown;
  }> = [];
  app.post('/session/:id/decision', (req, res) => {
    calls.push({
      authorization: req.get('authorization'),
      bootId: req.get('x-qwen-harness-boot-id'),
      body: req.body,
    });
    res.set('x-qwen-harness-boot-id', BOOT_ID).status(202).json({
      accepted: true,
    });
  });
  return { dispatch: localDispatch(app), loads, calls };
}

function start(
  workUrl: URL,
  dispatch: HostedHarnessLocalDispatch,
  freeSlots: () => number = () => 3,
  delays: {
    pauseMs?: number;
    retryCapMs?: number;
    refusedMs?: number;
    stallMs?: number;
  } = {},
  stopWriterRenewal: (sessionId: string) => void = () => {},
) {
  const stop = startHostedHarnessWorkPoll({
    workUrl,
    dispatch,
    token: 'harness-secret',
    contract,
    freeSlots,
    owns: () => true,
    stopWriterRenewal,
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
    start(java.url, self.dispatch);

    await vi.waitFor(() => expect(self.loads).toHaveLength(1));
    expect(java.polls[0]).toMatchObject({
      authorization: 'Bearer harness-secret',
      body: {
        instanceId: 'pod-a',
        bootId: BOOT_ID,
        capabilityDigest: contract.capabilityDigest,
        features: contract.features,
        freeSlots: 3,
        waitMillis: 0,
        capabilities: DEFAULT_CAPABILITIES,
      },
    });
    await vi.waitFor(() => expect(java.polls.length).toBeGreaterThanOrEqual(2));
    expect(java.polls[1]!.body).toMatchObject({ waitMillis: 20_000 });
    // Without a Turn limit the control plane does not hold prompts back.
    expect(java.polls[0]!.body).not.toHaveProperty('turnSlots');
    expect(contract.features).toContain('work-pull/1');
    expect(contract.features).toContain('holder-channel/1');
    expect(contract.features).toContain('first-placement/1');
    expect(contract.features).toContain('boot-lease/1');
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

  it('waits until its own capabilities object is readable before sending the first poll', async () => {
    const java = await controlPlane((poll) =>
      poll === 1 ? { status: 200, body: { claims: [] } } : undefined,
    );
    const document = { v: 1, features: ['hosted_harness_private_v1'] };
    const reads: Array<string | undefined> = [];
    const app = express();
    app.get('/capabilities', (req, res) => {
      reads.push(req.get('authorization'));
      if (reads.length === 1) {
        res.status(503).json({ error: 'Hosted Harness is starting.' });
        return;
      }
      if (reads.length === 2) {
        res.json([]);
        return;
      }
      res.json(document);
    });
    const started = Date.now();
    // Large pauseMs verifies startup retries local /capabilities quickly rather
    // than waiting a full steady-state pause on each 503 during bootstrap swap.
    start(java.url, localDispatch(app), () => 3, { pauseMs: 5_000 });

    await vi.waitFor(() => expect(java.polls).toHaveLength(2), {
      timeout: 3_000,
    });
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(java.polls[0]!.body['capabilities']).toEqual(document);
    expect(java.polls[1]!.body['capabilities']).toEqual(document);
    expect(reads).toEqual([
      'Bearer harness-secret',
      'Bearer harness-secret',
      'Bearer harness-secret',
    ]);
  });

  it('stops cleanly while waiting for local capabilities without polling', async () => {
    const java = await controlPlane(() => ({
      status: 200,
      body: { claims: [] },
    }));
    let reads = 0;
    const app = express();
    app.get('/capabilities', (_req, res) => {
      reads += 1;
      res.status(503).json({ error: 'Hosted Harness is starting.' });
    });
    const stop = start(java.url, localDispatch(app), () => 3, {
      pauseMs: 5_000,
    });

    await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(2));
    expect(java.polls).toHaveLength(0);
    const stoppedAt = Date.now();
    await stop();
    expect(Date.now() - stoppedAt).toBeLessThan(1_000);
    expect(java.polls).toHaveLength(0);
  });

  it('loads a re-offered claim once, leaves a failed load to lapse, and paces the re-offers', async () => {
    const java = await controlPlane(() => ({
      status: 200,
      body: { claims: [claim] },
    }));
    const self = await harness(409);
    start(java.url, self.dispatch, () => 3, { pauseMs: 50 });

    await vi.waitFor(() => {
      expect(java.polls.length).toBeGreaterThan(4);
      expect(logged()).toContain(
        `qwen serve: claimed Session ${SESSION_ID} at placement 2 did not load: 409 load_refused`,
      );
    });
    expect(self.loads).toHaveLength(1);
    expect(java.abandons).toEqual([]);
    // The first reply carried a new claim, so the second poll followed at
    // once; every later reply only re-offered it.
    for (let index = 2; index < 5; index += 1)
      expect(
        java.polls[index]!.at - java.polls[index - 1]!.at,
      ).toBeGreaterThanOrEqual(40);
  });

  it('abandons a claim its own load refused while draining', async () => {
    const java = await controlPlane((poll) =>
      poll === 1 ? { status: 200, body: { claims: [claim] } } : undefined,
    );
    const self = await harness(409, 'hosted_harness_quiescing');
    start(java.url, self.dispatch);

    await vi.waitFor(() => expect(java.abandons).toHaveLength(1));
    expect(java.abandons[0]).toEqual({
      authorization: 'Bearer harness-secret',
      body: {
        tenantId: 'tenant-a',
        sessionId: SESSION_ID,
        placementEpoch: 2,
        instanceId: 'pod-a',
        bootId: BOOT_ID,
      },
    });
    expect(self.loads).toHaveLength(1);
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
    start(java.url, self.dispatch);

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
    start(java.url, self.dispatch, () => slots, { pauseMs: 10 });

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(java.polls).toHaveLength(0);
    slots = 2;
    await vi.waitFor(() => expect(java.polls).toHaveLength(1));
    expect(java.polls[0]!.body['freeSlots']).toBe(2);
  });

  it('runs a delivered request through its own listener and posts the answer back', async () => {
    const request = {
      requestId: 'request-1',
      tenantId: 'tenant-a',
      sessionId: SESSION_ID,
      placementEpoch: 2,
      method: 'POST',
      path: `/session/${SESSION_ID}/decision`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer forged',
        'X-Qwen-Harness-Boot-Id': BOOT_ID,
      },
      body: Buffer.from('{"decision":"approve"}').toString('base64'),
      deadline: Date.now() + 30_000,
    };
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [], requests: [request] } }
        : undefined,
    );
    const self = await harness();
    start(java.url, self.dispatch);

    await vi.waitFor(() => expect(java.replies).toHaveLength(1));
    expect(self.calls).toEqual([
      {
        authorization: 'Bearer harness-secret',
        bootId: BOOT_ID,
        body: { decision: 'approve' },
      },
    ]);
    expect(java.replies[0]).toEqual({
      target: 'request-1:reply',
      authorization: 'Bearer harness-secret',
      body: {
        tenantId: 'tenant-a',
        instanceId: 'pod-a',
        bootId: BOOT_ID,
        status: 202,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'x-qwen-harness-boot-id': BOOT_ID,
        },
        body: Buffer.from('{"accepted":true}').toString('base64'),
      },
    });
    // A reply with requests is followed by the next poll at once.
    await vi.waitFor(() => expect(java.polls).toHaveLength(2));
  });

  it.each(['1', '0'])(
    'tells the prompt route when it received a prompt with QWEN_SERVE_DEBUG=%s',
    async (debug) => {
      vi.stubEnv('QWEN_SERVE_DEBUG', debug);
      const before = Date.now();
      const java = await controlPlane((poll) =>
        poll === 1
          ? {
              status: 200,
              body: {
                claims: [],
                requests: [
                  {
                    requestId: 'request-1',
                    tenantId: 'tenant-a',
                    sessionId: SESSION_ID,
                    placementEpoch: 2,
                    method: 'POST',
                    path: `/session/${SESSION_ID}/prompt`,
                    headers: {},
                    body: null,
                  },
                ],
              },
            }
          : undefined,
      );
      let received: string | undefined;
      const app = express();
      app.get('/capabilities', (_req, res) => {
        res.json(DEFAULT_CAPABILITIES);
      });
      app.post('/session/:id/prompt', (req, res) => {
        received = req.get('x-qwen-turn-received-at');
        res.status(202).end();
      });
      start(java.url, localDispatch(app));

      await vi.waitFor(() => expect(java.replies).toHaveLength(1));
      if (debug === '0') expect(received).toBeUndefined();
      else expect(Number(received)).toBeGreaterThanOrEqual(before);
    },
  );

  it('reports its free Turn slots, counting a delivered prompt until it is answered, and polls briefly while none is free', async () => {
    const prompt = {
      requestId: 'prompt-1',
      tenantId: 'tenant-a',
      sessionId: SESSION_ID,
      placementEpoch: 2,
      method: 'POST',
      path: `/session/${SESSION_ID}/prompt`,
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('{}').toString('base64'),
      deadline: Date.now() + 30_000,
    };
    let answer: (poll: number) => Reply = () => undefined;
    const java = await controlPlane((poll) => answer(poll));
    answer = (poll) => {
      if (poll === 1)
        return { status: 200, body: { claims: [], requests: [prompt] } };
      // The control plane would answer a zero-slot poll within its wait.
      return java.polls[poll - 1]!.body['turnSlots'] === 0
        ? { status: 200, body: { claims: [], requests: [] } }
        : undefined;
    };
    let admit!: () => void;
    const admitted = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const app = express();
    app.get('/capabilities', (_req, res) => {
      res.json(DEFAULT_CAPABILITIES);
    });
    app.post('/session/:id/prompt', async (_req, res) => {
      await admitted;
      res.status(202).json({});
    });
    const delivering: string[][] = [];
    const stop = startHostedHarnessWorkPoll({
      workUrl: java.url,
      dispatch: localDispatch(app),
      token: 'harness-secret',
      contract,
      freeSlots: () => 1,
      turnSlots: (sessions) => {
        delivering.push([...sessions]);
        return 1 - sessions.size;
      },
      owns: () => true,
      stopWriterRenewal: () => {},
      pauseMs: 20,
    });
    stops.add(stop);

    await vi.waitFor(() =>
      expect(java.polls.some((poll) => poll.body['turnSlots'] === 0)).toBe(
        true,
      ),
    );
    expect(java.polls[0]!.body).toMatchObject({
      turnSlots: 1,
      waitMillis: 0,
    });
    expect(
      java.polls.find((poll) => poll.body['turnSlots'] === 0)!.body,
    ).toMatchObject({ waitMillis: 250 });
    expect(delivering).toContainEqual([SESSION_ID]);
    admit();
    await vi.waitFor(() => expect(java.replies).toHaveLength(1));
    await vi.waitFor(() =>
      expect(java.polls.at(-1)!.body).toMatchObject({
        turnSlots: 1,
        waitMillis: 20_000,
      }),
    );
  });

  it('polls briefly only while its claim loads take every cold-open slot', async () => {
    let loadDone = false;
    const java = await controlPlane((poll) =>
      poll === 1
        ? {
            status: 200,
            body: {
              claims: [claim],
              requests: [
                {
                  requestId: 'decision-1',
                  tenantId: 'tenant-a',
                  sessionId: '33333333-3333-4333-8333-333333333333',
                  placementEpoch: 2,
                  method: 'POST',
                  path: '/session/33333333-3333-4333-8333-333333333333/decision',
                  headers: {},
                  body: null,
                  deadline: Date.now() + 30_000,
                },
              ],
            },
          }
        : loadDone
          ? undefined
          : { status: 200, body: { claims: [], requests: [] } },
    );
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const app = express();
    app.get('/capabilities', (_req, res) => {
      res.json(DEFAULT_CAPABILITIES);
    });
    app.post('/session/:id/decision', (_req, res) => {
      res.status(202).json({});
    });
    app.post('/session/:id/load', async (_req, res) => {
      await finished;
      res.json({});
    });
    // The slot stays taken after the load, as when the Session limit is full.
    let polled = 0;
    start(java.url, localDispatch(app), () => (polled++ === 0 ? 1 : 0));

    await vi.waitFor(() => expect(java.polls.length).toBeGreaterThan(2));
    expect(java.polls[0]!.body).toMatchObject({
      freeSlots: 1,
      waitMillis: 0,
    });
    expect(java.polls[2]!.body).toMatchObject({
      freeSlots: 0,
      waitMillis: 250,
    });
    finish();
    await vi.waitFor(() =>
      expect(java.polls.at(-1)!.body).toMatchObject({
        freeSlots: 0,
        waitMillis: 20_000,
      }),
    );
    loadDone = true;
  });

  it.each([
    ['create', '/session'],
    ['load', `/session/${SESSION_ID}/load`],
  ])(
    'polls briefly while a delivered %s takes the last cold-open slot, and reports the slot once it is free',
    async (_open, path) => {
      const open = {
        requestId: 'open-1',
        tenantId: 'tenant-a',
        sessionId: SESSION_ID,
        placementEpoch: 2,
        method: 'POST',
        path,
        headers: {},
        body: null,
        deadline: Date.now() + 30_000,
      };
      let free = 1;
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const java = await controlPlane((poll) => {
        if (poll === 1) {
          return {
            status: 200,
            body: { claims: [{ ...claim, load: null }], requests: [] },
          };
        }
        if (poll === 2) {
          free = 0;
          return { status: 200, body: { claims: [], requests: [open] } };
        }
        // Holds only a long poll, as the control plane does without work.
        return java.polls.at(-1)!.body['waitMillis'] === 250
          ? { status: 200, body: { claims: [], requests: [] } }
          : undefined;
      });
      const app = express();
      app.get('/capabilities', (_req, res) => {
        res.json(DEFAULT_CAPABILITIES);
      });
      app.post(path, async (_req, res) => {
        await finished;
        free = 1;
        // No prompt follows a failed open to end the poll.
        res.status(500).json({});
      });
      start(java.url, localDispatch(app), () => free);

      await vi.waitFor(() => expect(java.polls.length).toBeGreaterThan(3));
      expect(java.polls[2]!.body).toMatchObject({
        freeSlots: 0,
        waitMillis: 250,
      });
      finish();
      await vi.waitFor(() =>
        expect(java.polls.at(-1)!.body).toMatchObject({
          freeSlots: 1,
          waitMillis: 20_000,
        }),
      );
    },
  );

  it('counts only delivered prompts against its Turn slots, and frees a refused prompt once its refusal is posted', async () => {
    const other = '33333333-3333-4333-8333-333333333333';
    const item = (requestId: string, sessionId: string, path: string) => ({
      requestId,
      tenantId: 'tenant-a',
      sessionId,
      placementEpoch: 2,
      method: 'POST',
      path,
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('{}').toString('base64'),
      deadline: Date.now() + 30_000,
    });
    let answer: (poll: number) => Reply = () => undefined;
    const java = await controlPlane((poll) => answer(poll));
    answer = (poll) => {
      if (poll === 1)
        return {
          status: 200,
          body: {
            claims: [],
            requests: [
              item('decision-1', SESSION_ID, `/session/${SESSION_ID}/decision`),
              item('prompt-1', other, `/session/${other}/prompt`),
            ],
          },
        };
      return java.polls[poll - 1]!.body['turnSlots'] === 0
        ? { status: 200, body: { claims: [], requests: [] } }
        : undefined;
    };
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = express();
    app.get('/capabilities', (_req, res) => {
      res.json(DEFAULT_CAPABILITIES);
    });
    app.post('/session/:id/decision', async (_req, res) => {
      await released;
      res.status(204).end();
    });
    app.post('/session/:id/prompt', async (_req, res) => {
      await released;
      res.status(409).json({ code: 'hosted_turn_active' });
    });
    const delivering: string[][] = [];
    const stop = startHostedHarnessWorkPoll({
      workUrl: java.url,
      dispatch: localDispatch(app),
      token: 'harness-secret',
      contract,
      freeSlots: () => 1,
      turnSlots: (sessions) => {
        delivering.push([...sessions]);
        return 1 - sessions.size;
      },
      owns: () => true,
      stopWriterRenewal: () => {},
      pauseMs: 20,
    });
    stops.add(stop);

    await vi.waitFor(() => expect(delivering).toContainEqual([other]));
    // The decision in flight for SESSION_ID holds no slot.
    expect(delivering.flat()).not.toContain(SESSION_ID);
    release();
    await vi.waitFor(() => expect(java.replies).toHaveLength(2));
    await vi.waitFor(() =>
      expect(java.polls.at(-1)!.body).toMatchObject({ turnSlots: 1 }),
    );
  });

  it('skips a Session request whose deadline has passed without dispatching or replying', async () => {
    const expired = {
      requestId: 'expired-1',
      tenantId: 'tenant-a',
      sessionId: SESSION_ID,
      placementEpoch: 2,
      method: 'POST',
      path: `/session/${SESSION_ID}/decision`,
      headers: {
        'Content-Type': 'application/json',
        'X-Qwen-Harness-Boot-Id': BOOT_ID,
      },
      body: Buffer.from('{"decision":"stale"}').toString('base64'),
      deadline: Date.now() - 1,
    };
    const live = {
      ...expired,
      requestId: 'live-1',
      body: Buffer.from('{"decision":"fresh"}').toString('base64'),
      deadline: Date.now() + 30_000,
    };
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [], requests: [expired, live] } }
        : undefined,
    );
    const self = await harness();
    const stop = start(java.url, self.dispatch);

    await vi.waitFor(() => expect(java.replies).toHaveLength(1));
    await vi.waitFor(() => expect(java.polls).toHaveLength(2));
    await vi.waitFor(() => expect(stop.inFlightCount()).toBe(0));
    expect(self.calls).toEqual([
      {
        authorization: 'Bearer harness-secret',
        bootId: BOOT_ID,
        body: { decision: 'fresh' },
      },
    ]);
    expect(java.replies.map((reply) => reply.target)).toEqual(['live-1:reply']);
    expect(logged()).toContain(
      `qwen serve: skipped expired request expired-1 for Session ${SESSION_ID}`,
    );
  });

  it('skips a Session request whose deadline passes while waiting for its claim load', async () => {
    const baseNow = 1_764_260_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    let finishClaimLoad: (() => void) | undefined;
    try {
      const attach = {
        requestId: 'attach-expired',
        tenantId: 'tenant-a',
        sessionId: SESSION_ID,
        placementEpoch: 2,
        method: 'POST',
        path: `/session/${SESSION_ID}/load`,
        headers: {
          'Content-Type': 'application/json',
          'X-Qwen-Harness-Boot-Id': BOOT_ID,
        },
        body: Buffer.from('{"driveManagedRuntimeRecovery":true}').toString(
          'base64',
        ),
        deadline: baseNow + 5_000,
      };
      const java = await controlPlane((poll) =>
        poll === 1
          ? { status: 200, body: { claims: [claim], requests: [attach] } }
          : undefined,
      );
      const loadEvents: string[] = [];
      const app = express();
      app.use(express.json());
      app.get('/capabilities', (_req, res) => {
        res.json(DEFAULT_CAPABILITIES);
      });
      app.post('/session/:id/load', async (req, res) => {
        if (req.body?.passiveManagedRuntimeRecovery === true) {
          loadEvents.push('claim-start');
          await new Promise<void>((resolve) => {
            finishClaimLoad = resolve;
          });
          loadEvents.push('claim-end');
          res.status(200).json({ attached: true });
          return;
        }
        loadEvents.push('channel-load');
        res.status(200).json({ attached: true });
      });
      const stop = start(java.url, localDispatch(app));

      await vi.waitFor(() => expect(loadEvents).toEqual(['claim-start']));
      expect(stop.inFlightCount()).toBe(1);

      nowSpy.mockReturnValue(attach.deadline);
      finishClaimLoad!();

      await vi.waitFor(() => expect(stop.inFlightCount()).toBe(0));
      expect(loadEvents).toEqual(['claim-start', 'claim-end']);
      expect(java.replies).toEqual([]);
      expect(logged()).toContain(
        `qwen serve: skipped expired request attach-expired for Session ${SESSION_ID}`,
      );
    } finally {
      finishClaimLoad?.();
      nowSpy.mockRestore();
    }
  });

  it('rejects a poll reply with a non-integer request deadline', async () => {
    const malformed = {
      requestId: 'bad-deadline',
      tenantId: 'tenant-a',
      sessionId: SESSION_ID,
      placementEpoch: 2,
      method: 'POST',
      path: `/session/${SESSION_ID}/decision`,
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('{}').toString('base64'),
      deadline: '2026-12-05T00:00:00Z',
    };
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [], requests: [malformed] } }
        : undefined,
    );
    const self = await harness();
    start(java.url, self.dispatch);

    await vi.waitFor(() =>
      expect(logged()).toContain(
        'qwen serve: Harness work poll failed: invalid reply',
      ),
    );
    expect(self.calls).toEqual([]);
    expect(java.replies).toEqual([]);
  });

  it('takes package preparations with only a preparation slot and asks for more once they are answered', async () => {
    const preparation = {
      requestId: 'prep-1',
      tenantId: 'tenant-a',
      sessionId: null,
      placementEpoch: 0,
      method: 'POST',
      path: '/internal/hosted-harness/v1/managed-packages/linked/preview',
      headers: {
        'content-type': 'application/json',
        'x-qwen-harness-protocol-version': '1',
        'X-Qwen-Harness-Boot-Id': BOOT_ID,
      },
      body: Buffer.from('{"metadata":{}}').toString('base64'),
      deadline: 1_764_260_660_000,
    };
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [], requests: [preparation] } }
        : undefined,
    );
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const received: unknown[] = [];
    const app = express();
    app.use(express.json());
    app.get('/capabilities', (_req, res) => {
      res.json(DEFAULT_CAPABILITIES);
    });
    app.post(preparation.path, async (req, res) => {
      received.push(req.body);
      await answered;
      res.status(200).json({ manifest: { name: 'sample' } });
    });
    const stopWriterRenewal = vi.fn();
    stops.add(
      startHostedHarnessWorkPoll({
        workUrl: java.url,
        dispatch: localDispatch(app),
        token: 'harness-secret',
        contract,
        freeSlots: () => 0,
        preparationSlots: () => 2,
        owns: () => true,
        stopWriterRenewal,
        pauseMs: 10,
        stallMs: 50,
      }),
    );

    await vi.waitFor(() => expect(received).toEqual([{ metadata: {} }]));
    expect(java.polls[0]!.body).toMatchObject({
      freeSlots: 0,
      preparationSlots: 2,
    });
    // Its preparation takes a slot only once its local request arrives, so
    // no more is asked for while it is unanswered.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(java.polls).toHaveLength(1);
    answer();
    await vi.waitFor(() => expect(java.replies).toHaveLength(1));
    expect(java.replies[0]).toMatchObject({
      target: 'prep-1:reply',
      body: {
        tenantId: 'tenant-a',
        bootId: BOOT_ID,
        status: 200,
        body: Buffer.from('{"manifest":{"name":"sample"}}').toString('base64'),
      },
    });
    await vi.waitFor(() => expect(java.polls).toHaveLength(2));
    expect(java.polls[1]!.body['preparationSlots']).toBe(2);
    // Session-free work holds no Session, so a stall stops no writer renewal.
    expect(stopWriterRenewal).not.toHaveBeenCalled();
  });

  it('answers a package preparation it cannot run locally at once, even while stopping', async () => {
    const preparation = (requestId: string) => ({
      requestId,
      tenantId: 'tenant-a',
      sessionId: null,
      placementEpoch: 0,
      method: 'POST',
      path: '/internal/hosted-harness/v1/managed-packages/linked/preview',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{"metadata":{}}').toString('base64'),
      deadline: 1_764_260_660_000,
    });
    const unavailable = {
      status: 503,
      body: Buffer.from(
        '{"code":"managed_package_preparation_unavailable"}',
      ).toString('base64'),
    };
    const java = await controlPlane((poll) =>
      poll <= 2
        ? {
            status: 200,
            body: { claims: [], requests: [preparation(`prep-${poll}`)] },
          }
        : undefined,
    );
    let received = 0;
    const app = express();
    app.get('/capabilities', (_req, res) => {
      res.json(DEFAULT_CAPABILITIES);
    });
    // The first is lost on the way to its own listener; the second is still
    // running when the poll stops.
    app.post(preparation('').path, (req) => {
      received += 1;
      if (received === 1) req.socket.destroy();
    });
    const stop = startHostedHarnessWorkPoll({
      workUrl: java.url,
      dispatch: localDispatch(app),
      token: 'harness-secret',
      contract,
      freeSlots: () => 0,
      preparationSlots: () => 1,
      owns: () => true,
      stopWriterRenewal: () => {},
      pauseMs: 10,
    });
    stops.add(stop);

    await vi.waitFor(() => expect(received).toBe(2));
    expect(java.replies).toHaveLength(1);
    expect(java.replies[0]).toMatchObject({
      target: 'prep-1:reply',
      body: unavailable,
    });
    await stop();
    expect(java.replies).toHaveLength(2);
    expect(java.replies[1]).toMatchObject({
      target: 'prep-2:reply',
      body: unavailable,
    });
  });

  it('waits for a Session claim load before running its channel requests without blocking other Sessions', async () => {
    const otherSessionId = '33333333-3333-4333-8333-333333333333';
    const samePollAttach = {
      requestId: 'attach-same-poll',
      tenantId: 'tenant-a',
      sessionId: SESSION_ID,
      placementEpoch: 2,
      method: 'POST',
      path: `/session/${SESSION_ID}/load`,
      headers: {
        'Content-Type': 'application/json',
        'X-Qwen-Harness-Boot-Id': BOOT_ID,
      },
      body: Buffer.from('{"driveManagedRuntimeRecovery":true}').toString(
        'base64',
      ),
    };
    const nextPollAttach = {
      ...samePollAttach,
      requestId: 'attach-next-poll',
    };
    const otherRequest = {
      requestId: 'other-session-call',
      tenantId: 'tenant-a',
      sessionId: otherSessionId,
      placementEpoch: 1,
      method: 'POST',
      path: `/session/${otherSessionId}/decision`,
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('{"decision":"allow"}').toString('base64'),
    };
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [claim], requests: [samePollAttach] } }
        : poll === 2
          ? {
              status: 200,
              body: {
                claims: [claim],
                requests: [nextPollAttach, otherRequest],
              },
            }
          : undefined,
    );

    let finishClaimLoad: (() => void) | undefined;
    const opening = new Set<string>();
    const loadEvents: string[] = [];
    const otherCalls: string[] = [];
    const app = express();
    app.use(express.json());
    app.get('/capabilities', (_req, res) => {
      res.json(DEFAULT_CAPABILITIES);
    });
    app.post('/session/:id/load', async (req, res) => {
      const id = req.params.id;
      if (opening.has(id)) {
        loadEvents.push('overlap');
        res.status(409).json({ code: 'hosted_session_already_attached' });
        return;
      }
      if (req.body?.passiveManagedRuntimeRecovery === true) {
        opening.add(id);
        loadEvents.push('claim-start');
        await new Promise<void>((resolve) => {
          finishClaimLoad = resolve;
        });
        opening.delete(id);
        loadEvents.push('claim-end');
        res.status(200).json({ attached: true });
        return;
      }
      loadEvents.push('channel-load');
      res.status(200).json({ attached: true });
    });
    app.post('/session/:id/decision', (req, res) => {
      otherCalls.push(req.params.id);
      res.status(202).json({ accepted: true });
    });
    start(java.url, localDispatch(app));

    await vi.waitFor(() => expect(loadEvents).toEqual(['claim-start']));
    // An unrelated Session's request runs while the claim load is still open.
    await vi.waitFor(() => expect(otherCalls).toEqual([otherSessionId]));
    await vi.waitFor(() => expect(java.replies).toHaveLength(1));
    expect(java.replies.map((reply) => reply.target)).toEqual([
      'other-session-call:reply',
    ]);
    expect(loadEvents).toEqual(['claim-start']);

    finishClaimLoad!();

    await vi.waitFor(() => expect(java.replies).toHaveLength(3));
    expect(loadEvents).toEqual([
      'claim-start',
      'claim-end',
      'channel-load',
      'channel-load',
    ]);
    const attachReplies = java.replies.filter(
      (reply) => reply.target !== 'other-session-call:reply',
    );
    expect(
      attachReplies.map((reply) => (reply.body as { status: number }).status),
    ).toEqual([200, 200]);
  });

  it('does not hold a channel request behind a slow claims:abandon report', async () => {
    const channelLoad = {
      requestId: 'attach-while-draining',
      tenantId: 'tenant-a',
      sessionId: SESSION_ID,
      placementEpoch: 2,
      method: 'POST',
      path: `/session/${SESSION_ID}/load`,
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('{"driveManagedRuntimeRecovery":true}').toString(
        'base64',
      ),
    };
    const replies: Array<{ target: string; status: number }> = [];
    let abandonArrived = false;
    const javaApp = express();
    javaApp.use(express.json());
    javaApp.post(
      /^\/internal\/managed-harness-work\/v1\/claims:abandon$/,
      (_req, _res) => {
        // Hold the abandon response open to prove channel requests do not wait on it.
        abandonArrived = true;
      },
    );
    javaApp.post(
      '/internal/managed-harness-work/v1/requests/:target',
      (req, res) => {
        replies.push({
          target: req.params.target,
          status: (req.body as { status: number }).status,
        });
        res.status(204).end();
      },
    );
    let pollCount = 0;
    javaApp.post('/internal/managed-harness-work/v1/poll', (_req, res) => {
      pollCount += 1;
      if (pollCount === 1)
        res.status(200).json({ claims: [claim], requests: [channelLoad] });
    });
    const javaUrl = new URL(await listen(javaApp));
    const self = await harness(409, 'hosted_harness_quiescing');
    start(javaUrl, self.dispatch);

    await vi.waitFor(() => {
      expect(abandonArrived).toBe(true);
      expect(replies).toEqual([
        { target: 'attach-while-draining:reply', status: 409 },
      ]);
    });
  });

  it('keeps polling without a free slot while it holds a claimed Session, leaving re-offers unloaded', async () => {
    const other = {
      ...claim,
      sessionId: '33333333-3333-4333-8333-333333333333',
      placementEpoch: 5,
    };
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [claim] } }
        : poll === 2
          ? { status: 200, body: { claims: [other] } }
          : undefined,
    );
    const self = await harness();
    let calls = 0;
    start(java.url, self.dispatch, () => (calls++ === 0 ? 1 : 0));

    await vi.waitFor(() => expect(java.polls).toHaveLength(3));
    expect(java.polls[1]!.body['freeSlots']).toBe(0);
    expect(self.loads).toHaveLength(1);
    expect(java.polls[2]!.at - java.polls[1]!.at).toBeGreaterThanOrEqual(20);
  });

  it('takes a placement-only claim without a load and keeps polling for its create without a free slot', async () => {
    const placementOnly = { ...claim, load: null };
    const create = {
      requestId: 'request-1',
      tenantId: 'tenant-a',
      sessionId: SESSION_ID,
      placementEpoch: 2,
      method: 'POST',
      path: `/session/${SESSION_ID}/decision`,
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('{}').toString('base64'),
    };
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [placementOnly] } }
        : poll === 2
          ? {
              status: 200,
              body: { claims: [placementOnly], requests: [create] },
            }
          : undefined,
    );
    const self = await harness();
    let calls = 0;
    start(java.url, self.dispatch, () => (calls++ === 0 ? 1 : 0));

    // The create arrives in the second poll, and the Session it made is held.
    await vi.waitFor(() => expect(java.polls).toHaveLength(3));
    expect(java.polls[1]!.body['freeSlots']).toBe(0);
    expect(java.polls[2]!.body['freeSlots']).toBe(0);
    expect(self.calls).toHaveLength(1);
    expect(self.loads).toHaveLength(0);
  });

  it('lists the claims whose load it started and polls again at once after a reply that also carries requests', async () => {
    const placementOnly = {
      ...claim,
      sessionId: '33333333-3333-4333-8333-333333333333',
      load: null,
    };
    const request = {
      requestId: 'request-1',
      tenantId: 'tenant-a',
      sessionId: SESSION_ID,
      placementEpoch: 2,
      method: 'POST',
      path: `/session/${SESSION_ID}/decision`,
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('{}').toString('base64'),
    };
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [claim, placementOnly] } }
        : poll === 2
          ? {
              status: 200,
              body: { claims: [claim, placementOnly], requests: [request] },
            }
          : undefined,
    );
    const self = await harness();
    start(java.url, self.dispatch, () => 3, { pauseMs: 5_000 });

    // A paced third poll would come only after the five-second pause.
    await vi.waitFor(() => expect(java.polls).toHaveLength(3));
    expect(java.polls[0]!.body['startedClaims']).toEqual([]);
    for (const poll of java.polls.slice(1))
      expect(poll.body['startedClaims']).toEqual([
        { tenantId: 'tenant-a', sessionId: SESSION_ID, placementEpoch: 2 },
      ]);
    expect(self.loads).toHaveLength(1);
    await vi.waitFor(() => expect(self.calls).toHaveLength(1));
  });

  it('polls again at once after a started re-offer arrives with a new placement-only claim, then paces their re-offers', async () => {
    const placementOnly = {
      ...claim,
      sessionId: '33333333-3333-4333-8333-333333333333',
      load: null,
    };
    const java = await controlPlane((poll) => ({
      status: 200,
      body: { claims: poll === 1 ? [claim] : [claim, placementOnly] },
    }));
    const self = await harness();
    start(java.url, self.dispatch, () => 3, { pauseMs: 5_000 });

    await vi.waitFor(() => expect(java.polls).toHaveLength(3));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(java.polls).toHaveLength(3);
    expect(self.loads).toHaveLength(1);
  });

  it('paces re-offers first seen without a free slot, including a placement-only one', async () => {
    const placementOnly = {
      ...claim,
      sessionId: '33333333-3333-4333-8333-333333333333',
      load: null,
    };
    const java = await controlPlane((poll) => ({
      status: 200,
      body: {
        claims:
          poll === 1
            ? [placementOnly]
            : [claim, { ...placementOnly, placementEpoch: 3 }],
      },
    }));
    const self = await harness();
    let calls = 0;
    start(java.url, self.dispatch, () => (calls++ === 0 ? 1 : 0), {
      pauseMs: 5_000,
    });

    await vi.waitFor(() => expect(java.polls).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(java.polls).toHaveLength(2);
    expect(self.loads).toHaveLength(0);
  });

  it('stops writer renewal of a Session it received a request for once polls stall', async () => {
    const request = {
      requestId: 'request-1',
      tenantId: 'tenant-a',
      sessionId: SESSION_ID,
      placementEpoch: 2,
      method: 'POST',
      path: `/session/${SESSION_ID}/decision`,
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('{}').toString('base64'),
    };
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [], requests: [request] } }
        : { status: 500, body: { code: 'unavailable' } },
    );
    const self = await harness();
    const stopped = vi.fn();
    start(
      java.url,
      self.dispatch,
      () => 1,
      { retryCapMs: 40, stallMs: 150 },
      stopped,
    );

    await vi.waitFor(() => expect(stopped).toHaveBeenCalledWith(SESSION_ID));
    expect(self.loads).toHaveLength(0);
  });

  it('stops writer renewal of its held Sessions once polls stall', async () => {
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [claim] } }
        : { status: 500, body: { code: 'unavailable' } },
    );
    const self = await harness();
    const stopped = vi.fn();
    let calls = 0;
    start(
      java.url,
      self.dispatch,
      () => (calls++ === 0 ? 1 : 0),
      { retryCapMs: 40, stallMs: 150 },
      stopped,
    );

    await vi.waitFor(() => expect(stopped).toHaveBeenCalledWith(SESSION_ID));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(self.loads).toHaveLength(1);
    expect(logged()).toContain(
      'qwen serve: Harness work poll stalled; stopped writer renewal of 1 held Session(s)',
    );
  });

  it('renews its held writers once a poll reply carries a new boot lease epoch', async () => {
    const epochs = [undefined, 1, 1, 2, 2];
    const java = await controlPlane((poll) =>
      poll <= epochs.length
        ? {
            status: 200,
            body: {
              claims: [],
              ...(epochs[poll - 1] === undefined
                ? {}
                : { bootLeaseEpoch: epochs[poll - 1] }),
            },
          }
        : undefined,
    );
    const self = await harness();
    const renewWriters = vi.fn();
    stops.add(
      startHostedHarnessWorkPoll({
        workUrl: java.url,
        dispatch: self.dispatch,
        token: 'harness-secret',
        contract,
        freeSlots: () => 3,
        owns: () => true,
        stopWriterRenewal: () => {},
        renewWriters,
        pauseMs: 20,
      }),
    );

    await vi.waitFor(() => expect(java.polls).toHaveLength(epochs.length + 1));
    // The first epoch seen sets the baseline; only the move to 2 renews.
    expect(renewWriters).toHaveBeenCalledTimes(1);
  });

  it('stops writer renewal when a claim load finishes after polls have stalled', async () => {
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [claim] } }
        : { status: 503, body: { code: 'unavailable' } },
    );
    let finishLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      finishLoad = resolve;
    });
    let loadStarted = false;
    const app = express();
    app.use(express.json());
    app.get('/capabilities', (_req, res) => {
      res.json(DEFAULT_CAPABILITIES);
    });
    app.post('/session/:id/load', async (_req, res) => {
      loadStarted = true;
      await loadGate;
      res.status(200).json({});
    });
    const stopped = vi.fn();
    const states: Array<string | undefined> = [];
    const health = {
      record: (state?: string) => {
        states.push(state);
      },
      remove: () => {},
    } as Parameters<typeof startHostedHarnessWorkPoll>[0]['health'];
    stops.add(
      startHostedHarnessWorkPoll({
        workUrl: java.url,
        dispatch: localDispatch(app),
        token: 'harness-secret',
        contract,
        freeSlots: () => 1,
        owns: () => true,
        stopWriterRenewal: stopped,
        health,
        pauseMs: 20,
        retryCapMs: 40,
        stallMs: 120,
      }),
    );

    try {
      await vi.waitFor(() => expect(loadStarted).toBe(true));
      await vi.waitFor(() => expect(states).toContain('stalled'));
      expect(stopped).not.toHaveBeenCalled();

      finishLoad();
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledWith(SESSION_ID));
    } finally {
      finishLoad();
    }
  });

  it('stops writer renewal when an in-flight request finishes after polls have stalled', async () => {
    const createRequest = {
      requestId: 'create-1',
      tenantId: 'tenant-a',
      sessionId: SESSION_ID,
      placementEpoch: 1,
      method: 'POST',
      path: '/session',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('{}').toString('base64'),
    };
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [], requests: [createRequest] } }
        : { status: 503, body: { code: 'unavailable' } },
    );
    let finishCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      finishCreate = resolve;
    });
    let createStarted = false;
    const app = express();
    app.use(express.json());
    app.get('/capabilities', (_req, res) => {
      res.json(DEFAULT_CAPABILITIES);
    });
    app.post('/session', async (_req, res) => {
      createStarted = true;
      await createGate;
      res.status(200).json({});
    });
    const stopped = vi.fn();
    start(
      java.url,
      localDispatch(app),
      () => 1,
      { retryCapMs: 40, stallMs: 120 },
      stopped,
    );

    try {
      await vi.waitFor(() => expect(createStarted).toBe(true));
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));

      finishCreate();
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(2));
      expect(stopped).toHaveBeenLastCalledWith(SESSION_ID);
    } finally {
      finishCreate();
    }
  });

  it('keeps tracking a Session whose in-flight request finishes after polls recover', async () => {
    const createRequest = {
      requestId: 'create-recover',
      tenantId: 'tenant-a',
      sessionId: SESSION_ID,
      placementEpoch: 1,
      method: 'POST',
      path: '/session',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('{}').toString('base64'),
    };
    let phase: 'first' | 'stall1' | 'recover' | 'hold' | 'stall2' = 'first';
    let heldPoll: express.Response | undefined;
    const replies: string[] = [];
    const javaApp = express();
    javaApp.use(express.json());
    javaApp.post(
      '/internal/managed-harness-work/v1/requests/:target',
      (req, res) => {
        replies.push(req.params.target);
        res.status(204).end();
      },
    );
    javaApp.post('/internal/managed-harness-work/v1/poll', (_req, res) => {
      if (phase === 'first') {
        phase = 'stall1';
        res.status(200).json({ claims: [], requests: [createRequest] });
        return;
      }
      if (phase === 'recover') {
        phase = 'hold';
        res.status(200).json({ claims: [], requests: [] });
        return;
      }
      if (phase === 'hold') {
        heldPoll = res;
        return;
      }
      res.status(503).json({ code: 'unavailable' });
    });
    const javaUrl = new URL(await listen(javaApp));
    let finishCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      finishCreate = resolve;
    });
    let createStarted = false;
    const app = express();
    app.use(express.json());
    app.get('/capabilities', (_req, res) => {
      res.json(DEFAULT_CAPABILITIES);
    });
    app.post('/session', async (_req, res) => {
      createStarted = true;
      await createGate;
      res.status(200).json({});
    });
    const stopped = vi.fn();
    start(
      javaUrl,
      localDispatch(app),
      () => 1,
      { pauseMs: 10, retryCapMs: 30, stallMs: 400 },
      stopped,
    );

    try {
      await vi.waitFor(() => expect(createStarted).toBe(true));
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));

      phase = 'recover';
      await vi.waitFor(() => expect(heldPoll).toBeDefined());
      finishCreate();
      await vi.waitFor(() => expect(replies).toEqual(['create-recover:reply']));
      expect(stopped).toHaveBeenCalledTimes(1);

      phase = 'stall2';
      heldPoll!.status(503).json({ code: 'unavailable' });
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(2));
      expect(stopped).toHaveBeenLastCalledWith(SESSION_ID);
    } finally {
      finishCreate();
    }
  });

  it('backs off longer after a refusal than after a failure, logging each change once', async () => {
    const java = await controlPlane((poll) =>
      poll === 1
        ? {
            status: 403,
            body: {
              error: {
                code: 'harness_work_poller_refused',
                message: 'The Harness work poller was refused.',
              },
            },
          }
        : poll === 2 || poll === 3
          ? { status: 503, body: {} }
          : poll === 4
            ? { status: 200, body: { claims: [{ sessionId: 7 }] } }
            : poll === 5
              ? { status: 200, body: { claims: [] } }
              : undefined,
    );
    const self = await harness();
    start(java.url, self.dispatch, () => 3, { pauseMs: 10, refusedMs: 300 });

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
    start(java.url, self.dispatch, () => 3, {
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
    start(new URL(`http://127.0.0.1:${port}`), self.dispatch, () => 3, {
      pauseMs: 10,
    });

    await vi.waitFor(() =>
      expect(logged()[0]).toMatch(
        /^qwen serve: Harness work poll failed: .*ECONNREFUSED/u,
      ),
    );
  });

  it('uses zero-wait handshake on startup and retries quickly during bootstrap', async () => {
    const java = await controlPlane((poll) =>
      poll <= 2
        ? { status: 503, body: {} }
        : poll === 3
          ? { status: 200, body: { claims: [], requests: [] } }
          : undefined,
    );
    const self = await harness();
    // Large pauseMs verifies initial failures retry quickly during bootstrap
    // rather than sleeping 5s before connecting to a booting control plane.
    start(java.url, self.dispatch, () => 3, {
      pauseMs: 5_000,
      retryCapMs: 5_000,
    });

    await vi.waitFor(
      () => expect(java.polls.length).toBeGreaterThanOrEqual(4),
      {
        timeout: 2_000,
      },
    );
    expect(java.polls.map((poll) => poll.body['waitMillis'])).toEqual([
      0, 0, 0, 20_000,
    ]);
    expect(java.polls[2]!.at - java.polls[0]!.at).toBeLessThan(1_000);
  });

  it('uses zero-wait handshake again when recovering after a mid-run poll failure', async () => {
    const java = await controlPlane((poll) =>
      poll === 1
        ? { status: 200, body: { claims: [], requests: [] } }
        : poll === 2
          ? { status: 503, body: {} }
          : poll === 3
            ? { status: 200, body: { claims: [], requests: [] } }
            : undefined,
    );
    const self = await harness();
    start(java.url, self.dispatch, () => 3, { pauseMs: 10 });

    await vi.waitFor(
      () => expect(java.polls.length).toBeGreaterThanOrEqual(4),
      {
        timeout: 2_000,
      },
    );
    expect(java.polls.map((poll) => poll.body['waitMillis'])).toEqual([
      0, 20_000, 0, 20_000,
    ]);
  });

  it('stops a held poll at once', async () => {
    const java = await controlPlane(() => undefined);
    const self = await harness();
    const stop = start(java.url, self.dispatch);
    await vi.waitFor(() => expect(java.polls).toHaveLength(1));

    const started = Date.now();
    await stop();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('accepts only an HTTP(S) origin, with plain HTTP on loopback by default', () => {
    vi.stubEnv('QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP', undefined);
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

  it('allows remote HTTP only with an explicit true opt-in', () => {
    const origin = 'http://managed-agent.internal:19099';
    for (const value of ['false', 'TRUE', '1']) {
      vi.stubEnv('QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP', value);
      expect(() => resolveHostedHarnessWorkUrl(origin)).toThrow(
        'must use HTTPS',
      );
    }

    vi.stubEnv('QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP', 'true');
    expect(resolveHostedHarnessWorkUrl(origin).origin).toBe(origin);
    expect(() => resolveHostedHarnessWorkUrl(`${origin}/internal`)).toThrow(
      'QWEN_MANAGED_HARNESS_WORK_URL must be an HTTP(S) origin.',
    );
  });
});
