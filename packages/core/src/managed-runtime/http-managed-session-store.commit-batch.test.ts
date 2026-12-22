/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createHttpManagedSessionStores } from './http-managed-session-store.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import {
  MANAGED_SESSION_FORMAT_VERSION,
  type ManagedSessionKey,
} from './managed-session-records.js';
import { managedSessionCommandKey } from './managed-session-storage.js';

// Design 2026-12-21-hosted-journal-commit-batching.
const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-batch',
  workspaceId: 'workspace-batch',
  sessionId: '550e8400-e29b-41d4-a716-446655440077',
};

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

type BatchFault = 'lost-before' | 'lost-after' | 'refuse';

/** A Store that checks each commit extends the head and applies a batch whole. */
function makeStore(options: { readonly batches: boolean }) {
  const txs: Array<Record<string, unknown>> = [];
  const commands = new Map<string, Record<string, unknown>>();
  const resources = new Map<string, { kind: string; bytes: Buffer }>();
  const routes: string[] = [];
  const batchSizes: number[] = [];
  const faults: BatchFault[] = [];
  let gate: Promise<void> | undefined;
  let writerGeneration = 0;
  let committedSequence = 0;
  let lastCommitDigest: string | null = null;
  let activationEpoch = 0;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      },
    });
  const head = () => ({
    writerGeneration,
    journalRevision: txs.length,
    committedSequence,
    lastCommitDigest,
    activationEpoch,
  });
  const extendsHead = (body: Record<string, unknown>) =>
    body['expectedJournalRevision'] === txs.length &&
    (body['previousCommitDigest'] ?? null) === lastCommitDigest;
  const apply = (body: Record<string, unknown>) => {
    for (const resource of (body['resources'] ?? []) as Array<
      Record<string, unknown>
    >)
      if (typeof resource['bytesBase64'] === 'string')
        resources.set(String(resource['resourceId']), {
          kind: String(resource['kind']),
          bytes: Buffer.from(resource['bytesBase64'], 'base64'),
        });
    const row = {
      journalRevision: txs.length + 1,
      transactionId: body['transactionId'],
      operation: body['operation'],
      commandId: body['commandId'],
      contentDigest: body['contentDigest'],
      firstSequence: body['firstSequence'],
      lastSequence: body['lastSequence'],
      eventCount: body['eventCount'],
      eventsDigest: body['eventsDigest'] ?? null,
      previousCommitDigest: body['previousCommitDigest'] ?? null,
      commitDigest: body['commitDigest'] ?? null,
      recordEncoding: 'identity',
      recordBytesBase64: body['recordBytesBase64'],
      byteLength: Buffer.from(String(body['recordBytesBase64']), 'base64')
        .byteLength,
      recordDigest: body['recordDigest'],
      activationEpoch: body['activationEpoch'],
      latestCheckpointResourceId: body['latestCheckpointResourceId'] ?? null,
    };
    txs.push(row);
    commands.set(
      managedSessionCommandKey(String(row.operation), String(row.commandId)),
      row,
    );
    committedSequence = row.lastSequence as number;
    lastCommitDigest = row.commitDigest as string | null;
    activationEpoch = row.activationEpoch as number;
    return { ...row, committedSequence: row.lastSequence, replayed: false };
  };
  const conflict = (code: string) =>
    json(409, { error: { code, message: code } });

  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    const route = url.pathname.split(`/sessions/${SESSION_KEY.sessionId}`)[1]!;
    routes.push(route);
    if (route === '/writers:acquire' || route === '/writers:renew') {
      if (route === '/writers:acquire') writerGeneration++;
      return json(200, {
        leaseUntil: Date.now() + 60_000,
        ...(options.batches ? { commitBatches: true } : {}),
        ...head(),
      });
    }
    if (route === '/writers:seal')
      return json(200, { writerGeneration, state: 'SEALED' });
    if (route === '/restore')
      return json(200, {
        ...head(),
        latestCheckpointResourceId: null,
        compactedThroughRevision: 0,
        state: 'ACTIVE',
        recoveryStatus: 'READY',
        recoveryDetailCode: null,
      });
    if (
      route === '/transactions:commit' ||
      route === '/transactions:commit-v2'
    ) {
      if (!extendsHead(body)) return conflict('managed_session_head_conflict');
      return json(200, apply(body));
    }
    if (route === '/transactions:commit-batch') {
      await gate;
      const entries = body['transactions'] as Array<Record<string, unknown>>;
      const fault = faults.shift();
      if (fault === 'lost-before') throw new TypeError('fetch failed');
      if (fault === 'refuse') return conflict('managed_session_head_conflict');
      const stored = entries.map((entry) =>
        commands.get(
          managedSessionCommandKey(
            String(entry['operation']),
            String(entry['commandId']),
          ),
        ),
      );
      if (stored[0] !== undefined)
        return json(
          200,
          stored.map((row) => ({
            ...row,
            committedSequence: row!['lastSequence'],
            replayed: true,
          })),
        );
      batchSizes.push(entries.length);
      const receipts = [];
      for (const entry of entries) {
        if (!extendsHead(entry))
          throw new Error('a batch commit does not extend the one before');
        receipts.push(apply(entry));
      }
      if (fault === 'lost-after') throw new TypeError('fetch failed');
      return json(200, receipts);
    }
    if (route === '/transactions') {
      const after = Number(url.searchParams.get('afterRevision'));
      const page = txs.slice(
        after,
        after + Number(url.searchParams.get('limit')),
      );
      return json(200, {
        transactions: page,
        nextRevision: after + page.length,
        hasMore: after + page.length < txs.length,
      });
    }
    if (route === '/memory:query')
      return json(200, { status: 'ok', items: [] });
    if (route === '/user-messages:claim') return json(200, []);
    if (route.startsWith('/resources/')) {
      const resource = resources.get(
        decodeURIComponent(route.slice('/resources/'.length)),
      )!;
      return new Response(new Uint8Array(resource.bytes), {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store',
          'x-qwen-resource-kind': resource.kind,
          'x-qwen-resource-schema-version': '1',
          'x-qwen-resource-digest': sha256(resource.bytes),
        },
      });
    }
    throw new Error(`unhandled route ${route}`);
  };
  return {
    fetchFn,
    txs,
    routes,
    batchSizes,
    fail(...next: BatchFault[]) {
      faults.push(...next);
    },
    /** Holds every batch until the returned function is called. */
    stallBatches(): () => void {
      let release!: () => void;
      gate = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        gate = undefined;
        release();
      };
    },
  };
}

type Store = ReturnType<typeof makeStore>;

async function openSession(store: Store, create = false) {
  const stores = createHttpManagedSessionStores({
    baseUrl: 'http://127.0.0.1:4199',
    sessionKey: SESSION_KEY,
    writerId: 'writer-batch',
    writerToken: 'b'.repeat(40),
    fetchFn: store.fetchFn,
  });
  const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
  const publish = (kind: string, body: unknown) =>
    stores.resourceStore.publish(kind, Buffer.from(JSON.stringify(body)));
  const authority = await LocalManagedSessionAuthority.open({
    journal,
    sessionKey: SESSION_KEY,
    cwd: '/workspace',
    version: '0.29.2',
    resources: stores.resourceStore,
    ...(create
      ? {
          create: {
            definitionRef: await publish('managed-definition', { v: 1 }),
            rootSnapshotRef: await publish('managed-snapshot', { v: 1 }),
            createdBy: 'test',
          },
        }
      : {}),
  });
  const activation = create
    ? await authority.installActivation({
        activationId: 'act-batch',
        workerId: 'writer-batch',
        leaseDurationMs: 60_000,
      })
    : undefined;
  if (create)
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: 'turn-1',
        sessionKey: SESSION_KEY,
        contentDigest: sha256('turn-1'),
      },
      {
        inputId: 'turn-1',
        turnId: 'turn-1',
        source: 'hosted-harness',
        contentRef: await publish('managed-input', { text: 'turn-1' }),
        admissionRef: await publish('managed-admission', {
          promptId: 'turn-1',
        }),
        deadline: null,
        wakeReason: 'input',
      },
    );
  /** One message event under a batchable operation. */
  const delta = (id: string, batchWithNext?: boolean) =>
    authority.appendExecutionEvent(
      {
        operation: 'commitMessage',
        commandId: id,
        sessionKey: SESSION_KEY,
        contentDigest: sha256(id),
      },
      (sequence) => ({
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence,
        eventId: id,
        sessionKey: SESSION_KEY,
        kind: 'message.delta',
        occurredAt: 1_000 + sequence,
        subject: {
          type: 'activation',
          scopeId: activation!.activationId,
          activationId: activation!.activationId,
          epoch: activation!.epoch,
        },
        payload: {
          messageId: `msg-${id}`,
          turnId: 'turn-1',
          role: 'assistant',
          text: id,
        } as never,
      }),
      { class: 'harness', activation: activation! },
      batchWithNext ? { batchWithNext } : undefined,
    );
  return { authority, stores, delta };
}

function commitRoutes(store: Store): string[] {
  return store.routes.filter((route) =>
    route.startsWith('/transactions:commit'),
  );
}

describe('HTTP Managed Session store commit batches', () => {
  it('sends a held commit with the next one and stores the same log', async () => {
    const store = makeStore({ batches: true });
    const { authority, delta } = await openSession(store, true);
    store.routes.length = 0;

    await delta('d1', true);
    await delta('d2', true);
    expect(commitRoutes(store)).toEqual([]);
    expect(authority.committedSequence).toBe(store.txs.length + 2);
    await delta('d3');

    expect(commitRoutes(store)).toEqual(['/transactions:commit-batch']);
    expect(store.batchSizes).toEqual([3]);
    expect(store.txs.slice(-3).map((tx) => tx['commandId'])).toEqual([
      'd1',
      'd2',
      'd3',
    ]);
    await authority.close();
    const reopened = await openSession(store);
    expect(reopened.authority.committedSequence).toBe(
      authority.committedSequence,
    );
  });

  it('sends every commit alone when the Store does not advertise batches', async () => {
    const store = makeStore({ batches: false });
    const { delta } = await openSession(store, true);
    store.routes.length = 0;

    await delta('d1', true);
    await delta('d2');

    expect(commitRoutes(store)).toEqual([
      '/transactions:commit',
      '/transactions:commit',
    ]);
  });

  it('sends held commits before Store requests that may read them', async () => {
    const store = makeStore({ batches: true });
    const { authority, stores, delta } = await openSession(store, true);
    store.routes.length = 0;

    await delta('d1', true);
    // Memory queries and claims read no journal state.
    await stores.memory({
      operation: 'recall',
      inputId: 'turn-1',
      callId: 'recall',
      query: 'q',
    });
    await stores.claimUserMessages('turn-1');
    expect(commitRoutes(store)).toEqual([]);

    await authority.sendHeldCommits();
    expect(store.batchSizes).toEqual([1]);

    await delta('d2', true);
    await authority.close();
    expect(store.routes.slice(-2)).toEqual([
      '/transactions:commit-batch',
      '/writers:seal',
    ]);
  });

  it('keeps a commit made during an in-flight batch behind that batch', async () => {
    const store = makeStore({ batches: true });
    const { authority, delta } = await openSession(store, true);
    await delta('d1', true);
    const release = store.stallBatches();
    const sending = authority.sendHeldCommits();
    const next = delta('d2', true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await sending;
    await next;
    await delta('d3');

    expect(store.batchSizes).toEqual([1, 2]);
    expect(store.txs.slice(-3).map((tx) => tx['commandId'])).toEqual([
      'd1',
      'd2',
      'd3',
    ]);
  });

  it('settles a batch whose reply was lost after it landed', async () => {
    const store = makeStore({ batches: true });
    const { authority, delta } = await openSession(store, true);
    const before = store.txs.length;
    store.fail('lost-after', 'lost-before', 'lost-before');

    await delta('d1', true);
    await delta('d2');
    await delta('d3');

    expect(store.txs.slice(before).map((tx) => tx['commandId'])).toEqual([
      'd1',
      'd2',
      'd3',
    ]);
    expect(authority.committedSequence).toBe(store.txs.at(-1)!['lastSequence']);
  });

  it('resends a batch that never landed exactly once', async () => {
    const store = makeStore({ batches: true });
    const { authority, delta } = await openSession(store, true);
    const before = store.txs.length;
    store.fail('lost-before', 'lost-before', 'lost-before');

    await delta('d1', true);
    await delta('d2');
    await delta('d3');

    expect(store.txs.slice(before).map((tx) => tx['commandId'])).toEqual([
      'd1',
      'd2',
      'd3',
    ]);
    expect(authority.committedSequence).toBe(store.txs.at(-1)!['lastSequence']);
  });

  it('stops appends when the Store refuses a batch it holds commits for', async () => {
    const store = makeStore({ batches: true });
    const { delta } = await openSession(store, true);
    const before = store.txs.length;
    store.fail('refuse');

    await delta('d1', true);
    await expect(delta('d2')).rejects.toThrow(/refused a commit batch/u);
    await expect(delta('d3')).rejects.toThrow();
    expect(store.txs).toHaveLength(before);
  });
});
