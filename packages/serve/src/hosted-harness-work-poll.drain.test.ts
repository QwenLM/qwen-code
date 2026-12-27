/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostedHarnessContract } from './hosted-harness-contract.js';
import { createHostedHarnessLocalDispatch } from './hosted-harness-local-dispatch.js';
import {
  attachHostedHarnessWorkPull,
  startHostedHarnessWorkPoll,
} from './hosted-harness-work-poll.js';

const BOOT_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const contract = createHostedHarnessContract(
  `sha256:${'a'.repeat(64)}`,
  BOOT_ID,
  [],
  'pod-a',
  true,
);
const claim = {
  tenantId: 'tenant-a',
  sessionId: SESSION_ID,
  placementEpoch: 2,
};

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
});

/**
 * Answers the handshake poll and holds every later one until `answer`. A
 * hand-back is held until `acceptHandBack`.
 */
async function controlPlane() {
  const polls: Array<{ freeSlots: number }> = [];
  const abandons: unknown[] = [];
  const held: express.Response[] = [];
  let acceptHandBack!: () => void;
  const accepted = new Promise<void>((resolve) => {
    acceptHandBack = resolve;
  });
  const app = express();
  app.use(express.json());
  app.post('/internal/managed-harness-work/v1/poll', (req, res) => {
    polls.push(req.body as { freeSlots: number });
    if (polls.length === 1) res.json({ claims: [] });
    else held.push(res);
  });
  app.post(
    /^\/internal\/managed-harness-work\/v1\/claims:abandon$/,
    async (req, res) => {
      abandons.push(req.body);
      await accepted;
      res.status(204).end();
    },
  );
  const server = createServer(app);
  servers.add(server);
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  return {
    url: new URL(`http://127.0.0.1:${port}`),
    polls,
    abandons,
    acceptHandBack,
    answer: (claims: unknown[]) => held.shift()!.json({ claims }),
  };
}

function harnessApp() {
  const app = express();
  app.use(express.json());
  app.get('/capabilities', (_req, res) => {
    res.json({ v: 1 });
  });
  app.post('/session/:id/load', (_req, res) => {
    res.status(409).json({ code: 'hosted_harness_quiescing' });
  });
  return app;
}

describe('Hosted Harness work poll while draining', () => {
  it.each([
    { name: 'an existing Session', load: { x: 1 } },
    { name: 'a Session not created yet', load: null },
  ])(
    'hands back a claim for $name that its open poll still receives before it exits',
    async ({ load }) => {
      const java = await controlPlane();
      let state: 'ACCEPTING' | 'QUIESCING' = 'ACCEPTING';
      const { drainHostedHarness, stopHostedWorkPoll } =
        attachHostedHarnessWorkPull({
          app: harnessApp(),
          workUrl: java.url,
          instanceId: 'pod-a',
          token: 'harness-secret',
          host: '127.0.0.1',
          getPort: () => 0,
          contract,
          drainTimeoutMs: () => 10_000,
          ordinary: {
            instanceState: () => state,
            suspensionStats: vi.fn(),
            freeClaimSlots: () => (state === 'ACCEPTING' ? 3 : 0),
            freeTurnSlots: () => undefined,
            owns: () => false,
            stopWriterRenewal: vi.fn(),
            peekSuspensionReport: () => undefined,
            beginDrain: () => {
              state = 'QUIESCING';
            },
            isDrained: () => true,
          },
          preparation: {
            freeSlots: () => 0,
            activeCount: () => 0,
            close: async () => {},
          },
        });
      stops.add(stopHostedWorkPoll);
      await vi.waitFor(() => expect(java.polls).toHaveLength(2));
      expect(java.polls[1]!.freeSlots).toBe(3);

      let exited = false;
      const drained = drainHostedHarness().then(() => {
        exited = true;
      });
      await delay(200);
      expect(exited).toBe(false);
      java.answer([{ ...claim, load }]);
      await vi.waitFor(() => expect(java.abandons).toHaveLength(1));
      await delay(300);
      expect(exited).toBe(false);
      java.acceptHandBack();
      await drained;

      expect(java.abandons).toEqual([
        { ...claim, instanceId: 'pod-a', bootId: BOOT_ID },
      ]);
      expect(java.polls.slice(2).every((poll) => poll.freeSlots === 0)).toBe(
        true,
      );
    },
  );

  it('waits only while its open poll can still be given a claim', async () => {
    const java = await controlPlane();
    let freeSlots = 3;
    const stop = startHostedHarnessWorkPoll({
      workUrl: java.url,
      dispatch: createHostedHarnessLocalDispatch(harnessApp(), {
        token: 'harness-secret',
        host: () => '127.0.0.1:0',
      }),
      token: 'harness-secret',
      contract: { ...contract, instanceId: 'pod-a' },
      freeSlots: () => freeSlots,
      owns: () => true,
      stopWriterRenewal: vi.fn(),
      pauseMs: 20,
      claimWindowMs: 1_000,
    });
    stops.add(stop);
    await vi.waitFor(() => expect(java.polls).toHaveLength(2));
    expect(stop.claimsSettled()).toBe(false);

    // The poll stays open, but is too old to be given a claim.
    await vi.waitFor(() => expect(stop.claimsSettled()).toBe(true), {
      timeout: 5_000,
    });
    expect(java.polls).toHaveLength(2);

    java.answer([]);
    await vi.waitFor(() => expect(java.polls).toHaveLength(3));
    expect(stop.claimsSettled()).toBe(false);
    freeSlots = 0;
    java.answer([]);
    await vi.waitFor(() => expect(stop.claimsSettled()).toBe(true), {
      timeout: 700,
      interval: 10,
    });
  });
});
