/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHttpManagedSessionStores } from './http-managed-session-store.js';
import { openManagedSession } from './managed-session-assembly.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import {
  ManagedSessionAppendUnsettledError,
  type ManagedSessionDurableRef,
  type ManagedSessionKey,
} from './managed-session-records.js';
import { scanManagedSessionJournal } from './managed-session-storage.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-settlement-recovery',
  workspaceId: 'workspace-settlement-recovery',
  sessionId: '550e8400-e29b-41d4-a716-446655440014',
};

const TOKEN_A = 'a'.repeat(32);

const MESSAGE_BODY = Buffer.from(
  JSON.stringify({
    uuid: 'rec-message-1',
    parentUuid: null,
    sessionId: SESSION_KEY.sessionId,
    timestamp: '2026-09-01T10:00:00.000Z',
    type: 'user',
    cwd: '/workspace',
    version: 'test',
    message: { role: 'user', parts: [{ text: 'hi' }] },
  }),
  'utf8',
);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.toString() : input.url;
}

class FakeSettlementStore {
  readonly commits: Array<Record<string, unknown>> = [];
  readonly headOverrides: Record<string, unknown> = {};
  readonly storedTransactions: Array<Record<string, unknown>> = [];
  replayedGrants = 0;
  renewCount = 0;
  sealCount = 0;
  state = 'SEALED';
  private writerGeneration = 0;
  private leaseUntil = 0;
  private writerId: string | undefined;
  private writerToken: string | null = null;
  private committedSequence = 0;
  private lastCommitDigest: string | null = null;
  private activationEpoch = 0;
  private readonly resources = new Map<string, Buffer>();

  transactionPageSize = Infinity;
  genesisResponse?: Record<string, unknown>;

  snapshotState() {
    return structuredClone({
      writerId: this.writerId,
      state: this.state,
      grant: this.grant(),
      transactions: this.storedTransactions,
    });
  }

  readonly fetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(requestUrl(input));
    const headers = new Headers(init?.headers);
    const suffix = url.pathname.slice(
      url.pathname.indexOf('/internal/managed-session-store/v1/sessions/') +
        `/internal/managed-session-store/v1/sessions/${SESSION_KEY.sessionId}`
          .length,
    );
    if (suffix === '/writers:acquire') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const token = headers.get('X-Qwen-Managed-Writer-Token');
      if (
        this.state === 'ACTIVE' &&
        Date.now() < this.leaseUntil &&
        body['writerId'] === this.writerId &&
        token === this.writerToken
      ) {
        this.replayedGrants++;
        this.leaseUntil = Math.max(this.leaseUntil, Date.now() + 300_000);
        return jsonResponse({ ...this.grant(), replayed: true });
      }
      this.writerGeneration++;
      this.state = 'ACTIVE';
      this.leaseUntil = Date.now() + 300_000;
      this.writerId = String(body['writerId']);
      this.writerToken = token;
      return jsonResponse(this.grant());
    }
    if (suffix === '/writers:renew') {
      if (Date.now() >= this.leaseUntil) {
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message: 'The writer lease has lapsed.',
            },
          },
          409,
        );
      }
      if (this.state === 'SEALED') {
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message:
                'The Managed Session writer grant is stale or unavailable.',
            },
          },
          409,
        );
      }
      this.renewCount++;
      this.leaseUntil = Date.now() + 300_000;
      return jsonResponse(this.grant());
    }
    if (suffix === '/writers:seal') {
      this.sealCount++;
      this.state = 'SEALED';
      return jsonResponse({
        writerGeneration: this.writerGeneration,
        state: 'SEALED',
        replayed: false,
      });
    }
    if (suffix === '/restore') {
      return jsonResponse({
        state: this.state,
        activityDiagnostics: false,
        writerGeneration: this.writerGeneration,
        journalRevision: this.storedTransactions.length,
        committedSequence: this.committedSequence,
        ...(this.lastCommitDigest === null
          ? {}
          : { lastCommitDigest: this.lastCommitDigest }),
        activationEpoch: this.activationEpoch,
        compactedThroughRevision: 0,
        recoveryStatus: 'READY',
        ...this.headOverrides,
      });
    }
    if (suffix === '/transactions') {
      const after = Number(url.searchParams.get('afterRevision') ?? 0);
      const limit = Math.min(
        Number(url.searchParams.get('limit') ?? 100),
        this.transactionPageSize,
      );
      const transactions = this.storedTransactions.slice(after, after + limit);
      if (after === 0 && this.genesisResponse) {
        transactions[0] = this.genesisResponse;
      }
      return jsonResponse({
        transactions,
        nextRevision: after + transactions.length,
        hasMore: after + transactions.length < this.storedTransactions.length,
      });
    }
    if (
      suffix === '/transactions:commit' ||
      suffix === '/transactions:commit-v2'
    ) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      this.commits.push(body);
      const resources = body['resources'] as Array<Record<string, unknown>>;
      for (const resource of resources) {
        const resourceId = String(resource['resourceId']);
        const encoded = resource['bytesBase64'];
        if (typeof encoded === 'string') {
          this.resources.set(resourceId, Buffer.from(encoded, 'base64'));
        } else if (!this.resources.has(resourceId)) {
          return jsonResponse(
            {
              error: {
                code: 'managed_session_resource_missing',
                message: 'A referenced resource is missing.',
              },
            },
            409,
          );
        }
      }
      const journalRevision = this.storedTransactions.length + 1;
      const recordBytes = Buffer.from(
        String(body['recordBytesBase64']),
        'base64',
      );
      this.storedTransactions.push({
        journalRevision,
        transactionId: body['transactionId'],
        operation: body['operation'],
        commandId: body['commandId'],
        contentDigest: body['contentDigest'],
        firstSequence: body['firstSequence'],
        lastSequence: body['lastSequence'],
        eventCount: body['eventCount'],
        eventsDigest: body['eventsDigest'],
        previousCommitDigest: body['previousCommitDigest'],
        commitDigest: body['commitDigest'],
        writerGeneration: body['writerGeneration'],
        activationEpoch: body['activationEpoch'],
        latestCheckpointResourceId: body['latestCheckpointResourceId'],
        recordEncoding: 'identity',
        recordBytesBase64: body['recordBytesBase64'],
        byteLength: recordBytes.byteLength,
        recordDigest: body['recordDigest'],
      });
      this.committedSequence = Number(body['lastSequence']);
      this.lastCommitDigest = (body['commitDigest'] as string | null) ?? null;
      this.activationEpoch = Number(body['activationEpoch']);
      return jsonResponse({
        journalRevision,
        transactionId: body['transactionId'],
        commandId: body['commandId'],
        operation: body['operation'],
        firstSequence: body['firstSequence'],
        lastSequence: body['lastSequence'],
        committedSequence: body['lastSequence'],
        commitDigest: body['commitDigest'],
        replayed: false,
      });
    }
    return jsonResponse(
      { error: { code: 'not_found', message: `Unknown ${suffix}` } },
      404,
    );
  });

  private grant(): Record<string, unknown> {
    return {
      activationLeaseRenewal: false,
      writerGeneration: this.writerGeneration,
      leaseUntil: this.leaseUntil,
      journalRevision: this.storedTransactions.length,
      committedSequence: this.committedSequence,
      ...(this.lastCommitDigest === null
        ? {}
        : { lastCommitDigest: this.lastCommitDigest }),
      activationEpoch: this.activationEpoch,
    };
  }
}

describe('HTTP Managed Session store settlement recovery regressions (#14674)', () => {
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    for (const dir of temporaryDirectories.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function bootStoresAndSession(server: FakeSettlementStore) {
    const runtimeBaseDir = await mkdtemp(
      path.join(tmpdir(), 'managed-http-settlement-'),
    );
    temporaryDirectories.push(runtimeBaseDir);
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    const definitionRef = await stores.resourceStore.publish(
      'managed-session-definition',
      Buffer.from('{"model":"test"}', 'utf8'),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-session-root-snapshot',
      Buffer.from('{"version":1,"messages":[]}', 'utf8'),
    );
    const session = await openManagedSession({
      runtimeBaseDir,
      sessionId: SESSION_KEY.sessionId,
      transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: 'test',
      workerId: 'harness-a',
      activationLeaseDurationMs: 60_000,
      journalStore: stores.journalStore,
      resourceStore: stores.resourceStore,
      create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
    });
    return { stores, session };
  }

  async function appendMessage(
    session: Awaited<ReturnType<typeof openManagedSession>>,
    index: number,
    contentRef: ManagedSessionDurableRef,
  ): Promise<void> {
    await session.authority.appendExecutionEvent(
      {
        operation: 'message.commit',
        commandId: `m-${index}`,
        sessionKey: SESSION_KEY,
        contentDigest: 'e'.repeat(64),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: `message:m-${index}`,
        sessionKey: SESSION_KEY,
        kind: 'message.committed',
        occurredAt: index,
        subject: {
          type: 'activation',
          scopeId: session.activation.activationId,
          activationId: session.activation.activationId,
          epoch: session.activation.epoch,
        },
        payload: {
          messageId: `m-${index}`,
          role: 'user',
          contentRef,
          parentMessageId: index === 1 ? null : `m-${index - 1}`,
        },
      }),
      { class: 'harness', activation: session.activation },
    );
  }

  describe('cold load ownership', () => {
    it.each([
      ['matching', undefined],
      ['tenantId', 'tenant-b'],
      ['workspaceId', 'workspace-b'],
      ['sessionId', '550e8400-e29b-41d4-a716-446655440001'],
    ] as const)(
      'checks the cold genesis key before replay: %s',
      async (field, value) => {
        const server = new FakeSettlementStore();
        const { session } = await bootStoresAndSession(server);
        try {
          await appendMessage(
            session,
            1,
            await session.resources.publish('managed-message', MESSAGE_BODY),
          );
        } finally {
          await session.close();
        }

        const stores = createHttpManagedSessionStores({
          baseUrl: 'http://session-store.test',
          allowInsecureHttp: true,
          sessionKey: SESSION_KEY,
          writerId: 'harness-b',
          writerToken: 'b'.repeat(32),
          fetchFn: server.fetch,
        });
        try {
          const journal = await stores.journalStore.open({
            sessionKey: SESSION_KEY,
          });
          server.transactionPageSize = 1;
          const before = server.snapshotState();
          server.fetch.mockClear();
          if (value === undefined) {
            const scan = await journal.read();
            expect(scan.header?.sessionKey).toEqual(SESSION_KEY);
            const message = scan.events.find(
              (e) => e.kind === 'message.committed',
            );
            expect(message?.payload['messageId']).toBe('m-1');
          } else {
            const genesis = server.storedTransactions[0]!;
            const lines = Buffer.from(
              String(genesis['recordBytesBase64']),
              'base64',
            )
              .toString('utf8')
              .split('\n');
            const header = JSON.parse(lines[1]!) as {
              managedSession: { sessionKey: ManagedSessionKey };
            };
            expect(header.managedSession.sessionKey).toEqual(SESSION_KEY);
            header.managedSession.sessionKey = {
              ...SESSION_KEY,
              [field]: value,
            };
            lines[1] = JSON.stringify(header);
            const bytes = Buffer.from(lines.join('\n'));
            const digest = createHash('sha256').update(bytes).digest('hex');
            const sessionId = header.managedSession.sessionKey.sessionId;
            server.genesisResponse = {
              ...genesis,
              contentDigest: digest,
              ...(field === 'sessionId'
                ? {
                    transactionId: `session.create:${sessionId}`,
                    commandId: `session.create:${sessionId}`,
                  }
                : {}),
              recordBytesBase64: bytes.toString('base64'),
              byteLength: bytes.length,
              recordDigest: digest,
            };

            await expect(journal.read()).rejects.toThrow(
              'the genesis transaction belongs to a different session.',
            );
          }
          const reads = server.fetch.mock.calls.map(([input, init]) => {
            const url = new URL(requestUrl(input));
            const headers = new Headers(init?.headers);
            expect(headers.get('X-Qwen-Tenant-Id')).toBe(SESSION_KEY.tenantId);
            expect(headers.get('X-Qwen-Managed-Writer-Token')).toBe(
              'b'.repeat(32),
            );
            expect(url.pathname.split('/').at(-2)).toBe(SESSION_KEY.sessionId);
            expect(url.searchParams.get('workspaceId')).toBe(
              SESSION_KEY.workspaceId,
            );
            return `${init?.method} ${url.pathname.split('/').pop()}`;
          });
          const pages = value === undefined ? before.transactions.length : 1;
          expect(reads).toEqual([
            'GET restore',
            ...Array(pages).fill('GET transactions'),
          ]);
          expect(server.snapshotState()).toEqual(before);
        } finally {
          await stores.stopLocal();
        }
      },
    );
  });

  it('fences a journal whose durable head advanced past the pending append revision', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeSettlementStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let unavailable = false;
    let loseFirstAck = true;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (unavailable) {
        if (
          loseFirstAck &&
          /\/transactions:commit(?:-v2)?$/.test(url) &&
          (JSON.parse(String(init?.body)) as Record<string, unknown>)[
            'operation'
          ] === 'renewActivation'
        ) {
          loseFirstAck = false;
          await originalFetch(input, init);
        }
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      unavailable = true;
      await vi.advanceTimersByTimeAsync(60_000);
      unavailable = false;
      // Leave our own landed transaction intact at baseRevision + 1, but
      // advance the durable head one revision further as if another writer
      // appended after it. Only the revision guard distinguishes this from a
      // matching landed append.
      server.headOverrides['journalRevision'] =
        server.storedTransactions.length + 1;
      await vi.advanceTimersByTimeAsync(500);
      await session.authority.settlePendingAppend().catch(() => undefined);
      expect(session.authority.writesStopped).toBe(true);
      const probeRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      await expect(
        appendMessage(
          session,
          session.authority.committedSequence + 1,
          probeRef,
        ),
      ).rejects.toThrow(/advanced to revision \d+ past this writer's/);
      const acquiresCount = () =>
        server.fetch.mock.calls.filter(([input]) =>
          requestUrl(input).endsWith('/writers:acquire'),
        ).length;
      const atFence = {
        renewals: server.renewCount,
        acquires: acquiresCount(),
        commits: server.commits.length,
      };
      await vi.advanceTimersByTimeAsync(90_000);
      expect(server.renewCount).toBe(atFence.renewals);
      expect(acquiresCount()).toBe(atFence.acquires);
      expect(server.commits).toHaveLength(atFence.commits);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('releases staged domain-record bytes after landed settlement so later commits reuse the ref', async () => {
    const server = new FakeSettlementStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let failing = true;
    let landedOnce = false;
    server.fetch.mockImplementation(async (input, init) => {
      if (/\/transactions:commit(?:-v2)?$/.test(requestUrl(input))) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (failing && body['operation'] === 'recordGoalState') {
          if (!landedOnce) {
            landedOnce = true;
            await originalFetch(input, init);
          }
          return jsonResponse(
            { error: { code: 'store_unavailable', message: 'ack lost' } },
            503,
          );
        }
      }
      return originalFetch(input, init);
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const command = {
        operation: 'recordGoalState',
        commandId: 'goal-lost-ack-staged-release',
        sessionKey: SESSION_KEY,
        contentDigest: 'c'.repeat(64),
      };
      const request = {
        domain: 'goal_state' as const,
        content: { record: JSON.parse(MESSAGE_BODY.toString('utf8')) },
      };
      await expect(
        session.authority.commitDomainRecord(command, request, {
          class: 'trusted_entry',
        }),
      ).resolves.toMatchObject({ receipt: { replayed: false } });
      failing = false;
      const replayed = await session.authority.commitDomainRecord(
        command,
        request,
        { class: 'trusted_entry' },
      );
      expect(replayed.receipt.replayed).toBe(true);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'recordGoalState',
        ),
      ).toHaveLength(1);
      const recoveryRef = await stores.resourceStore.publish(
        'hosted-model-request',
        Buffer.from(
          JSON.stringify({
            v: 1,
            sessionKey: SESSION_KEY,
            promptId: 'goal-reuse-after-settle',
          }),
          'utf8',
        ),
      );
      await session.authority.appendExecutionEvent(
        {
          operation: 'model.attempt',
          commandId: 'goal-reuse-after-settle',
          sessionKey: SESSION_KEY,
          contentDigest: 'd'.repeat(64),
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'model:goal-reuse-after-settle',
          sessionKey: SESSION_KEY,
          kind: 'model.attempt',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: session.activation.activationId,
            ...session.activation,
          },
          payload: {
            attemptId: 'prompt:goal-reuse:0',
            routeRef: replayed.recordRef,
            inputCheckpointRef: null,
            state: 'started',
            usageRef: null,
            recoveryRef,
          },
        }),
        { class: 'harness', activation: session.activation },
      );
      const followUpResources = server.commits.at(-1)?.['resources'] as Array<
        Record<string, unknown>
      >;
      const reused = followUpResources.find(
        (resource) => resource['resourceId'] === replayed.recordRef.resourceId,
      );
      expect(reused).toMatchObject({
        resourceId: replayed.recordRef.resourceId,
      });
      expect(reused).not.toHaveProperty('bytesBase64');
    } finally {
      await session.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
    }
  });

  it('fences when a second lapsed-lease conflict occurs during the same settlement', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeSettlementStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let unavailable = false;
    let duringSettlement = false;
    let lapsedReads = 0;
    let replayedAtFirstLapse = 0;
    let replayedAtSecondLapse = 0;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (duringSettlement && lapsedReads < 2 && url.includes('/restore')) {
        lapsedReads++;
        if (lapsedReads === 1) replayedAtFirstLapse = server.replayedGrants;
        if (lapsedReads === 2) replayedAtSecondLapse = server.replayedGrants;
        vi.setSystemTime(Date.now() + 60_000);
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message: 'lease lapsed during the read',
            },
          },
          409,
        );
      }
      if (unavailable) {
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire')) {
        return jsonResponse({
          ...(await response.json()),
          leaseUntil: Date.now() + 50_000,
        });
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      unavailable = true;
      await vi.advanceTimersByTimeAsync(60_000);
      unavailable = false;
      duringSettlement = true;
      await vi.advanceTimersByTimeAsync(25_000);
      expect(lapsedReads).toBe(2);
      expect(replayedAtSecondLapse).toBe(replayedAtFirstLapse + 1);
      expect(server.replayedGrants).toBe(replayedAtSecondLapse);
      expect(session.authority.writesStopped).toBe(true);
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      await expect(
        appendMessage(
          session,
          session.authority.committedSequence + 1,
          messageRef,
        ),
      ).rejects.toThrow(/writes stopped|lease lapsed during the read/);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('parks and settles a lapsed-lease 409 from writer renewal without fencing', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeSettlementStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let failAcquire = false;
    let lapsedRenewCount = 0;
    const acquiredGenerations: number[] = [];
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (failAcquire && url.endsWith('/writers:acquire')) {
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'acquire outage' } },
          503,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:renew') && response.status === 409) {
        const payload = (await response.clone().json()) as {
          error?: { message?: string };
        };
        if (payload.error?.message === 'The writer lease has lapsed.') {
          lapsedRenewCount++;
        }
      }
      if (url.endsWith('/writers:acquire') && response.ok) {
        const payload = (await response.clone().json()) as {
          writerGeneration?: number;
        };
        if (typeof payload.writerGeneration === 'number') {
          acquiredGenerations.push(payload.writerGeneration);
        }
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const firstSeq = session.authority.committedSequence + 1;
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      // Jump wall clock past both the client grant and fake store's 300 s
      // lease without a blanket outage so /writers:renew returns the fake's
      // real lapsed-lease 409 while the store is otherwise reachable.
      vi.setSystemTime(Date.now() + 310_000);
      failAcquire = true;
      let firstSettled = false;
      const firstOutcome = appendMessage(session, firstSeq, messageRef)
        .then(
          () => undefined,
          (error: unknown) => error,
        )
        .finally(() => {
          firstSettled = true;
        });
      for (let step = 0; !firstSettled && step < 40; step++) {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(firstSettled).toBe(true);
      const firstError = await firstOutcome;
      expect(firstError).toBeInstanceOf(ManagedSessionAppendUnsettledError);
      expect((firstError as Error).message).toMatch(
        /session log append outcome is unknown/,
      );
      expect(lapsedRenewCount).toBeGreaterThanOrEqual(1);
      expect(session.authority.writesStopped).toBe(false);

      failAcquire = false;
      await vi.advanceTimersByTimeAsync(500);
      await appendMessage(session, firstSeq, messageRef);
      expect(session.authority.writesStopped).toBe(false);
      expect(acquiredGenerations).toEqual([1, 2]);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'message.commit',
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('parks and settles a lapsed-lease 409 from the commit retry loop without fencing', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeSettlementStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let injectLapsedCommit = true;
    let failAcquire = false;
    const acquiredGenerations: number[] = [];
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (failAcquire && url.endsWith('/writers:acquire')) {
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'acquire outage' } },
          503,
        );
      }
      if (
        injectLapsedCommit &&
        /\/transactions:commit(?:-v2)?$/.test(url) &&
        (JSON.parse(String(init?.body)) as Record<string, unknown>)[
          'operation'
        ] === 'message.commit'
      ) {
        injectLapsedCommit = false;
        vi.setSystemTime(Date.now() + 310_000);
        failAcquire = true;
        return jsonResponse(
          {
            error: {
              code: 'managed_session_writer_conflict',
              message: 'The writer lease has lapsed.',
            },
          },
          409,
        );
      }
      const response = await originalFetch(input, init);
      if (url.endsWith('/writers:acquire') && response.ok) {
        const payload = (await response.clone().json()) as {
          writerGeneration?: number;
        };
        if (typeof payload.writerGeneration === 'number') {
          acquiredGenerations.push(payload.writerGeneration);
        }
      }
      return response;
    });
    const { stores, session } = await bootStoresAndSession(server);
    try {
      const firstSeq = session.authority.committedSequence + 1;
      const messageRef = await stores.resourceStore.publish(
        'managed-message',
        MESSAGE_BODY,
      );
      let firstSettled = false;
      const firstOutcome = appendMessage(session, firstSeq, messageRef)
        .then(
          () => undefined,
          (error: unknown) => error,
        )
        .finally(() => {
          firstSettled = true;
        });
      for (let step = 0; !firstSettled && step < 40; step++) {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(firstSettled).toBe(true);
      const firstError = await firstOutcome;
      expect(firstError).toBeInstanceOf(ManagedSessionAppendUnsettledError);
      expect((firstError as Error).message).toMatch(
        /session log append outcome is unknown/,
      );
      expect(session.authority.writesStopped).toBe(false);

      failAcquire = false;
      await vi.advanceTimersByTimeAsync(500);
      await appendMessage(session, firstSeq, messageRef);
      expect(session.authority.writesStopped).toBe(false);
      expect(acquiredGenerations).toEqual([1, 2]);
      expect(
        server.commits.filter(
          (commit) => commit['operation'] === 'message.commit',
        ),
      ).toHaveLength(1);
    } finally {
      await stores.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1000);
      await session.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('settles a pending append inside appendTransaction when a direct caller retries', async () => {
    vi.useFakeTimers({ now: 1_790_000_000_000 });
    const server = new FakeSettlementStore();
    const originalFetch = server.fetch.getMockImplementation()!;
    let failCommits = true;
    let restoreReads = 0;
    server.fetch.mockImplementation(async (input, init) => {
      const url = requestUrl(input);
      if (url.includes('/restore')) restoreReads++;
      if (failCommits && /\/transactions:commit(?:-v2)?$/.test(url)) {
        return jsonResponse(
          { error: { code: 'store_unavailable', message: 'outage' } },
          503,
        );
      }
      return originalFetch(input, init);
    });
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://session-store.test',
      allowInsecureHttp: true,
      sessionKey: SESSION_KEY,
      writerId: 'harness-a',
      writerToken: TOKEN_A,
      fetchFn: server.fetch,
    });
    try {
      const journal = await stores.journalStore.open({
        sessionKey: SESSION_KEY,
      });
      const definitionRef = await stores.resourceStore.publish(
        'managed-session-definition',
        Buffer.from('{"model":"test"}', 'utf8'),
      );
      const rootSnapshotRef = await stores.resourceStore.publish(
        'managed-session-root-snapshot',
        Buffer.from('{"version":1,"messages":[]}', 'utf8'),
      );
      // Capture a real header+event+commit record batch via a throwaway
      // recording journal handle so we can drive journal.appendTransaction
      // directly without LocalManagedSessionAuthority pre-settling.
      let capturedRecords: readonly unknown[] = [];
      let capturedParsed: Parameters<typeof journal.appendTransaction>[1];
      const probeAuthority = await LocalManagedSessionAuthority.open({
        journal: {
          sessionKey: SESSION_KEY,
          writerSealed: false,
          read: async () =>
            scanManagedSessionJournal(Buffer.alloc(0), SESSION_KEY),
          appendTransaction: async (records, parsed) => {
            if (capturedRecords.length === 0) {
              capturedRecords = records;
              capturedParsed = parsed;
            }
          },
          seal: async () => undefined,
          abort: async () => undefined,
        },
        resources: stores.resourceStore,
        sessionKey: SESSION_KEY,
        cwd: '/workspace',
        version: 'test',
        create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
      });
      await probeAuthority.close();

      let firstSettled = false;
      const firstAttempt = journal
        .appendTransaction(capturedRecords, capturedParsed)
        .then(
          () => undefined,
          (error: unknown) => error,
        )
        .finally(() => {
          firstSettled = true;
        });
      for (let step = 0; !firstSettled && step < 10; step++) {
        await vi.advanceTimersByTimeAsync(250);
      }
      expect(firstSettled).toBe(true);
      expect(await firstAttempt).toBeInstanceOf(
        ManagedSessionAppendUnsettledError,
      );
      // Lapse the writer lease before retrying directly: the pre-ensureWriter
      // settle prelude must re-acquire and resolve the pending append before
      // ensureWriter attempts to renew the dead grant.
      const restoresBeforeRetry = restoreReads;
      failCommits = false;
      vi.setSystemTime(Date.now() + 310_000);
      await journal.appendTransaction(capturedRecords, capturedParsed);
      expect(restoreReads).toBeGreaterThan(restoresBeforeRetry);
      expect(server.commits).toHaveLength(1);
    } finally {
      await stores.close().catch(() => undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
