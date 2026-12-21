/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHttpManagedSessionStores } from './http-managed-session-store.js';
import {
  MANAGED_MESSAGE_CHUNKS_KIND,
  MANAGED_MESSAGE_KIND,
  publishManagedMessageBody,
  readManagedMessageBody,
} from './managed-message-chunks.js';
import {
  MANAGED_SESSION_COMMIT_SUBTYPE,
  MANAGED_SESSION_EVENT_SUBTYPE,
  MANAGED_SESSION_FORMAT_VERSION,
} from './managed-session-records.js';

const SESSION_KEY = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId: 'session-external-msg-1',
} as const;
const WRITER_TOKEN = 'w'.repeat(40);

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

describe('HttpManagedSessionResourceStore direct external managed-message publish', () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it('externalizes oversized managed-message bodies directly when writer grant advertises sessionResourceObjects', async () => {
    const allocations = new Map<
      string,
      {
        kind: string;
        schemaVersion: number;
        byteLength: number;
        digest: string;
        bytes?: Buffer;
        finalized: boolean;
      }
    >();
    const routes: string[] = [];
    const committedResources: Array<Record<string, unknown>> = [];
    let batchReadCalls = 0;

    server = createServer(async (req, res) => {
      const body = await readBody(req);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      routes.push(`${req.method} ${url.pathname}`);

      const json = (status: number, payload: unknown) => {
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(payload));
      };

      if (url.pathname.endsWith('/writers:acquire')) {
        json(200, {
          writerGeneration: 1,
          leaseUntil: Date.now() + 60_000,
          journalRevision: 1,
          committedSequence: 0,
          lastCommitDigest: 'a'.repeat(64),
          activationEpoch: 0,
          sessionResourceObjects: true,
        });
        return;
      }
      if (url.pathname.endsWith('/writers:seal')) {
        json(200, { writerGeneration: 1, state: 'SEALED', replayed: false });
        return;
      }
      if (url.pathname.endsWith('/resources:allocate')) {
        const parsed = JSON.parse(body.toString('utf8')) as {
          resourceId: string;
          kind: string;
          schemaVersion: number;
          byteLength: number;
          digest: string;
        };
        allocations.set(parsed.resourceId, {
          kind: parsed.kind,
          schemaVersion: parsed.schemaVersion,
          byteLength: parsed.byteLength,
          digest: parsed.digest,
          finalized: false,
        });
        json(200, {
          resourceId: parsed.resourceId,
          objectKey: `oss/${parsed.resourceId}`,
          byteLength: parsed.byteLength,
          digest: parsed.digest,
        });
        return;
      }
      if (
        url.pathname.includes('/resources/') &&
        url.pathname.endsWith(':upload')
      ) {
        const id = decodeURIComponent(
          url.pathname.slice(
            url.pathname.indexOf('/resources/') + '/resources/'.length,
            -':upload'.length,
          ),
        );
        const entry = allocations.get(id)!;
        const parsed = JSON.parse(body.toString('utf8')) as {
          bytesBase64: string;
        };
        entry.bytes = Buffer.from(parsed.bytesBase64, 'base64');
        json(200, { resourceId: id });
        return;
      }
      if (
        url.pathname.includes('/resources/') &&
        url.pathname.endsWith(':finalize')
      ) {
        const id = decodeURIComponent(
          url.pathname.slice(
            url.pathname.indexOf('/resources/') + '/resources/'.length,
            -':finalize'.length,
          ),
        );
        const entry = allocations.get(id)!;
        expect(entry.bytes?.byteLength).toBe(entry.byteLength);
        expect(createHash('sha256').update(entry.bytes!).digest('hex')).toBe(
          entry.digest,
        );
        entry.finalized = true;
        json(200, { resourceId: id, state: 'PUBLISHED' });
        return;
      }
      if (url.pathname.endsWith('/transactions:commit')) {
        const parsed = JSON.parse(body.toString('utf8')) as {
          transactionId: string;
          commandId: string;
          operation: string;
          firstSequence: number;
          lastSequence: number;
          commitDigest: string;
          resources: Array<Record<string, unknown>>;
        };
        committedResources.push(...parsed.resources);
        json(200, {
          journalRevision: 2,
          transactionId: parsed.transactionId,
          commandId: parsed.commandId,
          operation: parsed.operation,
          firstSequence: parsed.firstSequence,
          lastSequence: parsed.lastSequence,
          committedSequence: parsed.lastSequence,
          commitDigest: parsed.commitDigest,
          replayed: false,
        });
        return;
      }
      if (url.pathname.endsWith('/resources:read-batch')) {
        batchReadCalls++;
        json(409, { code: 'managed_session_message_read_batch_unsupported' });
        return;
      }
      if (req.method === 'GET' && url.pathname.includes('/resources/')) {
        const id = decodeURIComponent(
          url.pathname.slice(
            url.pathname.indexOf('/resources/') + '/resources/'.length,
          ),
        );
        const entry = allocations.get(id)!;
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'no-store',
          'Content-Length': String(entry.byteLength),
          'X-Qwen-Resource-Kind': entry.kind,
          'X-Qwen-Resource-Schema-Version': String(entry.schemaVersion),
          'X-Qwen-Resource-Digest': entry.digest,
        });
        res.end(entry.bytes);
        return;
      }
      json(404, { code: 'not_found' });
    });

    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;

    const stores = createHttpManagedSessionStores({
      baseUrl: `http://127.0.0.1:${port}`,
      sessionKey: SESSION_KEY,
      writerId: 'harness-external-1',
      writerToken: WRITER_TOKEN,
    });
    expect(stores.resourceStore.supportsExternalObjects).toBe(false);
    const handle = await stores.journalStore.open({ sessionKey: SESSION_KEY });
    try {
      expect(stores.resourceStore.supportsExternalObjects).toBe(true);

      const payload = Buffer.from(
        JSON.stringify({ uuid: 'm-1', text: '大消息'.repeat(30_000) }),
        'utf8',
      );
      const ref = await publishManagedMessageBody(
        stores.resourceStore,
        payload,
      );
      expect(ref.kind).toBe(MANAGED_MESSAGE_KIND);
      expect(ref.byteLength).toBe(payload.byteLength);
      expect(allocations.size).toBe(1);
      expect(allocations.get(ref.resourceId)?.finalized).toBe(true);
      expect(
        routes
          .filter((route) => route.includes('/resources'))
          .map((route) => {
            if (route.endsWith('/resources:allocate')) return 'allocate';
            if (route.endsWith(':upload')) return 'upload';
            if (route.endsWith(':finalize')) return 'finalize';
            return route;
          }),
      ).toEqual(['allocate', 'upload', 'finalize']);

      const event = {
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence: 1,
        eventId: 'message:m-1',
        sessionKey: SESSION_KEY,
        kind: 'message.committed',
        occurredAt: 1000,
        payload: {
          messageId: 'm-1',
          role: 'assistant',
          contentRef: ref,
          parentMessageId: null,
        },
      };
      const eventRecord = {
        uuid: 'e-1',
        parentUuid: 'h-1',
        sessionId: SESSION_KEY.sessionId,
        timestamp: '2026-12-20T00:00:00.000Z',
        type: 'system',
        subtype: MANAGED_SESSION_EVENT_SUBTYPE,
        cwd: '/workspace',
        version: '0.0.0',
        managedSession: event,
      };
      const eventsDigest = createHash('sha256')
        .update(`${JSON.stringify(event)}\n`, 'utf8')
        .digest('hex');
      const marker = {
        transactionId: 'tx-1',
        operation: 'commitMessage',
        commandId: 'cmd-1',
        contentDigest: ref.digest,
        firstSequence: 1,
        lastSequence: 1,
        eventCount: 1,
        eventsDigest,
        previousCommitDigest: 'a'.repeat(64),
      };
      const commitRecord = {
        uuid: 'c-1',
        parentUuid: 'e-1',
        sessionId: SESSION_KEY.sessionId,
        timestamp: '2026-12-20T00:00:00.000Z',
        type: 'system',
        subtype: MANAGED_SESSION_COMMIT_SUBTYPE,
        cwd: '/workspace',
        version: '0.0.0',
        managedSession: marker,
      };
      await handle.appendTransaction([eventRecord, commitRecord]);
      expect(committedResources).toEqual([
        {
          resourceId: ref.resourceId,
          kind: MANAGED_MESSAGE_KIND,
          schemaVersion: 1,
          byteLength: payload.byteLength,
          digest: ref.digest,
        },
      ]);

      // Cold reader with no staged bytes fetches via GET /resources/{id}, not read-batch.
      const readerStores = createHttpManagedSessionStores({
        baseUrl: `http://127.0.0.1:${port}`,
        sessionKey: SESSION_KEY,
        writerId: 'harness-external-1',
        writerToken: WRITER_TOKEN,
      });
      await readerStores.journalStore.open({ sessionKey: SESSION_KEY });
      try {
        const [fromBatchHelper] = await readerStores.resourceStore
          .readMessageBodies!([ref]);
        expect(fromBatchHelper!.equals(payload)).toBe(true);
        const fromDirectHelper = await readManagedMessageBody(
          (r) => readerStores.resourceStore.read(r),
          ref,
        );
        expect(fromDirectHelper.equals(payload)).toBe(true);
        expect(batchReadCalls).toBe(0);
      } finally {
        await readerStores.close();
      }
    } finally {
      await stores.close();
    }
  });

  it('chunks oversized messages when grant does not advertise sessionResourceObjects and tracks renewal changes', async () => {
    let advertiseExternal = false;
    let allocateCalls = 0;

    server = createServer(async (req, res) => {
      await readBody(req);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(payload));
      };

      if (url.pathname.endsWith('/writers:acquire')) {
        json(200, {
          writerGeneration: 1,
          leaseUntil: Date.now() + 2_000,
          journalRevision: 0,
          committedSequence: 0,
          lastCommitDigest: null,
          activationEpoch: 0,
          sessionResourceObjects: advertiseExternal,
        });
        return;
      }
      if (url.pathname.endsWith('/writers:renew')) {
        json(200, {
          writerGeneration: 1,
          leaseUntil: Date.now() + 60_000,
          journalRevision: 0,
          committedSequence: 0,
          lastCommitDigest: null,
          activationEpoch: 0,
          sessionResourceObjects: advertiseExternal,
        });
        return;
      }
      if (url.pathname.endsWith('/resources:allocate')) {
        allocateCalls++;
        json(501, { code: 'managed_session_oss_disabled' });
        return;
      }
      if (url.pathname.endsWith('/writers:seal')) {
        json(200, { writerGeneration: 1, state: 'SEALED', replayed: false });
        return;
      }
      json(404, { code: 'not_found' });
    });

    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;

    const stores = createHttpManagedSessionStores({
      baseUrl: `http://127.0.0.1:${port}`,
      sessionKey: SESSION_KEY,
      writerId: 'harness-chunk-1',
      writerToken: WRITER_TOKEN,
      leaseDurationMs: 2_000,
    });
    await stores.journalStore.open({ sessionKey: SESSION_KEY });
    try {
      expect(stores.resourceStore.supportsExternalObjects).toBe(false);
      const payload = Buffer.alloc(128 * 1024, 0x78);
      const ref = await publishManagedMessageBody(
        stores.resourceStore,
        payload,
      );
      expect(ref.kind).toBe(MANAGED_MESSAGE_CHUNKS_KIND);
      expect(allocateCalls).toBe(0);

      // Wait for scheduled renewal to flip the advertised capability to true.
      advertiseExternal = true;
      const deadline = Date.now() + 5_000;
      while (
        !stores.resourceStore.supportsExternalObjects &&
        Date.now() < deadline
      ) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      expect(stores.resourceStore.supportsExternalObjects).toBe(true);

      // Flip capability back to false and verify the next renewal degrades to chunking.
      advertiseExternal = false;
      const downgradeDeadline = Date.now() + 5_000;
      while (
        stores.resourceStore.supportsExternalObjects &&
        Date.now() < downgradeDeadline
      ) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      expect(stores.resourceStore.supportsExternalObjects).toBe(false);
      const downgradedRef = await publishManagedMessageBody(
        stores.resourceStore,
        payload,
      );
      expect(downgradedRef.kind).toBe(MANAGED_MESSAGE_CHUNKS_KIND);
      expect(allocateCalls).toBe(0);
    } finally {
      await stores.close();
    }
  });
});
