/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHttpManagedSessionStores } from './http-managed-session-store.js';
import { VerifiedResourceCache } from './http-managed-session-store-resource-cache.js';
import {
  ManagedSessionResourceUnreadableError,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';

const SESSION_KEY = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId: 'session-cache-1',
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

function messageRef(
  id: string,
  text: string,
): { ref: ManagedSessionDurableRef; bytes: Buffer } {
  const bytes = Buffer.from(text, 'utf8');
  return {
    bytes,
    ref: {
      resourceId: id,
      kind: 'managed-message',
      schemaVersion: 1,
      byteLength: bytes.byteLength,
      digest: createHash('sha256').update(bytes).digest('hex'),
    },
  };
}

describe('VerifiedResourceCache', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('holds a small resource in its own exact-size memory, not a shared pool slab', () => {
    const cache = new VerifiedResourceCache();
    const { ref, bytes } = messageRef('res-small', 'a small cached body');
    cache.set(ref, bytes);
    const cached = cache.peek(ref.resourceId)!.bytes;
    expect(cached.equals(bytes)).toBe(true);
    expect(cached.buffer.byteLength).toBe(bytes.byteLength);
    expect(cached.byteOffset).toBe(0);
    expect(cached.buffer).not.toBe(bytes.buffer);
  });

  it.each([
    [undefined, 256],
    ['64', 64],
    ['0', 256],
    ['many', 256],
  ])(
    'with the entry limit set to %s, keeps the %i most recently used resources',
    async (value, limit) => {
      vi.stubEnv('QWEN_HOSTED_HARNESS_RESOURCE_CACHE_ENTRIES', value);
      vi.resetModules();
      const { VerifiedResourceCache: Cache } = await import(
        './http-managed-session-store-resource-cache.js'
      );
      const cache = new Cache();
      const add = (index: number) => {
        const { ref, bytes } = messageRef(`res-${index}`, `body ${index}`);
        cache.set(ref, bytes);
      };
      for (let index = 0; index < limit; index++) add(index);
      expect(cache.get('res-0')).toBeDefined();
      add(limit);
      expect(cache.peek('res-0')).toBeDefined();
      expect(cache.peek('res-1')).toBeUndefined();
      expect(cache.peek('res-2')).toBeDefined();
      expect(cache.peek(`res-${limit}`)).toBeDefined();
    },
  );

  it('keeps most of a history that is longer than the cache', () => {
    const cache = new VerifiedResourceCache();
    const history = Array.from({ length: 300 }, (_, index) =>
      messageRef(`message-${index}`, `body ${index}`),
    );
    // A Turn reads its history in order, one batch at a time.
    const readBack = () => {
      let count = 0;
      for (let start = 0; start < history.length; start += 32) {
        const missing = history
          .slice(start, start + 32)
          .filter(({ ref }) => !cache.get(ref.resourceId));
        for (const { ref, bytes } of missing) cache.setReadBack(ref, bytes);
        count += missing.length;
      }
      return count;
    };
    // Resources of other kinds make room for the messages.
    for (let index = 0; index < 256; index++) {
      const { ref, bytes } = messageRef(`input-${index}`, 'input');
      cache.set({ ...ref, kind: 'managed-tool-input' }, bytes);
    }
    expect(readBack()).toBe(300);
    expect(readBack()).toBe(44);
    expect(readBack()).toBe(44);

    // A newly committed message still replaces the oldest entry.
    const { ref, bytes } = messageRef('message-new', 'new');
    cache.set(ref, bytes);
    expect(cache.peek('message-new')).toBeDefined();
    expect(cache.peek('message-0')).toBeUndefined();
  });
});

describe('HttpManagedSessionResourceStore.readMessageBodies cache', () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it('serves cached message bodies without HTTP round-trips and batch-fetches only uncached refs', async () => {
    const m1 = messageRef('res-msg-1', 'first message');
    const m2 = messageRef('res-msg-2', 'second message');
    const m3 = messageRef('res-msg-3', 'third message');
    const m4 = messageRef('res-msg-4', 'fourth message');
    const byId = new Map([
      [m1.ref.resourceId, m1],
      [m2.ref.resourceId, m2],
      [m3.ref.resourceId, m3],
      [m4.ref.resourceId, m4],
    ]);

    const batchRequests: string[][] = [];
    let singleReadCount = 0;

    server = createServer(async (req, res) => {
      const body = await readBody(req);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.endsWith('/writers:acquire')) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(
          JSON.stringify({
            writerGeneration: 1,
            leaseUntil: Date.now() + 60_000,
            journalRevision: 0,
            committedSequence: 0,
            lastCommitDigest: null,
            activationEpoch: 0,
          }),
        );
        return;
      }
      if (url.pathname.endsWith('/writers:seal')) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ sealed: true }));
        return;
      }
      if (url.pathname.endsWith('/resources:read-batch')) {
        const parsed = JSON.parse(body.toString('utf8')) as {
          resourceIds: string[];
        };
        batchRequests.push(parsed.resourceIds);
        const rows = parsed.resourceIds.map((id) => {
          const item = byId.get(id)!;
          return {
            resourceId: item.ref.resourceId,
            kind: item.ref.kind,
            schemaVersion: item.ref.schemaVersion,
            byteLength: item.ref.byteLength,
            digest: item.ref.digest,
            bytes: item.bytes.toString('base64'),
          };
        });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(rows));
        return;
      }
      singleReadCount += 1;
      const item = byId.get(url.pathname.split('/resources/')[1] ?? '')!;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Qwen-Resource-Kind': item.ref.kind,
        'X-Qwen-Resource-Schema-Version': '1',
        'X-Qwen-Resource-Digest': item.ref.digest,
      });
      res.end(item.bytes);
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const stores = createHttpManagedSessionStores({
      baseUrl,
      sessionKey: SESSION_KEY,
      writerId: 'writer-1',
      writerToken: WRITER_TOKEN,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });

      const first = await stores.resourceStore.readMessageBodies!([
        m1.ref,
        m2.ref,
      ]);
      expect(first.map((b) => b.toString('utf8'))).toEqual([
        'first message',
        'second message',
      ]);
      expect(batchRequests).toEqual([['res-msg-1', 'res-msg-2']]);

      // Mutating the returned Buffer must not corrupt cached bytes.
      first[0]!.fill(0);

      // Full cache hit: zero HTTP calls.
      const second = await stores.resourceStore.readMessageBodies!([
        m1.ref,
        m2.ref,
      ]);
      expect(second.map((b) => b.toString('utf8'))).toEqual([
        'first message',
        'second message',
      ]);
      expect(batchRequests).toHaveLength(1);

      // Partial hit with duplicate uncached ref: fetches only unique uncached refs.
      const third = await stores.resourceStore.readMessageBodies!([
        m1.ref,
        m3.ref,
        m4.ref,
        m3.ref,
      ]);
      expect(third.map((b) => b.toString('utf8'))).toEqual([
        'first message',
        'third message',
        'fourth message',
        'third message',
      ]);
      expect(batchRequests).toEqual([
        ['res-msg-1', 'res-msg-2'],
        ['res-msg-3', 'res-msg-4'],
      ]);
      expect(singleReadCount).toBe(0);

      // A history longer than the 256 cached entries: later Turns read only
      // what did not fit.
      const history = [m1, m2, m3, m4];
      for (let index = 4; index < 300; index++)
        history.push(messageRef(`res-long-${index}`, `long ${index}`));
      for (const message of history) byId.set(message.ref.resourceId, message);
      const readBack = async (length: number) => {
        batchRequests.length = 0;
        singleReadCount = 0;
        for (let start = 0; start < length; start += 32)
          await stores.resourceStore.readMessageBodies!(
            history
              .slice(start, Math.min(start + 32, length))
              .map(({ ref }) => ref),
          );
        return [batchRequests.flat().length, singleReadCount];
      };
      expect(await readBack(257)).toEqual([252, 1]);
      // One message too many: it is read on its own.
      expect(await readBack(257)).toEqual([0, 1]);
      expect(await readBack(257)).toEqual([0, 1]);
      expect(await readBack(300)).toEqual([44, 0]);
      expect(await readBack(300)).toEqual([44, 0]);
    } finally {
      await stores.stopLocal();
    }
  });
});

describe('HttpManagedSessionResourceStore committed resource cache', () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it('keeps committed bodies a Turn reads back, but not write-only ones', async () => {
    const published = new Map<string, { kind: string; bytes: Buffer }>();
    const reads: string[] = [];
    server = createServer(async (req, res) => {
      await readBody(req);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const headers = { 'Cache-Control': 'no-store' };
      if (url.pathname.endsWith('/writers:acquire')) {
        res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            writerGeneration: 1,
            leaseUntil: Date.now() + 60_000,
            journalRevision: 0,
            committedSequence: 0,
            lastCommitDigest: null,
            activationEpoch: 0,
          }),
        );
        return;
      }
      const id = url.pathname.split('/resources/')[1] ?? '';
      const resource = published.get(id);
      if (req.method !== 'GET' || resource === undefined) {
        res.writeHead(404, { ...headers, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found' }));
        return;
      }
      reads.push(id);
      res.writeHead(200, {
        ...headers,
        'Content-Type': 'application/octet-stream',
        'X-Qwen-Resource-Kind': resource.kind,
        'X-Qwen-Resource-Schema-Version': '1',
        'X-Qwen-Resource-Digest': createHash('sha256')
          .update(resource.bytes)
          .digest('hex'),
      });
      res.end(resource.bytes);
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const stores = createHttpManagedSessionStores({
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      sessionKey: SESSION_KEY,
      writerId: 'writer-1',
      writerToken: WRITER_TOKEN,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      const resources = stores.resourceStore as typeof stores.resourceStore & {
        releaseCommitted(refs: readonly ManagedSessionDurableRef[]): void;
      };
      const refs = await Promise.all(
        (
          [
            ['message', 'managed-message'],
            ['request', 'hosted-model-request'],
            ['usage', 'managed-hosted-model-usage-v2'],
          ] as const
        ).map(async ([id, kind]) => {
          const bytes = Buffer.from(`{"${id}":true}`);
          published.set(id, { kind, bytes });
          return resources.publish(kind, bytes, id);
        }),
      );
      resources.releaseCommitted(refs);

      for (const ref of refs)
        expect((await resources.read(ref)).toString('utf8')).toBe(
          `{"${ref.resourceId}":true}`,
        );
      expect(reads).toEqual(['request', 'usage']);
    } finally {
      await stores.stopLocal();
    }
  });

  it.each([
    ['digest mismatch', Buffer.from('tampered-bytes', 'utf8')],
    ['oversized body', Buffer.from('original-bytes-extra', 'utf8')],
  ])(
    'classifies readResource %s as ManagedSessionResourceUnreadableError',
    async (_label, servedBytes) => {
      const expected = Buffer.from('original-bytes', 'utf8');
      const ref: ManagedSessionDurableRef = {
        resourceId: 'res-corrupt-1',
        kind: 'managed-input',
        schemaVersion: 1,
        byteLength: expected.byteLength,
        digest: createHash('sha256').update(expected).digest('hex'),
      };
      const fetchFn = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        if (url.pathname.endsWith('/writers:acquire')) {
          return new Response(
            JSON.stringify({
              writerGeneration: 1,
              leaseUntil: Date.now() + 60_000,
              journalRevision: 0,
              committedSequence: 0,
              lastCommitDigest: null,
              activationEpoch: 0,
            }),
            {
              status: 200,
              headers: {
                'Cache-Control': 'no-store',
                'Content-Type': 'application/json',
              },
            },
          );
        }
        return new Response(servedBytes, {
          status: 200,
          headers: {
            'Cache-Control': 'no-store',
            'Content-Type': 'application/octet-stream',
            'X-Qwen-Resource-Kind': ref.kind,
            'X-Qwen-Resource-Schema-Version': String(ref.schemaVersion),
            'X-Qwen-Resource-Digest': ref.digest,
          },
        });
      });
      const stores = createHttpManagedSessionStores({
        baseUrl: 'http://127.0.0.1:9',
        sessionKey: SESSION_KEY,
        writerId: 'writer-1',
        writerToken: WRITER_TOKEN,
        fetchFn,
      });
      try {
        await stores.journalStore.open({ sessionKey: SESSION_KEY });
        await expect(stores.resourceStore.read(ref)).rejects.toThrow(
          ManagedSessionResourceUnreadableError,
        );
      } finally {
        await stores.stopLocal();
      }
    },
  );
});
