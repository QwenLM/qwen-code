/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createHttpManagedSessionStores } from './http-managed-session-store.js';
import {
  LocalManagedSessionAuthority,
  ManagedRecentDeltaCache,
  ManagedSessionConflictError,
} from './managed-session-authority.js';
import {
  MANAGED_SESSION_FORMAT_VERSION,
  ManagedSessionRecordError,
  type ManagedSessionKey,
} from './managed-session-records.js';
import { managedSessionCommandKey } from './managed-session-storage.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-http',
  workspaceId: 'workspace-http',
  sessionId: '550e8400-e29b-41d4-a716-446655440099',
};

const WRITER_TOKEN = 't'.repeat(40);

interface StoredTxRow {
  journalRevision: number;
  transactionId: string;
  operation: string;
  commandId: string;
  contentDigest: string;
  firstSequence: number;
  lastSequence: number;
  eventCount: number;
  eventsDigest: string | null;
  previousCommitDigest: string | null;
  commitDigest: string | null;
  recordEncoding: string;
  recordBytesBase64: string;
  byteLength: number;
  recordDigest: string;
  activationEpoch: number;
  latestCheckpointResourceId: string | null;
}

function makeMockHttpStore() {
  const txs: StoredTxRow[] = [];
  const txsByCommand = new Map<string, StoredTxRow>();
  const resources = new Map<
    string,
    { kind: string; schemaVersion: number; bytes: Buffer; digest: string }
  >();
  let writerGeneration = 0;
  let committedSequence = 0;
  let lastCommitDigest: string | null = null;
  let activationEpoch = 0;
  const transactionQueryRevisions: number[] = [];
  const lookupCalls: Array<{ operation: string; commandId: string }> = [];
  let restoreCalls = 0;
  let tamperNextTransactionRead = false;
  let tamperNextLookup = false;
  let spoofNextLookupSession = false;

  const jsonResponse = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      },
    });

  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url,
    );
    const method = init?.method ?? 'GET';
    const bodyText =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof Uint8Array
          ? Buffer.from(init.body).toString('utf8')
          : undefined;
    const body = bodyText
      ? (JSON.parse(bodyText) as Record<string, unknown>)
      : {};

    if (method === 'POST' && url.pathname.endsWith('/writers:acquire')) {
      writerGeneration += 1;
      return jsonResponse(200, {
        writerId: body['writerId'],
        writerGeneration,
        leaseUntil: Date.now() + 60_000,
        journalRevision: txs.length,
        committedSequence,
        lastCommitDigest,
        activationEpoch,
      });
    }

    if (method === 'POST' && url.pathname.endsWith('/writers:renew')) {
      return jsonResponse(200, {
        writerId: body['writerId'],
        writerGeneration,
        leaseUntil: Date.now() + 60_000,
        journalRevision: txs.length,
        committedSequence,
        lastCommitDigest,
        activationEpoch,
      });
    }

    if (method === 'GET' && url.pathname.endsWith('/restore')) {
      restoreCalls += 1;
      return jsonResponse(200, {
        writerGeneration,
        journalRevision: txs.length,
        committedSequence,
        lastCommitDigest,
        activationEpoch,
        latestCheckpointResourceId: null,
        compactedThroughRevision: 0,
        state: 'ACTIVE',
        recoveryStatus: 'READY',
        recoveryDetailCode: null,
      });
    }

    if (
      method === 'POST' &&
      (url.pathname.endsWith('/transactions:commit') ||
        url.pathname.endsWith('/transactions:commit-v2'))
    ) {
      const op = body['operation'] as string;
      const cid = body['commandId'] as string;
      const cmdKey = managedSessionCommandKey(op, cid);
      const existing = txsByCommand.get(cmdKey);
      if (existing !== undefined) {
        return jsonResponse(409, {
          error: {
            code: 'managed_session_idempotency_conflict',
            message: 'The command key was reused with different content.',
          },
        });
      }
      const commitResources =
        (body['resources'] as Array<Record<string, unknown>> | undefined) ?? [];
      for (const r of commitResources) {
        if (typeof r['bytesBase64'] === 'string') {
          const bytes = Buffer.from(r['bytesBase64'], 'base64');
          resources.set(r['resourceId'] as string, {
            kind: r['kind'] as string,
            schemaVersion: r['schemaVersion'] as number,
            bytes,
            digest: r['digest'] as string,
          });
        }
      }
      const rev = txs.length + 1;
      const rawBytes = Buffer.from(
        body['recordBytesBase64'] as string,
        'base64',
      );
      const row: StoredTxRow = {
        journalRevision: rev,
        transactionId: body['transactionId'] as string,
        operation: op,
        commandId: cid,
        contentDigest: body['contentDigest'] as string,
        firstSequence: body['firstSequence'] as number,
        lastSequence: body['lastSequence'] as number,
        eventCount: body['eventCount'] as number,
        eventsDigest: (body['eventsDigest'] as string | null) ?? null,
        previousCommitDigest:
          (body['previousCommitDigest'] as string | null) ?? null,
        commitDigest: (body['commitDigest'] as string | null) ?? null,
        recordEncoding: 'identity',
        recordBytesBase64: body['recordBytesBase64'] as string,
        byteLength: rawBytes.byteLength,
        recordDigest: body['recordDigest'] as string,
        activationEpoch: body['activationEpoch'] as number,
        latestCheckpointResourceId:
          (body['latestCheckpointResourceId'] as string | null) ?? null,
      };
      txs.push(row);
      txsByCommand.set(cmdKey, row);
      committedSequence = row.lastSequence;
      lastCommitDigest = row.commitDigest;
      activationEpoch = row.activationEpoch;
      return jsonResponse(200, {
        journalRevision: rev,
        transactionId: row.transactionId,
        commandId: row.commandId,
        operation: row.operation,
        firstSequence: row.firstSequence,
        lastSequence: row.lastSequence,
        committedSequence,
        commitDigest: row.commitDigest,
        replayed: false,
      });
    }

    if (method === 'GET' && url.pathname.endsWith('/transactions')) {
      const afterRevision = Number(
        url.searchParams.get('afterRevision') ?? '0',
      );
      const limit = Number(url.searchParams.get('limit') ?? '100');
      transactionQueryRevisions.push(afterRevision);
      const slice = txs
        .filter((tx) => tx.journalRevision > afterRevision)
        .slice(0, limit)
        .map((tx) => {
          if (tamperNextTransactionRead && tx.eventCount > 0) {
            tamperNextTransactionRead = false;
            return { ...tx, recordDigest: '0'.repeat(64) };
          }
          return tx;
        });
      const nextRevision =
        slice.length > 0 ? slice.at(-1)!.journalRevision : afterRevision;
      return jsonResponse(200, {
        transactions: slice,
        nextRevision,
        hasMore: nextRevision < txs.length,
      });
    }

    if (method === 'GET' && url.pathname.endsWith('/transactions:lookup')) {
      const operation = url.searchParams.get('operation') ?? '';
      const commandId = url.searchParams.get('commandId') ?? '';
      lookupCalls.push({ operation, commandId });
      const existing = txsByCommand.get(
        managedSessionCommandKey(operation, commandId),
      );
      if (existing === undefined) {
        return jsonResponse(200, {
          throughRevision: txs.length,
          transaction: null,
        });
      }
      let payload = existing;
      if (tamperNextLookup) {
        tamperNextLookup = false;
        payload = { ...existing, recordDigest: 'f'.repeat(64) };
      } else if (spoofNextLookupSession) {
        spoofNextLookupSession = false;
        const spoofedBytes = Buffer.from(
          Buffer.from(existing.recordBytesBase64, 'base64')
            .toString('utf8')
            .replaceAll(SESSION_KEY.workspaceId, 'other-workspace'),
          'utf8',
        );
        payload = {
          ...existing,
          recordBytesBase64: spoofedBytes.toString('base64'),
          byteLength: spoofedBytes.byteLength,
          recordDigest: createHash('sha256').update(spoofedBytes).digest('hex'),
        };
      }
      return jsonResponse(200, {
        throughRevision: txs.length,
        transaction: payload,
      });
    }

    if (method === 'GET' && url.pathname.includes('/resources/')) {
      const resourceId = url.pathname.split('/resources/')[1]!;
      const res = resources.get(resourceId);
      if (!res) {
        return jsonResponse(404, {
          error: {
            code: 'managed_session_resource_not_found',
            message: 'Not found',
          },
        });
      }
      return new Response(new Uint8Array(res.bytes), {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store',
          'x-qwen-resource-id': resourceId,
          'x-qwen-resource-kind': res.kind,
          'x-qwen-resource-schema-version': String(res.schemaVersion),
          'x-qwen-resource-digest': res.digest,
          'x-qwen-resource-byte-length': String(res.bytes.byteLength),
        },
      });
    }

    if (method === 'POST' && url.pathname.endsWith('/writers:seal')) {
      return jsonResponse(200, {
        writerGeneration,
        journalRevision: txs.length,
        committedSequence,
        lastCommitDigest,
        state: 'SEALED',
      });
    }

    throw new Error(
      `Unhandled mock HTTP store route: ${method} ${url.pathname}`,
    );
  };

  return {
    fetchFn,
    txs,
    transactionQueryRevisions,
    lookupCalls,
    getRestoreCalls: () => restoreCalls,
    tamperNextRead() {
      tamperNextTransactionRead = true;
    },
    tamperNextLookupCall() {
      tamperNextLookup = true;
    },
    spoofNextLookupScope() {
      spoofNextLookupSession = true;
    },
  };
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

describe('HttpManagedSessionJournalHandle on-demand history and transaction lookup', () => {
  it('seeks via sparse revision anchors on evicted delta reads, resolves evicted replays via transactions:lookup, and fails closed on tampered responses', async () => {
    const mock = makeMockHttpStore();
    const stores = createHttpManagedSessionStores({
      baseUrl: 'http://127.0.0.1:4199',
      sessionKey: SESSION_KEY,
      writerId: 'writer-http-test',
      writerToken: WRITER_TOKEN,
      fetchFn: mock.fetchFn,
    });
    const journal = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    const definitionRef = await stores.resourceStore.publish(
      'managed-definition',
      Buffer.from(JSON.stringify({ v: 1 }), 'utf8'),
    );
    const rootSnapshotRef = await stores.resourceStore.publish(
      'managed-snapshot',
      Buffer.from(JSON.stringify({ v: 1 }), 'utf8'),
    );

    const authority = await LocalManagedSessionAuthority.open({
      journal,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: '0.29.2',
      resources: stores.resourceStore,
      recentDeltaCache: new ManagedRecentDeltaCache(0),
      maxOrdinaryTransactions: 4,
      create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
    });
    const activation = await authority.installActivation({
      activationId: 'act-http',
      workerId: 'writer-http-test',
      leaseDurationMs: 60_000,
    });

    // Commit >70 settled message.delta events so revisionAnchors records anchors past rev 64
    const turnId = 'turn-http-1';
    const inputRef = await stores.resourceStore.publish(
      'managed-input',
      Buffer.from(JSON.stringify({ text: 'hi' }), 'utf8'),
    );
    const admissionRef = await stores.resourceStore.publish(
      'managed-admission',
      Buffer.from(JSON.stringify({ promptId: turnId }), 'utf8'),
    );
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: turnId,
        sessionKey: SESSION_KEY,
        contentDigest: sha256Text(turnId),
      },
      {
        inputId: turnId,
        turnId,
        source: 'hosted-harness',
        contentRef: inputRef,
        admissionRef,
        deadline: null,
        wakeReason: 'input',
      },
    );

    for (let i = 0; i < 75; i++) {
      const cid = `http_delta_${i}`;
      await authority.appendExecutionEvent(
        {
          operation: 'assistantDelta',
          commandId: cid,
          sessionKey: SESSION_KEY,
          contentDigest: sha256Text(cid),
        },
        (sequence) => ({
          v: MANAGED_SESSION_FORMAT_VERSION,
          sequence,
          eventId: cid,
          sessionKey: SESSION_KEY,
          kind: 'message.delta',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: activation.activationId,
            activationId: activation.activationId,
            epoch: activation.epoch,
          },
          payload: {
            messageId: 'msg-http-1',
            turnId,
            role: 'assistant',
            text: `chunk-${i}`,
          },
        }),
        { class: 'harness', activation },
      );
    }

    const resultRef = await stores.resourceStore.publish(
      'managed-turn-result',
      Buffer.from(
        JSON.stringify({
          uuid: randomUUID(),
          parentUuid: null,
          sessionId: SESSION_KEY.sessionId,
          timestamp: new Date().toISOString(),
          type: 'system',
          subtype: 'turn_result',
          cwd: '/workspace',
          version: '0.29.2',
          systemPayload: {
            promptId: turnId,
            state: 'completed',
            stopReason: 'end_turn',
            endedAt: Date.now(),
          },
        }),
        'utf8',
      ),
    );
    await authority.appendExecutionEvent(
      {
        operation: 'settleTurn',
        commandId: `settle_${turnId}`,
        sessionKey: SESSION_KEY,
        contentDigest: sha256Text(`settle_${turnId}`),
      },
      (sequence) => ({
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence,
        eventId: `turn:${turnId}`,
        sessionKey: SESSION_KEY,
        kind: 'turn.settled',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: activation.activationId,
          activationId: activation.activationId,
          epoch: activation.epoch,
        },
        payload: {
          turnId,
          outcome: 'completed',
          stopReason: 'end_turn',
          resultRef,
          usageRef: null,
          pendingOwnersRef: null,
        },
      }),
      { class: 'harness', activation },
    );

    // Deltas were evicted from eventsInSequenceRange
    expect(
      authority
        .eventsInSequenceRange(1, authority.committedSequence)
        .filter((e) => e.kind === 'message.delta'),
    ).toHaveLength(0);

    // Reading late evicted delta range (seq 71..75) seeks using sparse anchor (afterRevision > 0)
    mock.transactionQueryRevisions.length = 0;
    const lateSlice = await authority.readCommittedEvents({
      afterSequence: 70,
      limit: 5,
    });
    expect(lateSlice.map((e) => e.sequence)).toEqual([71, 72, 73, 74, 75]);
    expect(mock.transactionQueryRevisions[0]).toBeGreaterThan(0);

    // Retry evicted settled delta over HTTP Store -> 409 managed_session_idempotency_conflict
    // -> GET /transactions:lookup -> replayed: true without fencing or extra /restore probe!
    mock.lookupCalls.length = 0;
    const restoresBeforeReplay = mock.getRestoreCalls();
    const deltaReplay = await authority.appendExecutionEvent(
      {
        operation: 'assistantDelta',
        commandId: 'http_delta_0',
        sessionKey: SESSION_KEY,
        contentDigest: sha256Text('http_delta_0'),
      },
      (sequence) => ({
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence,
        eventId: 'http_delta_0',
        sessionKey: SESSION_KEY,
        kind: 'message.delta',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: activation.activationId,
          activationId: activation.activationId,
          epoch: activation.epoch,
        },
        payload: {
          messageId: 'msg-http-1',
          turnId,
          role: 'assistant',
          text: 'chunk-0',
        },
      }),
      { class: 'harness', activation },
    );
    expect(deltaReplay.replayed).toBe(true);
    expect(deltaReplay.commandId).toBe('http_delta_0');
    expect(mock.lookupCalls).toEqual([
      { operation: 'assistantDelta', commandId: 'http_delta_0' },
    ]);
    expect(mock.getRestoreCalls()).toBe(restoresBeforeReplay);
    expect(authority.writesStopped).toBe(false);

    // Retry evicted command with DIFFERENT contentDigest -> conflict without fencing
    await expect(
      authority.appendExecutionEvent(
        {
          operation: 'assistantDelta',
          commandId: 'http_delta_0',
          sessionKey: SESSION_KEY,
          contentDigest: sha256Text('tampered-different-digest'),
        },
        (sequence) => ({
          v: MANAGED_SESSION_FORMAT_VERSION,
          sequence,
          eventId: `different-event-${sequence}`,
          sessionKey: SESSION_KEY,
          kind: 'message.delta',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: activation.activationId,
            activationId: activation.activationId,
            epoch: activation.epoch,
          },
          payload: {
            messageId: 'msg-http-1',
            turnId,
            role: 'assistant',
            text: 'different',
          },
        }),
        { class: 'harness', activation },
      ),
    ).rejects.toThrow(ManagedSessionConflictError);
    expect(authority.writesStopped).toBe(false);

    // Fail closed on tampered /transactions response
    mock.tamperNextRead();
    await expect(
      authority.readCommittedEvents({ afterSequence: 0, limit: 10 }),
    ).rejects.toThrow(ManagedSessionRecordError);

    // Fail closed on tampered /transactions:lookup response
    mock.tamperNextLookupCall();
    await expect(
      journal.lookupTransaction!('assistantDelta', 'http_delta_0'),
    ).rejects.toThrow(ManagedSessionRecordError);

    // Fail closed on cross-workspace /transactions:lookup response even with matching digest
    mock.spoofNextLookupScope();
    await expect(
      journal.lookupTransaction!('assistantDelta', 'http_delta_0'),
    ).rejects.toThrow(ManagedSessionRecordError);

    await stores.close();
  });
});
