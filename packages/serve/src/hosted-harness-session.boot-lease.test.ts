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
  listeners,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import { ManagedSessionStoreHttpError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import express from 'express';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostedHarnessContract } from './hosted-harness-contract.js';
import type { HostedHarnessLocalDispatch } from './hosted-harness-local-dispatch.js';
import type { registerHostedHarnessSessionRoutes } from './hosted-harness-session.js';
import { startHostedHarnessWorkPoll } from './hosted-harness-work-poll.js';

type Registration = ReturnType<typeof registerHostedHarnessSessionRoutes>;

function registrationOf(server: Server): Registration {
  return (server as Server & { harnessRegistration: Registration })
    .harnessRegistration;
}

function placement(placementEpoch: number, instanceId = 'pod-a') {
  return {
    instanceId,
    bootId: BOOT_ID,
    placementEpoch,
  };
}

describe('Hosted Harness boot-lease post-outage placement recovery', () => {
  useHostedTextSession();

  const pollStops = new Set<() => Promise<void>>();

  beforeEach(() => {
    // Model a remote HTTP Store whose previous writer lease lapsed so a newer
    // placement epoch can cold-open even though stopLocal left the evicted
    // resident's local handle unsealed.
    state.allowUnsealedTakeover = true;
  });

  afterEach(async () => {
    await Promise.all([...pollStops].map((stop) => stop()));
    pollStops.clear();
  });

  it('replaces a superseded resident locally when the same boot loads a newer placement epoch', async () => {
    const server = await app(false, 'pod-a');
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: {
        ...store(),
        writerToken: 'a'.repeat(32),
      },
      harnessPlacement: placement(1),
    });
    expect(created.status).toBe(200);
    const oldClientId = created.body.clientId as string;

    const registration = registrationOf(server);
    registration.stopWriterRenewal(SESSION_ID);
    expect(state.writerRenewalPauses).toBe(1);

    // Arm the post-outage spread renewal before the newer placement load lands,
    // then let its timer fire after replacement: it must ignore the evicted
    // epoch-1 resident instead of touching the Store with the dead token.
    // Math.random() = 0.5 pins the spread timer to exactly 5_000 ms so we
    // capture that specific timer rather than any unrelated short timer.
    let scheduledRenewal: (() => void) | undefined;
    const realSetTimeout = globalThis.setTimeout;
    const spyTimeout = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
    ) => {
      if (ms === 5_000 && scheduledRenewal === undefined) {
        scheduledRenewal = () => callback();
        return { unref: () => {} } as unknown as NodeJS.Timeout;
      }
      return realSetTimeout(callback, ms);
    }) as typeof setTimeout);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      registration.renewWriters();
    } finally {
      random.mockRestore();
      spyTimeout.mockRestore();
    }
    expect(scheduledRenewal).toBeTypeOf('function');

    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: {
        ...store(),
        writerToken: 'b'.repeat(32),
      },
      harnessPlacement: placement(2),
      passiveManagedRuntimeRecovery: true,
    });
    expect(loaded.status).toBe(200);
    expect(state.writerLocalStops).toBe(1);
    expect(state.writerRenewalStops).toBe(1);
    expect(state.ownershipTransitions).toEqual([]);
    expect(state.openedJournals[0]?.writerSealed).toBe(false);

    scheduledRenewal!();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(state.writerRenewalResumes).toBe(0);

    // A follow-up re-attach at epoch 2 reuses the new resident, and a Turn completes.
    const reattached = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: {
        ...store(),
        writerToken: 'b'.repeat(32),
      },
      harnessPlacement: placement(2),
      passiveManagedRuntimeRecovery: true,
    });
    expect(reattached.status).toBe(200);
    expect(reattached.body.clientId).toBe(loaded.body.clientId);
    expect(reattached.body.clientId).not.toBe(oldClientId);

    const prompt = [{ type: 'text', text: 'hello after outage' }];
    const prompted = await headers(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .send({
        promptId: PROMPT_ID,
        prompt,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      });
    expect(prompted.status).toBe(202);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
        expect(status.status).toBe(200);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
  });

  it('keeps refusing stale or mismatched placement epochs and malformed superseded loads', async () => {
    const server = await app(false, 'pod-a');
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: {
        ...store(),
        writerToken: 'a'.repeat(32),
      },
      harnessPlacement: placement(1),
    });
    expect(created.status).toBe(200);

    const upgraded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: {
        ...store(),
        writerToken: 'b'.repeat(32),
      },
      harnessPlacement: placement(2),
      passiveManagedRuntimeRecovery: true,
    });
    expect(upgraded.status).toBe(200);
    const localStopsAfterUpgrade = state.writerLocalStops;

    // A stale load at epoch 1 must not evict epoch 2.
    const stale = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: {
        ...store(),
        writerToken: 'a'.repeat(32),
      },
      harnessPlacement: placement(1),
      passiveManagedRuntimeRecovery: true,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('hosted_harness_placement_mismatch');

    // A create at epoch 3 must not evict epoch 2.
    const duplicateCreate = await headers(
      supertest(server).post('/session'),
    ).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: {
        ...store(),
        writerToken: 'c'.repeat(32),
      },
      harnessPlacement: placement(3),
    });
    expect(duplicateCreate.status).toBe(409);
    expect(duplicateCreate.body.error).toBe(
      'hosted_harness_placement_mismatch',
    );

    // A malformed 400 body (lineage on load) must fail validation without evicting epoch 2.
    const invalidLineage = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: {
        ...store(),
        writerToken: 'c'.repeat(32),
      },
      harnessPlacement: placement(3),
      lineage: 'not-an-object',
    });
    expect(invalidLineage.status).toBe(400);
    expect(invalidLineage.body.error).toBe('invalid_hosted_lineage');

    // Cross-tenant collision at epoch 3 must refuse with 409 without evicting epoch 2.
    const foreignTenant = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: {
        ...store(),
        tenantId: 'other-tenant',
        writerToken: 'c'.repeat(32),
      },
      harnessPlacement: placement(3),
      passiveManagedRuntimeRecovery: true,
    });
    expect(foreignTenant.status).toBe(409);
    expect(foreignTenant.body.error).toBe('hosted_session_already_attached');

    // Plain mcpManagementOnly cannot cold-open and must refuse without evicting epoch 2.
    const mcpOnly = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: {
        ...store(),
        writerToken: 'c'.repeat(32),
      },
      harnessPlacement: placement(3),
      mcpManagementOnly: true,
    });
    expect(mcpOnly.status).toBe(409);
    expect(mcpOnly.body.error).toBe('hosted_harness_placement_mismatch');

    // A drifted Store baseUrl at epoch 3 must refuse with store_mismatch without evicting epoch 2.
    const driftedStore = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: {
        ...store(),
        baseUrl: 'http://127.0.0.1:49999',
        writerToken: 'c'.repeat(32),
      },
      harnessPlacement: placement(3),
      passiveManagedRuntimeRecovery: true,
    });
    expect(driftedStore.status).toBe(409);
    expect(driftedStore.body.error).toBe('hosted_session_store_mismatch');
    expect(state.writerLocalStops).toBe(localStopsAfterUpgrade);
  });

  it.each([
    [403, 'writer_credential_invalid'],
    [409, 'harness_placement_changed'],
    [409, 'harness_placement_released'],
    [409, 'managed_session_writer_conflict'],
  ] as const)(
    'evicts a superseded resident when post-lapse writer renewal meets %i %s',
    async (status, remoteCode) => {
      const server = await app(false, 'pod-a', true, {
        maxSessions: 1,
        idleSuspendMs: 120,
        suspendRetryBaseMs: 5,
        suspendRetryCap: 2,
      });
      const created = await headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: {
          ...store(),
          writerToken: 'a'.repeat(32),
        },
        harnessPlacement: placement(1),
      });
      expect(created.status).toBe(200);

      const registration = registrationOf(server);
      expect(registration.owns(SESSION_ID)).toBe(true);
      expect(registration.freeClaimSlots()).toBe(0);

      state.writerRenewalError = () =>
        new ManagedSessionStoreHttpError(
          status,
          remoteCode,
          `Refused with ${remoteCode}.`,
        );
      const random = vi.spyOn(Math, 'random').mockReturnValue(0);
      try {
        registration.renewWriters();
        await vi.waitFor(
          () => {
            expect(registration.owns(SESSION_ID)).toBe(false);
            expect(registration.freeClaimSlots()).toBe(1);
          },
          { timeout: settleTimeoutMs() },
        );
      } finally {
        random.mockRestore();
      }

      expect(state.writerLocalStops).toBe(1);
      expect(state.ownershipTransitions).toEqual([]);
      expect(state.openedJournals[0]?.writerSealed).toBe(false);

      // Wait past idleSuspendMs: the disarmed timer must not fire or block the gate.
      await new Promise((resolve) => setTimeout(resolve, 220));
      expect(registration.suspensionStats().blockedTeardowns).toBe(0);
      expect(registration.suspensionStats().cleanSuspensions).toBe(0);

      state.writerRenewalError = undefined;
      const reclaimed = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: {
          ...store(),
          writerToken: 'c'.repeat(32),
        },
        harnessPlacement: placement(3),
        passiveManagedRuntimeRecovery: true,
      });
      expect(reclaimed.status).toBe(200);
    },
  );

  it('evicts a lifecycle-attached resident whose mcpClosing flag stays true while idle', async () => {
    const server = await app(true, 'pod-a');
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: {
        ...store(),
        writerToken: 'a'.repeat(32),
      },
      harnessPlacement: placement(1),
      toolProfile: 'hosted-workspace-shell/1',
    });
    expect(created.status).toBe(200);

    const attachedLifecycle = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: {
        ...store(),
        writerToken: 'a'.repeat(32),
      },
      harnessPlacement: placement(1),
      toolProfile: 'hosted-workspace-shell/1',
      lifecycleAuthority: { operationId: 'op-1', claimGeneration: 1 },
      lifecycleProtocolVersion: 2,
    });
    expect(attachedLifecycle.status).toBe(200);

    const upgraded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: {
        ...store(),
        writerToken: 'b'.repeat(32),
      },
      harnessPlacement: placement(2),
      toolProfile: 'hosted-workspace-shell/1',
      passiveManagedRuntimeRecovery: true,
    });
    expect(upgraded.status).toBe(200);
    expect(state.writerLocalStops).toBe(1);
    expect(state.openedJournals[0]?.writerSealed).toBe(false);
  });

  it('aborts an active Turn when evicting a superseded resident', async () => {
    const server = await app(false, 'pod-a');
    let modelStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      modelStarted = resolve;
    });
    let aborted = false;
    state.model.mockImplementationOnce(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          modelStarted();
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(new Error('aborted'));
            },
            { once: true },
          );
        }),
    );

    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: {
        ...store(),
        writerToken: 'a'.repeat(32),
      },
      harnessPlacement: placement(1),
    });
    expect(created.status).toBe(200);

    const prompt = [{ type: 'text', text: 'in-flight turn' }];
    const prompted = await headers(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', created.body.clientId as string)
      .send({
        promptId: PROMPT_ID,
        prompt,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      });
    expect(prompted.status).toBe(202);
    await started;

    const upgraded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: {
        ...store(),
        writerToken: 'b'.repeat(32),
      },
      harnessPlacement: placement(2),
      passiveManagedRuntimeRecovery: true,
      cancellationTakeover: true,
      cancellationPromptId: PROMPT_ID,
    });
    expect(upgraded.status).toBe(200);
    expect(aborted).toBe(true);
    expect(state.writerLocalStops).toBe(1);
    expect(state.openedJournals[0]?.writerSealed).toBe(false);
    // Let the aborted epoch-1 Turn's catch/finally unwind; its locally-stopped
    // store client must not disrupt epoch 2's healthy resident state.
    await new Promise((resolve) => setTimeout(resolve, 25));
    const status = await headers(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', upgraded.body.clientId as string);
    expect(status.status).toBe(200);
    expect(status.body.hasActivePrompt).toBe(false);
    expect(status.body.recoveryBlocked).toBe(false);
  });

  it('refuses eviction with closing while an ordinary detach is in flight', async () => {
    const server = await app(false, 'pod-a');
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: {
        ...store(),
        writerToken: 'a'.repeat(32),
      },
      harnessPlacement: placement(1),
    });
    expect(created.status).toBe(200);

    let releaseDetach!: () => void;
    let detachEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      detachEntered = resolve;
    });
    state.authorizeOrdinary.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          detachEntered();
          releaseDetach = () => resolve(undefined);
        }),
    );

    const detaching = headers(
      supertest(server).post(`/session/${SESSION_ID}/detach`),
    )
      .set('X-Qwen-Client-Id', created.body.clientId as string)
      .send({})
      .then((res) => res);
    await entered;

    const duringClose = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: {
        ...store(),
        writerToken: 'b'.repeat(32),
      },
      harnessPlacement: placement(2),
      passiveManagedRuntimeRecovery: true,
    });
    expect(duringClose.status).toBe(409);
    expect(duringClose.body.error).toBe('hosted_session_closing');
    expect(state.writerLocalStops).toBe(0);

    releaseDetach();
    expect((await detaching).status).toBe(204);
  });

  it('completes 403-driven eviction without leaking in-flight state if stopWriterRenewal throws', async () => {
    const server = await app(false, 'pod-a', true, { maxSessions: 1 });
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: {
        ...store(),
        writerToken: 'a'.repeat(32),
      },
      harnessPlacement: placement(1),
    });
    expect(created.status).toBe(200);

    const registration = registrationOf(server);
    state.writerRenewalError = () =>
      new ManagedSessionStoreHttpError(
        403,
        'writer_credential_invalid',
        'The writer credential is not valid for this Session.',
      );
    state.writerRenewalStopError = () => new Error('writer already fenced');
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      registration.renewWriters();
      await vi.waitFor(
        () => {
          expect(registration.owns(SESSION_ID)).toBe(false);
          expect(registration.freeClaimSlots()).toBe(1);
        },
        { timeout: settleTimeoutMs() },
      );
    } finally {
      random.mockRestore();
    }
    expect(state.writerLocalStops).toBe(1);
  });

  it('ignores an in-flight writer renewal that resolves after the resident was evicted', async () => {
    const server = await app(false, 'pod-a');
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: {
        ...store(),
        writerToken: 'a'.repeat(32),
      },
      harnessPlacement: placement(1),
    });
    expect(created.status).toBe(200);

    const registration = registrationOf(server);
    registration.stopWriterRenewal(SESSION_ID);

    let resumeEntered!: () => void;
    let resolveResume!: (renewing: boolean) => void;
    const entered = new Promise<void>((resolve) => {
      resumeEntered = resolve;
    });
    state.writerRenewalResume = () =>
      new Promise<boolean>((resolve) => {
        resumeEntered();
        resolveResume = resolve;
      });

    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      registration.renewWriters();
      await entered;
    } finally {
      random.mockRestore();
    }
    expect(state.writerRenewalResumes).toBe(1);

    const upgraded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: {
        ...store(),
        writerToken: 'b'.repeat(32),
      },
      harnessPlacement: placement(2),
      passiveManagedRuntimeRecovery: true,
    });
    expect(upgraded.status).toBe(200);
    expect(state.writerLocalStops).toBe(1);

    resolveResume(true);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const status = await headers(
      supertest(server).get(`/session/${SESSION_ID}/status`),
    ).set('X-Qwen-Client-Id', upgraded.body.clientId as string);
    expect(status.status).toBe(200);
    expect(state.openedJournals[0]?.writerSealed).toBe(false);
  });

  it('recovers through a work-poll outage when new Turn demand advances placementEpoch on the first new boot epoch poll', async () => {
    const server = await app(false, 'pod-a');
    const registration = registrationOf(server);
    const contract = {
      ...createHostedHarnessContract(
        `sha256:${'a'.repeat(64)}`,
        BOOT_ID,
        ['hosted-workspace-shell/1', 'hosted-workspace-mcp/1'],
        'pod-a',
        true,
      ),
      instanceId: 'pod-a',
    };
    const port = (server.address() as AddressInfo).port;
    const dispatch: HostedHarnessLocalDispatch = async (request) => {
      if (request.path === '/capabilities') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify(contract)),
        };
      }
      const response = await fetch(`http://127.0.0.1:${port}${request.path}`, {
        method: request.method,
        headers: request.headers,
        body:
          request.body === undefined || request.body === null
            ? undefined
            : typeof request.body === 'string'
              ? request.body
              : new Uint8Array(request.body),
        signal: request.signal,
      });
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        body: Buffer.from(await response.arrayBuffer()),
      };
    };

    let phase: 'create' | 'steady' | 'outage' | 'recover' | 'prompt' | 'done' =
      'create';
    let loadedClientId: string | undefined;
    const replies: Array<{ id: string; status: number; body: unknown }> = [];
    const controlApp = express();
    controlApp.use(express.json());
    controlApp.post(
      '/internal/managed-harness-work/v1/requests/:target',
      (req, res) => {
        const rawBody = req.body?.body;
        const decoded =
          typeof rawBody === 'string'
            ? JSON.parse(Buffer.from(rawBody, 'base64').toString('utf8'))
            : null;
        replies.push({
          id: req.params.target,
          status: req.body?.status as number,
          body: decoded,
        });
        if (
          req.params.target === 'attach-epoch-2:reply' &&
          req.body?.status === 200 &&
          typeof decoded?.clientId === 'string'
        ) {
          loadedClientId = decoded.clientId;
          phase = 'prompt';
        } else if (req.params.target === 'prompt-epoch-2:reply') {
          phase = 'done';
        }
        res.status(204).end();
      },
    );
    controlApp.post('/internal/managed-harness-work/v1/poll', (_req, res) => {
      if (phase === 'create') {
        phase = 'steady';
        res.status(200).json({
          bootLeaseEpoch: 1,
          claims: [],
          requests: [
            {
              requestId: 'create-epoch-1',
              tenantId: 'tenant',
              sessionId: SESSION_ID,
              placementEpoch: 1,
              method: 'POST',
              path: '/session',
              headers: {
                'content-type': 'application/json',
                'x-qwen-harness-protocol-version': '1',
                'x-qwen-harness-boot-id': BOOT_ID,
              },
              body: Buffer.from(
                JSON.stringify({
                  sessionId: SESSION_ID,
                  sessionScope: 'thread',
                  managedSessionStore: {
                    ...store(),
                    writerToken: 'a'.repeat(32),
                  },
                  harnessPlacement: placement(1),
                }),
              ).toString('base64'),
            },
          ],
        });
        return;
      }
      if (phase === 'steady') {
        res.status(200).json({ bootLeaseEpoch: 1, claims: [], requests: [] });
        return;
      }
      if (phase === 'outage') {
        res.status(503).json({ code: 'unavailable' });
        return;
      }
      if (phase === 'recover') {
        phase = 'done';
        res.status(200).json({
          bootLeaseEpoch: 2,
          claims: [
            {
              tenantId: 'tenant',
              sessionId: SESSION_ID,
              placementEpoch: 2,
              reservedUntil: Date.now() + 30_000,
              load: {
                managedSessionStore: {
                  ...store(),
                  writerToken: 'b'.repeat(32),
                },
                harnessPlacement: placement(2),
                passiveManagedRuntimeRecovery: true,
              },
            },
          ],
          requests: [
            {
              requestId: 'attach-epoch-2',
              tenantId: 'tenant',
              sessionId: SESSION_ID,
              placementEpoch: 2,
              method: 'POST',
              path: `/session/${SESSION_ID}/load`,
              headers: {
                'content-type': 'application/json',
                'x-qwen-harness-protocol-version': '1',
                'x-qwen-harness-boot-id': BOOT_ID,
              },
              body: Buffer.from(
                JSON.stringify({
                  managedSessionStore: {
                    ...store(),
                    writerToken: 'b'.repeat(32),
                  },
                  harnessPlacement: placement(2),
                  passiveManagedRuntimeRecovery: true,
                }),
              ).toString('base64'),
            },
          ],
        });
        return;
      }
      if (phase === 'prompt' && loadedClientId !== undefined) {
        const prompt = [{ type: 'text', text: 'turn after 90s outage' }];
        phase = 'done';
        res.status(200).json({
          bootLeaseEpoch: 2,
          claims: [],
          requests: [
            {
              requestId: 'prompt-epoch-2',
              tenantId: 'tenant',
              sessionId: SESSION_ID,
              placementEpoch: 2,
              method: 'POST',
              path: `/session/${SESSION_ID}/prompt`,
              headers: {
                'content-type': 'application/json',
                'x-qwen-harness-protocol-version': '1',
                'x-qwen-harness-boot-id': BOOT_ID,
                'x-qwen-client-id': loadedClientId,
              },
              body: Buffer.from(
                JSON.stringify({
                  promptId: PROMPT_ID,
                  prompt,
                  payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
                }),
              ).toString('base64'),
            },
          ],
        });
        return;
      }
      res.status(200).json({ bootLeaseEpoch: 2, claims: [], requests: [] });
    });

    const controlServer = createServer(controlApp);
    listeners.add(controlServer);
    await new Promise<void>((resolve) =>
      controlServer.listen(0, '127.0.0.1', resolve),
    );
    const controlUrl = new URL(
      `http://127.0.0.1:${(controlServer.address() as AddressInfo).port}/internal/managed-harness-work/v1/poll`,
    );

    pollStops.add(
      startHostedHarnessWorkPoll({
        workUrl: controlUrl,
        dispatch,
        token: 'harness-secret',
        contract,
        freeSlots: registration.freeClaimSlots,
        turnSlots: registration.freeTurnSlots,
        owns: registration.owns,
        stopWriterRenewal: registration.stopWriterRenewal,
        renewWriters: registration.renewWriters,
        pauseMs: 15,
        retryCapMs: 25,
        stallMs: 80,
      }),
    );

    await vi.waitFor(
      () =>
        expect(
          replies.find((r) => r.id === 'create-epoch-1:reply')?.status,
        ).toBe(200),
      { timeout: settleTimeoutMs() },
    );

    phase = 'outage';
    await vi.waitFor(() => expect(state.writerRenewalPauses).toBe(1), {
      timeout: settleTimeoutMs(),
    });

    state.writerRenewalError = () =>
      new ManagedSessionStoreHttpError(
        403,
        'writer_credential_invalid',
        'The writer credential is not valid for this Session.',
      );
    // Pin the spread to 0ms so renewWriters()'s 403 eviction races the
    // incoming placementEpoch=2 claim load directly.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      phase = 'recover';

      await vi.waitFor(
        () => {
          expect(
            replies.find((r) => r.id === 'attach-epoch-2:reply')?.status,
          ).toBe(200);
          expect(
            replies.find((r) => r.id === 'prompt-epoch-2:reply')?.status,
          ).toBe(202);
        },
        { timeout: settleTimeoutMs() },
      );
    } finally {
      random.mockRestore();
    }
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', loadedClientId!);
        expect(status.status).toBe(200);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    expect(state.model).toHaveBeenCalledTimes(1);
    expect(state.writerLocalStops).toBe(1);
    expect(state.ownershipTransitions).toEqual([]);
    expect(state.openedJournals[0]?.writerSealed).toBe(false);
  });
});
