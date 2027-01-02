/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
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
function makeStore(options: {
  readonly batches: boolean;
  readonly extendedBatches?: boolean;
}) {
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
        ...(options.extendedBatches ? { extendedCommitBatches: true } : {}),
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
    if (route === '/approval:query')
      return json(200, { mode: 'default', revision: 1 });
    if (route === '/skill-grants:query')
      return json(200, { policyVersion: 'v1', skills: [] });
    if (route === '/model-config:query')
      return json(200, { digest: `sha256:${'d'.repeat(64)}`, config: {} });
    if (route === '/execution:authorize')
      return json(200, { authorized: true });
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

/**
 * Lets the Store renew activation leases. `pause` holds the next activation
 * renewal before the Store reads the head, or after it read it, until
 * released; `foreignHead` makes the renewal answer with a head this writer
 * never committed.
 */
function renewActivations(store: Store) {
  const fetchStore = store.fetchFn;
  const control = {
    foreignHead: false,
    gate: undefined as
      | { at: 'read' | 'reply'; sent: () => void; open: Promise<void> }
      | undefined,
    pause(at: 'read' | 'reply') {
      let sent!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        sent = resolve;
      });
      const open = new Promise<void>((resolve) => {
        release = resolve;
      });
      control.gate = { at, sent, open };
      return { started, release };
    },
  };
  store.fetchFn = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/approval:query'))
      return Response.json(null, { headers: { 'cache-control': 'no-store' } });
    if (!path.endsWith('/writers:renew') && !path.endsWith('/writers:acquire'))
      return fetchStore(input, init);
    const { activation } = JSON.parse(String(init?.body)) as {
      activation?: {
        activationId: string;
        epoch: number;
        renewalSeq: number;
        leaseDurationMs: number;
      };
    };
    const gate = activation ? control.gate : undefined;
    if (gate) control.gate = undefined;
    gate?.sent();
    if (gate?.at === 'read') await gate.open;
    const response = await fetchStore(input, init);
    const grant = (await response.json()) as Record<string, unknown>;
    if (gate?.at === 'reply') await gate.open;
    grant['activationLeaseRenewal'] = true;
    if (activation) {
      const { activationId, epoch, renewalSeq, leaseDurationMs } = activation;
      grant['activationLease'] = {
        activationId,
        epoch,
        renewalSeq,
        expiresAt: Date.now() + leaseDurationMs,
      };
      if (control.foreignHead)
        grant['journalRevision'] = Number(grant['journalRevision']) + 1;
    }
    return Response.json(grant, { headers: response.headers });
  };
  return control;
}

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
    // Read-only queries and claims read no journal state.
    await stores.memory({
      operation: 'recall',
      inputId: 'turn-1',
      callId: 'recall',
      query: 'q',
    });
    await stores.claimUserMessages('turn-1');
    await stores.approvalSelection();
    await stores.skillGrants([]);
    await stores.modelConfig(`sha256:${'d'.repeat(64)}`);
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

  it('batches commitHookRecord only when extendedCommitBatches is advertised', async () => {
    const runHookRegistrationBatch = async (extendedBatches: boolean) => {
      const store = makeStore({ batches: true, extendedBatches });
      const { authority, stores } = await openSession(store, true);
      store.routes.length = 0;
      const catalogRef = await stores.resourceStore.publish(
        'managed-hook-catalog',
        Buffer.from(JSON.stringify({ hooks: [] })),
      );
      const base = {
        registrationId: 'reg-1',
        catalogId: 'cat-1',
        catalogRevision: 1,
        catalogRef,
        run: {
          state: 'admitted',
          reason: null,
          definition: {
            definitionId: 'cat-1',
            definitionRevision: 1,
            definitionDigest: catalogRef.digest,
          },
          executionCallId: null,
          effectId: 'reg-1',
          dispatchId: null,
          deliveryId: null,
          execution: null,
          runtime: null,
          delivery: null,
        },
      };
      await authority.commitExtensionRecord(
        {
          operation: 'commitHookRecord',
          commandId: 'reg-1',
          sessionKey: SESSION_KEY,
          contentDigest: sha256(Buffer.from('admitted')),
        },
        { domain: 'hook_registration', record: base },
        { class: 'trusted_entry' },
        { batchWithNext: true },
      );
      await authority.commitExtensionRecord(
        {
          operation: 'commitHookRecord',
          commandId: 'reg-1:2',
          sessionKey: SESSION_KEY,
          contentDigest: sha256(Buffer.from('running')),
        },
        {
          domain: 'hook_registration',
          record: { ...base, run: { ...base.run, state: 'running' } },
        },
        { class: 'trusted_entry' },
        { batchWithNext: true },
      );
      await authority.commitExtensionRecord(
        {
          operation: 'commitHookRecord',
          commandId: 'reg-1:3',
          sessionKey: SESSION_KEY,
          contentDigest: sha256(Buffer.from('settled')),
        },
        {
          domain: 'hook_registration',
          record: { ...base, run: { ...base.run, state: 'settled' } },
        },
        { class: 'trusted_entry' },
      );
      return { routes: commitRoutes(store), batchSizes: store.batchSizes };
    };

    expect(await runHookRegistrationBatch(true)).toEqual({
      routes: ['/transactions:commit-batch'],
      batchSizes: [3],
    });
    expect(await runHookRegistrationBatch(false)).toEqual({
      routes: [
        '/transactions:commit',
        '/transactions:commit',
        '/transactions:commit',
      ],
      batchSizes: [],
    });
  });

  it('holds no commit while a lifecycle authority is set', async () => {
    const store = makeStore({ batches: true });
    const { stores, delta } = await openSession(store, true);
    stores.setLifecycleAuthority({ operationId: 'op-1', claimGeneration: 1 });
    store.routes.length = 0;

    await delta('d1', true);
    expect(commitRoutes(store)).toEqual(['/transactions:commit']);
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

  it('settles an unsettled flush before a commit that waited for it', async () => {
    const store = makeStore({ batches: true });
    const { authority, delta } = await openSession(store, true);
    const before = store.txs.length;
    await delta('d1', true);
    const release = store.stallBatches();
    store.fail('lost-before', 'lost-before', 'lost-before');
    const flush = authority.sendHeldCommits();
    const next = delta('d2');
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();

    await expect(flush).rejects.toThrow(/outcome is unknown/u);
    await next;
    await delta('d3');
    expect(store.txs.slice(before).map((tx) => tx['commandId'])).toEqual([
      'd1',
      'd2',
      'd3',
    ]);
    expect(authority.committedSequence).toBe(store.txs.at(-1)!['lastSequence']);
  });

  it('settles a flush that left its outcome unknown while a commit was being built', async () => {
    const store = makeStore({ batches: true });
    const { authority, stores, delta } = await openSession(store, true);
    const before = store.txs.length;
    await delta('d1', true);
    store.fail('lost-before', 'lost-before', 'lost-before');
    // The one await while the client builds a commit body.
    const resources = stores.resourceStore as unknown as {
      commitResources(refs: readonly unknown[]): Promise<unknown>;
    };
    const commitResources = resources.commitResources.bind(resources);
    let flush: Promise<unknown> | undefined;
    vi.spyOn(resources, 'commitResources').mockImplementation((refs) => {
      flush ??= authority.sendHeldCommits().catch((error: unknown) => error);
      return commitResources(refs);
    });

    await delta('d2');
    expect(String(await flush)).toMatch(/outcome is unknown/u);
    await delta('d3');
    expect(store.txs.slice(before).map((tx) => tx['commandId'])).toEqual([
      'd1',
      'd2',
      'd3',
    ]);
    expect(authority.committedSequence).toBe(store.txs.at(-1)!['lastSequence']);
  });

  it('resubmits a commit whose held predecessors landed ahead of it without a reply', async () => {
    const store = makeStore({ batches: true });
    const { authority, stores, delta } = await openSession(store, true);
    const before = store.txs.length;
    await delta('d1', true);
    store.fail('lost-after', 'lost-before', 'lost-before');
    const publish = (kind: string, body: unknown) =>
      stores.resourceStore.publish(kind, Buffer.from(JSON.stringify(body)));

    // submitInput cannot join a batch, so the held commit is sent ahead of it.
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: 'turn-2',
        sessionKey: SESSION_KEY,
        contentDigest: sha256('turn-2'),
      },
      {
        inputId: 'turn-2',
        turnId: 'turn-2',
        source: 'hosted-harness',
        contentRef: await publish('managed-input', { text: 'turn-2' }),
        admissionRef: await publish('managed-admission', {
          promptId: 'turn-2',
        }),
        deadline: null,
        wakeReason: 'input',
      },
    );
    await delta('d3');
    expect(store.txs.slice(before).map((tx) => tx['commandId'])).toEqual([
      'd1',
      'turn-2',
      'd3',
    ]);
    expect(authority.committedSequence).toBe(store.txs.at(-1)!['lastSequence']);
  });

  it('stops appends when the Store refuses a batch it holds commits for', async () => {
    const store = makeStore({ batches: true });
    const { authority, delta } = await openSession(store, true);
    const before = store.txs.length;
    const durable = authority.committedSequence;
    store.fail('refuse');

    await delta('d1', true);
    await expect(delta('d2')).rejects.toThrow(/refused a commit batch/u);
    await expect(delta('d3')).rejects.toThrow();
    expect(store.txs).toHaveLength(before);
    expect(authority.committedSequence).toBe(durable);
    expect(authority.observedSequenceHighWater).toBe(durable + 1);
    await expect(
      authority.readCommittedEvents({ afterSequence: durable }),
    ).resolves.toEqual([]);
    await expect(
      authority.readCommittedEvents({
        afterSequence: authority.observedSequenceHighWater,
      }),
    ).resolves.toEqual([]);
  });
});

describe('HTTP Managed Session store commit batches and activation renewal', () => {
  const flushes = {
    sendHeldCommits: (session: Awaited<ReturnType<typeof openSession>>) =>
      session.authority.sendHeldCommits(),
    authorizeOrdinary: (session: Awaited<ReturnType<typeof openSession>>) =>
      session.stores.authorizeOrdinary(),
  };
  const commands = (store: Store) =>
    store.txs.slice(-3).map((tx) => tx['commandId']);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it.each(Object.keys(flushes) as Array<keyof typeof flushes>)(
    'renews the activation after a batch already on its way (%s)',
    async (flush) => {
      const store = makeStore({ batches: true });
      const renewals = renewActivations(store);
      const session = await openSession(store, true);
      const { authority, delta } = session;
      await delta('d1', true);
      await delta('d2', true);
      const releaseBatch = store.stallBatches();
      const flushing = flushes[flush](session);
      await vi.waitFor(() =>
        expect(store.routes).toContain('/transactions:commit-batch'),
      );
      const renewal = renewals.pause('read');
      const renewing = authority.renewActivation({ leaseDurationMs: 60_000 });
      await settle();
      releaseBatch();
      await flushing;
      renewal.release();

      await expect(renewing).resolves.toMatchObject({ renewalSeq: 1 });
      await delta('d3');
      expect(authority.writesStopped).toBe(false);
      expect(commands(store)).toEqual(['d1', 'd2', 'd3']);
    },
  );

  it.each(Object.keys(flushes) as Array<keyof typeof flushes>)(
    'sends no batch while an activation renewal is on its way (%s)',
    async (flush) => {
      const store = makeStore({ batches: true });
      const renewals = renewActivations(store);
      const session = await openSession(store, true);
      const { authority, delta } = session;
      await delta('d1', true);
      await delta('d2', true);
      const renewal = renewals.pause('reply');
      const renewing = authority.renewActivation({ leaseDurationMs: 60_000 });
      await renewal.started;
      const flushing = flushes[flush](session);
      await settle();
      expect(store.routes).not.toContain('/transactions:commit-batch');
      renewal.release();
      await renewing;
      await flushing;

      await delta('d3');
      expect(authority.writesStopped).toBe(false);
      expect(commands(store)).toEqual(['d1', 'd2', 'd3']);
    },
  );

  it('settles a batch with a lost reply before renewing the activation', async () => {
    const store = makeStore({ batches: true });
    renewActivations(store);
    const { authority, delta } = await openSession(store, true);
    store.fail('lost-after', 'lost-before', 'lost-before');
    await delta('d1', true);
    await expect(authority.sendHeldCommits()).rejects.toThrow();

    await authority.renewActivation({ leaseDurationMs: 60_000 });
    await delta('d2');
    expect(authority.writesStopped).toBe(false);
    expect(store.txs.slice(-2).map((tx) => tx['commandId'])).toEqual([
      'd1',
      'd2',
    ]);
  });

  it('still stops appends when a renewal answers with a foreign head', async () => {
    const store = makeStore({ batches: true });
    const renewals = renewActivations(store);
    const { authority, delta } = await openSession(store, true);
    await delta('d1', true);
    await authority.sendHeldCommits();
    renewals.foreignHead = true;

    await expect(
      authority.renewActivation({ leaseDurationMs: 60_000 }),
    ).rejects.toThrow('activation renewal changed the journal head');
    expect(authority.writesStopped).toBe(true);
    await expect(delta('d2')).rejects.toThrow();
  });
});
