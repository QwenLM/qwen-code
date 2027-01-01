/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

const { warnings } = vi.hoisted(() => ({ warnings: [] as string[] }));

vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: () => ({
      isEnabled: () => false,
      debug: () => undefined,
      info: () => undefined,
      warn: (message: unknown) => warnings.push(String(message)),
      error: () => undefined,
    }),
  };
});

import {
  ManagedSessionStoreHttpError,
  createHttpManagedSessionStores,
  type HttpManagedSessionStoreOptions,
} from './http-managed-session-store.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import {
  MANAGED_SESSION_FORMAT_VERSION,
  type ManagedSessionKey,
} from './managed-session-records.js';
import { managedSessionCommandKey } from './managed-session-storage.js';
import { authorityFingerprint } from './managed-recovery-image.test-helper.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-image',
  workspaceId: 'workspace-image',
  sessionId: '550e8400-e29b-41d4-a716-446655440088',
};
const WRITER_TOKEN = 't'.repeat(40);

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface StoredImage {
  descriptor: Record<string, unknown>;
  bytes: Buffer;
}

/** A Store that keeps transactions, resources and recovery images. */
function makeStore(options: { readonly images: boolean }) {
  const txs: Array<Record<string, unknown>> = [];
  const commands = new Set<string>();
  const resources = new Map<
    string,
    { kind: string; schemaVersion: number; bytes: Buffer; digest: string }
  >();
  const images: StoredImage[] = [];
  const transactionReads: number[] = [];
  const published: Array<Record<string, unknown>> = [];
  let writerGeneration = 0;
  let committedSequence = 0;
  let lastCommitDigest: string | null = null;
  let activationEpoch = 0;
  let latestCheckpointResourceId: string | null = null;
  let imageReadFailure: { status: number; code: string } | undefined;
  let publishStall: 'before-commit' | 'after-commit' | undefined;
  const arrivals: Array<{ route: string; at: number }> = [];

  // Answers only by failing once the client gives up on the request.
  const withheld = (signal: AbortSignal) =>
    new Promise<Response>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      }),
    );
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

  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    const route = url.pathname.split(`/sessions/${SESSION_KEY.sessionId}`)[1]!;
    arrivals.push({ route, at: performance.now() });
    if (route === '/writers:acquire' || route === '/writers:renew') {
      if (route === '/writers:acquire') writerGeneration++;
      return json(200, {
        writerId: body['writerId'],
        leaseUntil: Date.now() + 60_000,
        recoveryImages: options.images,
        ...head(),
      });
    }
    if (route === '/writers:seal') {
      return json(200, { writerGeneration, state: 'SEALED' });
    }
    if (route === '/restore') {
      const newest = options.images
        ? images
            .filter(
              (image) =>
                (image.descriptor['coveredJournalRevision'] as number) <=
                txs.length,
            )
            .at(-1)
        : undefined;
      return json(200, {
        ...head(),
        latestCheckpointResourceId,
        compactedThroughRevision: 0,
        state: 'ACTIVE',
        recoveryStatus: 'READY',
        recoveryDetailCode: null,
        ...(url.searchParams.get('includeRecoveryImage') === 'true' && newest
          ? { recoveryImage: newest.descriptor }
          : {}),
      });
    }
    if (
      route === '/transactions:commit' ||
      route === '/transactions:commit-v2'
    ) {
      for (const resource of (body['resources'] ?? []) as Array<
        Record<string, unknown>
      >) {
        if (typeof resource['bytesBase64'] === 'string')
          resources.set(String(resource['resourceId']), {
            kind: String(resource['kind']),
            schemaVersion: Number(resource['schemaVersion']),
            bytes: Buffer.from(resource['bytesBase64'], 'base64'),
            digest: String(resource['digest']),
          });
      }
      const command = managedSessionCommandKey(
        String(body['operation']),
        String(body['commandId']),
      );
      expect(commands.has(command)).toBe(false);
      commands.add(command);
      const bytes = Buffer.from(String(body['recordBytesBase64']), 'base64');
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
        byteLength: bytes.byteLength,
        recordDigest: body['recordDigest'],
        activationEpoch: body['activationEpoch'],
        latestCheckpointResourceId: body['latestCheckpointResourceId'] ?? null,
      };
      txs.push(row);
      committedSequence = row.lastSequence as number;
      lastCommitDigest = row.commitDigest as string | null;
      activationEpoch = row.activationEpoch as number;
      latestCheckpointResourceId =
        (row.latestCheckpointResourceId as string | null) ??
        latestCheckpointResourceId;
      return json(200, {
        ...row,
        committedSequence,
        replayed: false,
      });
    }
    if (route === '/transactions') {
      const after = Number(url.searchParams.get('afterRevision'));
      transactionReads.push(after);
      const page = txs.slice(
        after,
        after + Number(url.searchParams.get('limit')),
      );
      const next = after + page.length;
      return json(200, {
        transactions: page,
        nextRevision: next,
        hasMore: next < txs.length,
      });
    }
    if (route === '/recovery-images:publish') {
      if (publishStall === 'before-commit') return withheld(init!.signal!);
      published.push(body);
      const bytes = Buffer.from(String(body['bytesBase64']), 'base64');
      if (
        body['writerGeneration'] !== writerGeneration ||
        body['expectedJournalRevision'] !== txs.length ||
        body['expectedCommittedSequence'] !== committedSequence ||
        body['expectedLastCommitDigest'] !== lastCommitDigest ||
        body['expectedActivationEpoch'] !== activationEpoch ||
        body['expectedLatestCheckpointResourceId'] !==
          latestCheckpointResourceId ||
        body['byteLength'] !== bytes.byteLength ||
        body['sha256'] !== sha256(bytes)
      )
        return json(409, {
          error: { code: 'managed_session_head_conflict', message: 'head' },
        });
      images.push({
        bytes,
        descriptor: {
          imageId: body['imageId'],
          format: body['format'],
          schemaVersion: body['schemaVersion'],
          coveredJournalRevision: body['expectedJournalRevision'],
          committedSequence: body['expectedCommittedSequence'],
          lastCommitDigest: body['expectedLastCommitDigest'],
          activationEpoch: body['expectedActivationEpoch'],
          latestCheckpointResourceId:
            body['expectedLatestCheckpointResourceId'],
          byteLength: body['byteLength'],
          sha256: body['sha256'],
        },
      });
      if (publishStall === 'after-commit') return withheld(init!.signal!);
      return json(200, { ...images.at(-1)!.descriptor, replayed: false });
    }
    if (route.startsWith('/recovery-images/')) {
      if (imageReadFailure !== undefined) {
        return json(imageReadFailure.status, {
          error: { code: imageReadFailure.code, message: 'refused' },
        });
      }
      const id = decodeURIComponent(route.slice('/recovery-images/'.length));
      const image = images.find((entry) => entry.descriptor['imageId'] === id);
      if (!image) {
        return json(404, {
          error: {
            code: 'managed_session_recovery_image_not_found',
            message: 'missing',
          },
        });
      }
      return new Response(new Uint8Array(image.bytes), {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store',
        },
      });
    }
    if (route.startsWith('/resources/')) {
      const id = decodeURIComponent(route.slice('/resources/'.length));
      const resource = resources.get(id)!;
      return new Response(new Uint8Array(resource.bytes), {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store',
          'x-qwen-resource-kind': resource.kind,
          'x-qwen-resource-schema-version': String(resource.schemaVersion),
          'x-qwen-resource-digest': resource.digest,
        },
      });
    }
    throw new Error(`unhandled route ${method} ${route}`);
  };
  return {
    fetchFn,
    txs,
    images,
    published,
    transactionReads,
    failImageRead(failure?: { status: number; code: string }) {
      imageReadFailure = failure;
    },
    /** Leaves publication unanswered, before or after it commits. */
    stallPublish(when?: 'before-commit' | 'after-commit') {
      publishStall = when;
    },
    /** Milliseconds from the last publication's arrival to the last seal's. */
    sealDelayAfterPublish(): number {
      const last = (route: string) =>
        arrivals.filter((arrival) => arrival.route === route).at(-1)!.at;
      return last('/writers:seal') - last('/recovery-images:publish');
    },
  };
}

type Store = ReturnType<typeof makeStore>;

async function openSession(
  store: Store,
  recoveryImages: HttpManagedSessionStoreOptions['recoveryImages'],
  create = false,
  requestTimeoutMs?: number,
) {
  const stores = createHttpManagedSessionStores({
    baseUrl: 'http://127.0.0.1:4199',
    sessionKey: SESSION_KEY,
    writerId: 'writer-image',
    writerToken: WRITER_TOKEN,
    fetchFn: store.fetchFn,
    ...(recoveryImages === undefined ? {} : { recoveryImages }),
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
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
  return { authority, publish };
}

/** Commits Turns with streamed and settled deltas, then seals. */
async function writeTurns(
  session: Awaited<ReturnType<typeof openSession>>,
  prefix: string,
  turns: number,
): Promise<void> {
  const { authority, publish } = session;
  const activation = await authority.installActivation({
    activationId: `act-${prefix}`,
    workerId: 'writer-image',
    leaseDurationMs: 60_000,
  });
  const subject = {
    type: 'activation' as const,
    scopeId: activation.activationId,
    activationId: activation.activationId,
    epoch: activation.epoch,
  };
  const event = (
    commandId: string,
    eventId: string,
    kind: 'message.delta' | 'turn.settled',
    payload: Record<string, unknown>,
  ) =>
    authority.appendExecutionEvent(
      {
        operation: kind === 'message.delta' ? 'assistantDelta' : 'settleTurn',
        commandId,
        sessionKey: SESSION_KEY,
        contentDigest: sha256(commandId),
      },
      (sequence) => ({
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence,
        eventId,
        sessionKey: SESSION_KEY,
        kind,
        occurredAt: 1_000 + sequence,
        subject,
        payload: payload as never,
      }),
      { class: 'harness', activation },
    );
  for (let index = 0; index < turns; index++) {
    const turnId = `${prefix}-${index}`;
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: turnId,
        sessionKey: SESSION_KEY,
        contentDigest: sha256(turnId),
      },
      {
        inputId: turnId,
        turnId,
        source: 'hosted-harness',
        contentRef: await publish('managed-input', { text: turnId }),
        admissionRef: await publish('managed-admission', { promptId: turnId }),
        deadline: null,
        wakeReason: 'input',
      },
    );
    await event(`delta-${turnId}`, `delta-${turnId}`, 'message.delta', {
      messageId: `msg-${turnId}`,
      turnId,
      role: 'assistant',
      text: turnId,
    });
    // The last Turn stays unsettled, so its delta crosses the image.
    if (index === turns - 1) continue;
    await event(`settle-${turnId}`, `turn:${turnId}`, 'turn.settled', {
      turnId,
      outcome: 'completed',
      stopReason: 'end_turn',
      resultRef: await publish('managed-turn-result', {
        uuid: `result-${turnId}`,
        parentUuid: null,
        sessionId: SESSION_KEY.sessionId,
        timestamp: new Date(0).toISOString(),
        type: 'system',
        subtype: 'turn_result',
        cwd: '/workspace',
        version: '0.29.2',
        systemPayload: {
          promptId: turnId,
          state: 'completed',
          stopReason: 'end_turn',
          endedAt: 0,
        },
      }),
      usageRef: null,
      pendingOwnersRef: null,
    });
  }
  await authority.close();
}

async function fullReplayFingerprint(store: Store): Promise<unknown> {
  const { authority } = await openSession(store, undefined);
  return authorityFingerprint(authority);
}

describe('HTTP Managed Session store recovery images', () => {
  it('publishes an image at seal and restores the full replay state from it and the tail', async () => {
    const store = makeStore({ images: true });
    await writeTurns(await openSession(store, 'read', true), 'a', 30);
    expect(store.images).toHaveLength(1);
    const first = store.images[0]!.descriptor;
    expect(first['coveredJournalRevision']).toBe(store.txs.length);

    // A short session adds a tail without publishing another image.
    await writeTurns(await openSession(store, 'read'), 'b', 3);
    expect(store.images).toHaveLength(1);

    const expected = await fullReplayFingerprint(store);
    store.transactionReads.length = 0;
    const restored = await openSession(store, 'read');
    expect(store.transactionReads).toEqual([first['coveredJournalRevision']]);
    expect(authorityFingerprint(restored.authority)).toEqual(expected);

    // The next image continues the restored one and the new transactions.
    await writeTurns(restored, 'c', 30);
    expect(store.images).toHaveLength(2);
    const again = await fullReplayFingerprint(store);
    store.transactionReads.length = 0;
    const second = await openSession(store, 'read');
    expect(store.transactionReads).toEqual([]);
    expect(authorityFingerprint(second.authority)).toEqual(again);
    // The tracked image also matches a full replay record for record.
    await openSession(store, 'shadow');
    expect(warnings).toEqual([]);
  });

  it('publishes the same image after a writer folded its older transactions', async () => {
    const store = makeStore({ images: true });
    // Three transactions per Turn cross the fold at 1,024 of them.
    await writeTurns(await openSession(store, 'read', true), 'a', 400);
    expect(store.images).toHaveLength(1);
    await openSession(store, 'shadow');
    expect(warnings).toEqual([]);
    const expected = await fullReplayFingerprint(store);
    const restored = await openSession(store, 'read');
    expect(authorityFingerprint(restored.authority)).toEqual(expected);
  });

  it('compares the image with a full replay in shadow mode and keeps the full replay', async () => {
    const store = makeStore({ images: true });
    await writeTurns(await openSession(store, 'shadow', true), 'a', 30);
    await writeTurns(await openSession(store, 'shadow'), 'b', 2);
    const expected = await fullReplayFingerprint(store);
    warnings.length = 0;
    const matching = await openSession(store, 'shadow');
    expect(authorityFingerprint(matching.authority)).toEqual(expected);
    expect(warnings).toEqual([]);

    // An image whose digest matches but whose content is wrong is caught.
    const image = store.images[0]!;
    const body = JSON.parse(image.bytes.toString('utf8'));
    body.events.splice(3, 1);
    image.bytes = Buffer.from(JSON.stringify(body));
    image.descriptor['byteLength'] = image.bytes.byteLength;
    image.descriptor['sha256'] = sha256(image.bytes);
    const mismatched = await openSession(store, 'shadow');
    expect(authorityFingerprint(mismatched.authority)).toEqual(expected);
    expect(warnings).toEqual([
      expect.stringContaining('recovery_image_shadow_mismatch'),
    ]);
    expect(warnings[0]).toContain('field=events');
    warnings.length = 0;
  });

  it('falls back to a full replay of the same head when the image is rejected', async () => {
    const store = makeStore({ images: true });
    await writeTurns(await openSession(store, 'read', true), 'a', 30);
    const expected = await fullReplayFingerprint(store);
    warnings.length = 0;
    store.images[0]!.bytes[10] ^= 1;
    store.transactionReads.length = 0;
    const restored = await openSession(store, 'read');
    expect(store.transactionReads[0]).toBe(0);
    expect(authorityFingerprint(restored.authority)).toEqual(expected);
    expect(warnings).toEqual([
      expect.stringContaining('recovery_image_rejected'),
    ]);
    warnings.length = 0;

    // A rejected image does not count as coverage, so the next seal replaces it
    // even before 64 new transactions accumulate.
    await writeTurns(restored, 'b', 2);
    expect(store.images).toHaveLength(2);
    expect(store.images.at(-1)!.descriptor['coveredJournalRevision']).toBe(
      store.txs.length,
    );

    // A valid image whose tail does not chain to its lastCommitDigest is also
    // rejected in favor of a full replay of the frozen head.
    await writeTurns(await openSession(store, 'read'), 'c', 2);
    const afterTail = await fullReplayFingerprint(store);
    const unchained = store.images.at(-1)!;
    const body = JSON.parse(unchained.bytes.toString('utf8'));
    body.lastCommitDigest = 'f'.repeat(64);
    unchained.bytes = Buffer.from(JSON.stringify(body));
    unchained.descriptor['lastCommitDigest'] = body.lastCommitDigest;
    unchained.descriptor['byteLength'] = unchained.bytes.byteLength;
    unchained.descriptor['sha256'] = sha256(unchained.bytes);
    warnings.length = 0;
    store.transactionReads.length = 0;
    const replayed = await openSession(store, 'read');
    expect(store.transactionReads).toContain(0);
    expect(authorityFingerprint(replayed.authority)).toEqual(afterTail);
    expect(warnings).toEqual([
      expect.stringContaining('recovery image transaction chain'),
    ]);
    warnings.length = 0;
  });

  it('propagates writer-fence refusals on image reads while falling back on 404', async () => {
    const store = makeStore({ images: true });
    await writeTurns(await openSession(store, 'read', true), 'a', 30);
    const expected = await fullReplayFingerprint(store);

    warnings.length = 0;
    store.transactionReads.length = 0;
    store.failImageRead({
      status: 409,
      code: 'managed_session_writer_conflict',
    });
    await expect(openSession(store, 'read')).rejects.toBeInstanceOf(
      ManagedSessionStoreHttpError,
    );
    expect(store.transactionReads).toEqual([]);
    expect(warnings).toEqual([]);

    store.failImageRead({
      status: 404,
      code: 'managed_session_recovery_image_not_found',
    });
    const restored = await openSession(store, 'read');
    expect(store.transactionReads[0]).toBe(0);
    expect(authorityFingerprint(restored.authority)).toEqual(expected);
    expect(warnings).toEqual([
      expect.stringContaining('recovery_image_rejected'),
    ]);
    warnings.length = 0;
  });

  it('seals without waiting out a publication the Store never answers', async () => {
    const store = makeStore({ images: true });
    await writeTurns(await openSession(store, 'read', true), 'a', 30);
    const older = store.images[0]!.descriptor;

    store.stallPublish('before-commit');
    warnings.length = 0;
    const session = await openSession(store, 'read', false, 10_000);
    await writeTurns(session, 'b', 30);
    expect(session.authority.writerSealed).toBe(true);
    expect(store.sealDelayAfterPublish()).toBeLessThan(5_000);
    expect(store.images).toHaveLength(1);
    expect(warnings).toEqual([
      expect.stringContaining('recovery_image_publish_failed'),
    ]);
    warnings.length = 0;

    // The older image and the whole tail since it restore the sealed head.
    store.stallPublish();
    const expected = await fullReplayFingerprint(store);
    store.transactionReads.length = 0;
    const restored = await openSession(store, 'read');
    expect(store.transactionReads[0]).toBe(older['coveredJournalRevision']);
    expect(authorityFingerprint(restored.authority)).toEqual(expected);
  });

  it('seals without waiting out a publication whose reply is lost after it commits', async () => {
    const store = makeStore({ images: true });
    store.stallPublish('after-commit');
    warnings.length = 0;
    const session = await openSession(store, 'read', true, 10_000);
    await writeTurns(session, 'a', 30);
    expect(session.authority.writerSealed).toBe(true);
    expect(store.sealDelayAfterPublish()).toBeLessThan(5_000);
    expect(warnings).toEqual([
      expect.stringContaining('recovery_image_publish_failed'),
    ]);
    warnings.length = 0;

    // The image committed, so it alone restores the sealed head.
    store.stallPublish();
    expect(store.images[0]!.descriptor['coveredJournalRevision']).toBe(
      store.txs.length,
    );
    const expected = await fullReplayFingerprint(store);
    store.transactionReads.length = 0;
    const restored = await openSession(store, 'read');
    expect(store.transactionReads).toEqual([]);
    expect(authorityFingerprint(restored.authority)).toEqual(expected);
  });

  it('publishes nothing to a Store that does not offer recovery images', async () => {
    const store = makeStore({ images: false });
    await writeTurns(await openSession(store, 'read', true), 'a', 30);
    expect(store.published).toEqual([]);
    const expected = await fullReplayFingerprint(store);
    store.transactionReads.length = 0;
    const restored = await openSession(store, 'read');
    expect(store.transactionReads[0]).toBe(0);
    expect(authorityFingerprint(restored.authority)).toEqual(expected);
  });
});
