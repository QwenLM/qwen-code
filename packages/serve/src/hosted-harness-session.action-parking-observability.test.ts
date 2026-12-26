/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import express from 'express';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import * as approvalContinuation from './hosted-approval-continuation.js';
import { createHostedHarnessContract } from './hosted-harness-contract.js';
import { createHostedHarnessLocalDispatch } from './hosted-harness-local-dispatch.js';
import {
  createHostedSuspensionMetrics,
  type registerHostedHarnessSessionRoutes,
} from './hosted-harness-session.js';
import type { HostedSuspensionPollReport } from './hosted-harness-session/session-state.js';
import {
  mockApprovalTurn,
  statsOf,
  statusOf,
} from './hosted-harness-session-suspension.test-helper.js';
import { startHostedHarnessWorkPoll } from './hosted-harness-work-poll.js';
import { HOSTED_TOOL_APPROVAL_POLICY } from './hosted-tool-approval.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

const registrationOf = (server: Server) =>
  (
    server as Server & {
      harnessRegistration: ReturnType<
        typeof registerHostedHarnessSessionRoutes
      >;
    }
  ).harnessRegistration;

describe('Action parking observability (#20037)', () => {
  useHostedTextSession();
  const extraServers = new Set<Server>();
  const pollStops = new Set<() => Promise<void>>();

  afterEach(async () => {
    await Promise.all([...pollStops].map((stop) => stop()));
    pollStops.clear();
    for (const server of extraServers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    extraServers.clear();
    state.wakeDispatch = false;
    state.actionParking = false;
    state.actionParkIdleMs = undefined;
    state.approvalSelections.clear();
  });

  it('records approval cold-open and recovery-driver latency split and drains acked deltas cleanly', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();

    const server = await app(true, undefined, true, { idleSuspendMs: 150 });
    const created = await headers(supertest(server).post('/session'))
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
      })
      .expect(200);
    const clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'write notes' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);

    await vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 5000 },
    );

    const parkedJournal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const actionId = parkedJournal.events.findLast(
      (event) =>
        event.kind === 'action.changed' &&
        event.payload['state'] === 'requested',
    )?.payload['requestId'] as string | undefined;
    expect(actionId).toBeTruthy();

    // Peek the clean suspension delta BEFORE reopening, and leave it unacked
    // across the cold-open + allow so we pin the in-flight snapshot invariant:
    // acking an earlier peek must preserve counters and samples accrued while
    // that poll was in flight, and a duplicate ack must be a no-op.
    const registration = registrationOf(server);
    const beforeReopen = registration.peekSuspensionReport();
    expect(beforeReopen?.report.cleanSuspensions).toBe(1);
    expect(beforeReopen?.report.coldOpens).toBe(1);
    expect(beforeReopen?.report.approvalColdOpenStoreSamplesMs).toEqual([]);

    // Cold-open on passive takeover and allow the parked approval while the
    // first snapshot is still unacknowledged.
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        passiveManagedRuntimeRecovery: true,
      })
      .expect(200);
    const resumedClientId = loaded.body.clientId as string;

    await headers(
      supertest(server).post(
        `/session/${SESSION_ID}/actions/${encodeURIComponent(actionId!)}/resolve`,
      ),
    )
      .set('X-Qwen-Client-Id', resumedClientId)
      .send({
        optionId: 'allow',
        inputRevision: 1,
        policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
      })
      .expect(200);

    await vi.waitFor(
      () => {
        expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(
          1,
        );
        expect(statsOf(server).approvalRecoveryStarts).toBe(1);
      },
      { timeout: 5000 },
    );

    // Now acknowledge the pre-reopen snapshot twice; only the pre-reopen counts
    // should be consumed, leaving the mid-flight reopen delta and samples intact.
    beforeReopen!.ack();
    beforeReopen!.ack();

    const cumulative = statsOf(server);
    expect(cumulative.cleanSuspensions).toBe(1);
    expect(cumulative.coldOpens).toBe(2);
    expect(cumulative.approvalColdOpens).toBe(1);
    expect(cumulative.approvalColdOpenStoreMs).toBeGreaterThanOrEqual(0);
    expect(cumulative.approvalColdOpenTotalMs).toBeGreaterThanOrEqual(
      cumulative.approvalColdOpenStoreMs,
    );
    expect(cumulative.approvalRecoveryStarts).toBe(1);
    expect(cumulative.approvalRecoveryStartMs).toBeGreaterThanOrEqual(0);

    const reopenDelta = registration.peekSuspensionReport();
    expect(reopenDelta).toBeDefined();
    expect(reopenDelta!.report.cleanSuspensions).toBe(0);
    expect(reopenDelta!.report.coldOpens).toBe(1);
    expect(reopenDelta!.report.approvalColdOpenStoreSamplesMs).toHaveLength(1);
    expect(reopenDelta!.report.approvalColdOpenTotalSamplesMs).toHaveLength(1);
    expect(reopenDelta!.report.approvalRecoveryStartSamplesMs).toHaveLength(1);

    reopenDelta!.ack();
    expect(registration.peekSuspensionReport()).toBeUndefined();
  });

  it('retries unacknowledged suspension deltas over work poll and omits them once acknowledged', async () => {
    const receivedPolls: Array<Record<string, unknown>> = [];
    let attempt = 0;
    const cpApp = express();
    cpApp.use(express.json());
    cpApp.post('/internal/managed-harness-work/v1/poll', (req, res) => {
      attempt += 1;
      receivedPolls.push(req.body as Record<string, unknown>);
      if (attempt === 1) {
        res.status(500).json({ code: 'temporary_failure' });
        return;
      }
      if (attempt === 2) {
        // Malformed 200 body must also leave the suspension delta unacked.
        res.status(200).json({ claims: 'not-an-array', requests: [] });
        return;
      }
      res.status(200).json({ claims: [], requests: [] });
    });
    const cpServer = createServer(cpApp);
    extraServers.add(cpServer);
    await new Promise<void>((resolve) =>
      cpServer.listen(0, '127.0.0.1', resolve),
    );
    const workUrl = new URL(
      `http://127.0.0.1:${(cpServer.address() as AddressInfo).port}`,
    );

    const harnessApp = express();
    harnessApp.get('/capabilities', (_req, res) => {
      res.json({ v: 1, features: ['hosted_harness_private_v1'] });
    });
    const dispatch = createHostedHarnessLocalDispatch(harnessApp, {
      token: 'poll-token',
      host: () => '127.0.0.1:0',
    });

    let acknowledged = false;
    const pendingDelta: HostedSuspensionPollReport = {
      cleanSuspensions: 2,
      revertedAttempts: 0,
      eligibilityFailures: 0,
      blockedTeardowns: 0,
      reconciledGates: 0,
      openBusyRefusals: 0,
      coldOpens: 1,
      parkRefusals: { team_lead_profile: 3 },
      approvalColdOpenStoreSamplesMs: [30],
      approvalColdOpenTotalSamplesMs: [90],
      approvalRecoveryStartSamplesMs: [15],
    };

    const stop = startHostedHarnessWorkPoll({
      workUrl,
      dispatch,
      token: 'poll-token',
      contract: {
        ...createHostedHarnessContract(
          `sha256:${'a'.repeat(64)}`,
          BOOT_ID,
          [],
          'pod-a',
          true,
        ),
        instanceId: 'pod-a',
      },
      freeSlots: () => 2,
      owns: () => false,
      stopWriterRenewal: () => {},
      pauseMs: 25,
      retryCapMs: 50,
      peekSuspensionReport: () =>
        acknowledged
          ? undefined
          : {
              report: pendingDelta,
              ack: () => {
                acknowledged = true;
              },
            },
    });
    pollStops.add(stop);

    await vi.waitFor(
      () => expect(receivedPolls.length).toBeGreaterThanOrEqual(4),
      {
        timeout: 5000,
      },
    );
    await stop();
    pollStops.delete(stop);

    const wireExpected = {
      cleanSuspensions: 2,
      revertedAttempts: 0,
      eligibilityFailures: 0,
      blockedTeardowns: 0,
      reconciledGates: 0,
      openBusyRefusals: 0,
      coldOpens: 1,
      parkRefusals: { team_lead_profile: 3 },
      approvalColdOpenStoreSamplesMs: [30],
      approvalColdOpenTotalSamplesMs: [90],
      approvalRecoveryStartSamplesMs: [15],
    };
    expect(receivedPolls[0]['suspension']).toEqual(wireExpected);
    expect(receivedPolls[1]['suspension']).toEqual(wireExpected);
    expect(receivedPolls[2]['suspension']).toEqual(wireExpected);
    expect(receivedPolls[3]['suspension']).toBeUndefined();
    expect(acknowledged).toBe(true);
  });

  it('preserves deltas accrued between peek and ack, keeps ack idempotent, and caps sample buckets at 64', () => {
    const metrics = createHostedSuspensionMetrics();
    metrics.stats.cleanSuspensions += 2;
    metrics.stats.parkRefusals.team_lead_profile = 3;
    metrics.recordApprovalColdOpen(10, 40);
    metrics.recordApprovalRecoveryStart(5);

    const first = metrics.peekReport();
    expect(first?.report).toEqual({
      cleanSuspensions: 2,
      revertedAttempts: 0,
      eligibilityFailures: 0,
      blockedTeardowns: 0,
      reconciledGates: 0,
      openBusyRefusals: 0,
      coldOpens: 0,
      parkRefusals: { team_lead_profile: 3 },
      approvalColdOpenStoreSamplesMs: [10],
      approvalColdOpenTotalSamplesMs: [40],
      approvalRecoveryStartSamplesMs: [5],
    });

    metrics.stats.cleanSuspensions += 1;
    metrics.stats.revertedAttempts += 4;
    metrics.stats.parkRefusals.team_lead_profile = 5;
    metrics.stats.parkRefusals.mcp_not_parkable = 1;
    metrics.recordApprovalColdOpen(25, 75);
    metrics.recordApprovalRecoveryStart(12);

    first!.ack();
    first!.ack();

    const second = metrics.peekReport();
    expect(second?.report).toEqual({
      cleanSuspensions: 1,
      revertedAttempts: 4,
      eligibilityFailures: 0,
      blockedTeardowns: 0,
      reconciledGates: 0,
      openBusyRefusals: 0,
      coldOpens: 0,
      parkRefusals: { team_lead_profile: 2, mcp_not_parkable: 1 },
      approvalColdOpenStoreSamplesMs: [25],
      approvalColdOpenTotalSamplesMs: [75],
      approvalRecoveryStartSamplesMs: [12],
    });
    second!.ack();
    expect(metrics.peekReport()).toBeUndefined();

    for (let i = 1; i <= 70; i += 1) {
      metrics.recordApprovalRecoveryStart(i);
    }
    const capped = metrics.peekReport();
    expect(capped?.report.approvalRecoveryStartSamplesMs).toHaveLength(64);
    expect(capped?.report.approvalRecoveryStartSamplesMs[0]).toBe(7);
    expect(capped?.report.approvalRecoveryStartSamplesMs[63]).toBe(70);

    metrics.recordApprovalRecoveryStart(71);
    capped!.ack();
    const trailing = metrics.peekReport();
    expect(trailing?.report.approvalRecoveryStartSamplesMs).toEqual([71]);
    trailing!.ack();
    expect(metrics.peekReport()).toBeUndefined();
  });

  it('parks an eligible approval wait at actionParkIdleMs while keeping ordinary idle at idleSuspendMs', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.actionParkIdleMs = 150;
    state.wakeStamps.length = 0;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();

    const server = await app(true, undefined, true, { idleSuspendMs: 60_000 });
    const created = await headers(supertest(server).post('/session'))
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
      })
      .expect(200);
    const clientId = created.body.clientId as string;

    // Quiet Session without a waiting Turn keeps the long Phase 1 idle period.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await statusOf(server, clientId)).status).toBe(200);
    expect(statsOf(server).cleanSuspensions).toBe(0);

    // Entering an eligible approval wait arms the shorter actionParkIdleMs delay.
    const prompt = [{ type: 'text', text: 'write notes' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);

    await vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 3000 },
    );
    expect(statsOf(server).cleanSuspensions).toBe(1);
    expect(state.wakeStamps).toHaveLength(1);
    expect(state.wakeStamps[0]).toMatchObject({
      parkedTurn: { promptId: PROMPT_ID },
    });
  });

  it('restores ordinary idleSuspendMs when an approval resolves before actionParkIdleMs', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.actionParkIdleMs = 1500;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();

    const server = await app(true, undefined, true, { idleSuspendMs: 60_000 });
    const created = await headers(supertest(server).post('/session'))
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
      })
      .expect(200);
    const clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'write notes' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);

    let actionId: string | undefined;
    await vi.waitFor(
      async () => {
        const journal = await LocalJsonlManagedSessionJournalStore.read({
          transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
          runtimeBaseDir: state.root,
          sessionKey: {
            tenantId: 'tenant',
            workspaceId: 'workspace',
            sessionId: SESSION_ID,
          },
        });
        actionId = journal.events.findLast(
          (event) =>
            event.kind === 'action.changed' &&
            event.payload['state'] === 'requested',
        )?.payload['requestId'] as string | undefined;
        expect(actionId).toBeTruthy();
      },
      { timeout: 3000, interval: 10 },
    );

    await headers(
      supertest(server).post(
        `/session/${SESSION_ID}/actions/${encodeURIComponent(actionId!)}/resolve`,
      ),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        optionId: 'allow',
        inputRevision: 1,
        policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
      })
      .expect(200);

    await vi.waitFor(
      () => {
        expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(
          1,
        );
      },
      { timeout: 3000 },
    );

    // Wait past actionParkIdleMs (+10% jitter): the ordinary 60s idle timer must stay in effect.
    await new Promise((resolve) => setTimeout(resolve, 1800));
    expect((await statusOf(server, clientId)).status).toBe(200);
    expect(statsOf(server).cleanSuspensions).toBe(0);
  });

  it('records an unparkable wait refusal once at actionParkIdleMs and relaxes back to idleSuspendMs without churn', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.actionParkIdleMs = 120;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();
    const continuationSpy = vi
      .spyOn(approvalContinuation, 'findHostedApprovalContinuation')
      .mockResolvedValue(undefined);

    try {
      const server = await app(true, undefined, true, {
        idleSuspendMs: 60_000,
      });
      const created = await headers(supertest(server).post('/session'))
        .send({
          managedSessionStore: store(),
          toolProfile: 'hosted-workspace-files/1',
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          approvalMode: 'default',
          approvalTimeoutMs: 60_000,
        })
        .expect(200);
      const clientId = created.body.clientId as string;
      const prompt = [{ type: 'text', text: 'write notes' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);

      await vi.waitFor(
        () => {
          expect(statsOf(server).parkRefusals.no_continuation).toBe(1);
          expect(statsOf(server).revertedAttempts).toBe(1);
        },
        { timeout: 3000 },
      );

      // Waiting several actionParkIdleMs intervals must not spin additional attempts.
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(statsOf(server).revertedAttempts).toBe(1);
      expect(statsOf(server).cleanSuspensions).toBe(0);
      expect((await statusOf(server, clientId)).status).toBe(200);
    } finally {
      continuationSpy.mockRestore();
    }
  });

  it('clamps to idleSuspendMs when it is already shorter than actionParkIdleMs', async () => {
    state.wakeDispatch = true;
    state.actionParking = true;
    state.actionParkIdleMs = 60_000;
    state.approvalSelections.set(SESSION_ID, { mode: 'default', revision: 0 });
    mockApprovalTurn();

    const server = await app(true, undefined, true, { idleSuspendMs: 150 });
    const created = await headers(supertest(server).post('/session'))
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
      })
      .expect(200);
    const clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'write notes' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);

    await vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 3000 },
    );
    expect(statsOf(server).cleanSuspensions).toBe(1);
  });
});
