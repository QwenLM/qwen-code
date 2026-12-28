/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import {
  LocalJsonlManagedSessionJournalHandle,
  LocalJsonlManagedSessionJournalStore,
} from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type {
  ManagedSessionJournalHandle,
  ManagedSessionJournalStore,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';
import { HOSTED_STORE_PREFIX } from '../scratch-dir.js';

// An HTTP transport fixture, not a substitute for the Spring/MySQL slice.
export async function startHostedSessionStore(
  sessionId: string,
  options: { supportedStorageVersion?: 2 | 4 } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), HOSTED_STORE_PREFIX));
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId,
  };
  const transcriptPath = path.join(root, `${sessionId}.jsonl`);
  // This transport fixture retains the HTTP journal's native transaction shape.
  const journal: ManagedSessionJournalStore = {
    open: async (request) =>
      new LocalJsonlManagedSessionJournalHandle(
        await SessionWriterLease.acquire({
          runtimeBaseDir: root,
          sessionId,
          transcriptPath,
          takeoverPolicy: 'certified',
          lockSchema: { schemaVersion: 3, formatVersion: 1 },
        }),
        request.sessionKey,
        true,
      ),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const refs = new Map<string, ManagedSessionDurableRef>();
  const transactions: Array<Record<string, unknown>> = [];
  const failures: string[] = [];
  const pending = new Set<Promise<void>>();
  let handle: ManagedSessionJournalHandle | undefined;
  let writerToken: string | undefined;
  let writerId: string | undefined;
  let writerGeneration = 0;
  let seals = 0;
  let storageVersion = 1;
  const scan = () =>
    LocalJsonlManagedSessionJournalStore.read({
      transcriptPath,
      sessionKey,
      runtimeBaseDir: root,
    });
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const request = (async () => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      const prefix = `/internal/managed-session-store/v1/sessions/${sessionId}`;
      assert(
        url.pathname.startsWith(`${prefix}/`),
        `expected a path under ${prefix}/`,
      );
      assert.equal(req.headers['x-qwen-tenant-id'], sessionKey.tenantId);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(
        Buffer.concat(chunks).toString() || '{}',
      ) as Record<string, unknown>;
      assert.equal(
        body.workspaceId ?? url.searchParams.get('workspaceId'),
        sessionKey.workspaceId,
      );
      const route = url.pathname.slice(prefix.length);
      const json = (value: unknown) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(value));
      };
      if (route === '/writers:acquire') {
        if (handle) {
          res.statusCode = 409;
          json({
            error: { code: 'writer_busy', message: 'writer still attached' },
          });
          return;
        }
        writerToken = String(req.headers['x-qwen-managed-writer-token']);
        writerId = String(body.writerId);
        handle = await journal.open({ sessionKey });
        writerGeneration++;
      } else {
        // Compare without echoing either token into the failure.
        assert(
          req.headers['x-qwen-managed-writer-token'] === writerToken,
          handle
            ? 'the writer token does not match the attached writer'
            : 'no writer is attached',
        );
      }
      const current = await scan();
      const head = {
        writerGeneration,
        journalRevision: transactions.length,
        committedSequence: current.committed,
        lastCommitDigest: current.lastMarkerDigest,
        activationEpoch: current.activation?.epoch ?? 0,
      };
      if (route === '/writers:acquire' || route === '/writers:renew') {
        json({
          ...head,
          leaseUntil: Date.now() + Number(body.leaseMillis),
          supportedStorageVersion: options.supportedStorageVersion ?? 2,
        });
      } else if (route === '/user-messages:claim') {
        assert.equal(req.method, 'POST');
        assert(handle);
        assert.equal(body.writerId, writerId);
        assert.equal(body.writerGeneration, writerGeneration);
        json([]);
      } else if (route === '/execution:authorize') {
        assert.equal(req.method, 'POST');
        assert(handle);
        assert.equal(body.writerId, writerId);
        assert.equal(body.writerGeneration, writerGeneration);
        json({ authorized: true });
      } else if (route === '/approval:query') {
        assert.equal(req.method, 'POST');
        assert(handle);
        assert.equal(body.writerId, writerId);
        assert.equal(body.writerGeneration, writerGeneration);
        json({ mode: 'default', revision: 0 });
      } else if (route === '/restore') {
        json({
          ...head,
          state: 'ACTIVE',
          storageVersion,
          latestCheckpointResourceId: null,
          compactedThroughRevision: 0,
          recoveryStatus: 'READY',
          recoveryDetailCode: null,
        });
      } else if (
        route === '/transactions:commit' ||
        route === '/transactions:commit-v2'
      ) {
        assert(handle);
        assert.equal(body.writerGeneration, writerGeneration);
        assert.equal(body.expectedJournalRevision, transactions.length);
        assert.equal(body.expectedCommittedSequence, current.committed);
        for (const resource of body.resources as Array<
          ManagedSessionDurableRef & { bytesBase64?: string }
        >) {
          if (resource.bytesBase64 !== undefined) {
            const local = await resources.publish(
              resource.kind,
              Buffer.from(resource.bytesBase64, 'base64'),
            );
            assert.equal(local.digest, resource.digest);
            assert.equal(local.byteLength, resource.byteLength);
            refs.set(resource.resourceId, local);
          } else {
            assert(refs.has(resource.resourceId));
          }
        }
        const bytes = Buffer.from(String(body.recordBytesBase64), 'base64');
        assert.equal(
          createHash('sha256').update(bytes).digest('hex'),
          body.recordDigest,
        );
        await handle.appendTransaction(
          bytes
            .toString()
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line) as unknown),
        );
        const committed = await scan();
        assert.equal(committed.uncommitted, 0);
        assert.equal(committed.committed, body.lastSequence);
        assert.equal(committed.lastMarkerDigest, body.commitDigest);
        transactions.push({
          ...body,
          journalRevision: transactions.length + 1,
          byteLength: bytes.length,
          recordEncoding: 'identity',
        });
        if (options.supportedStorageVersion === 4) {
          const kinds = (body.resources as ManagedSessionDurableRef[]).map(
            (resource) => resource.kind,
          );
          if (kinds.includes('managed-execution-diagnostics'))
            storageVersion = 4;
          else if (
            kinds.some((kind) =>
              [
                'managed-hosted-model-usage-v2',
                'managed-hook-model-usage-v2',
                'managed-session-model-stats',
              ].includes(kind),
            )
          )
            storageVersion = Math.max(storageVersion, 3);
        }
        json({
          ...body,
          journalRevision: transactions.length,
          committedSequence: committed.committed,
        });
      } else if (route === '/transactions') {
        const after = Number(url.searchParams.get('afterRevision'));
        const page = transactions.slice(after, after + 100);
        json({
          transactions: page,
          nextRevision: after + page.length,
          hasMore: after + page.length < transactions.length,
        });
      } else if (route === '/resources:read-batch') {
        assert.equal(req.method, 'POST');
        const resourceIds = body.resourceIds as string[];
        assert(Array.isArray(resourceIds) && resourceIds.length > 0);
        const rows = [];
        for (const id of resourceIds) {
          const ref = refs.get(id);
          assert(ref);
          const bytes = await resources.read(ref);
          rows.push({
            resourceId: id,
            kind: ref.kind,
            schemaVersion: ref.schemaVersion,
            byteLength: ref.byteLength,
            digest: ref.digest,
            bytes: bytes.toString('base64'),
          });
        }
        json(rows);
      } else if (route.startsWith('/resources/')) {
        const ref = refs.get(route.slice('/resources/'.length));
        assert(ref);
        res.setHeader('X-Qwen-Resource-Kind', ref.kind);
        res.setHeader('X-Qwen-Resource-Schema-Version', ref.schemaVersion);
        res.setHeader('X-Qwen-Resource-Digest', ref.digest);
        res.end(await resources.read(ref));
      } else if (route === '/writers:seal') {
        assert(handle);
        await handle.abort();
        handle = undefined;
        seals++;
        json({ writerGeneration, state: 'SEALED' });
      } else {
        throw new Error(`Unexpected Store route: ${route}`);
      }
    })().catch((error: unknown) => {
      // Name the request, so that a failure shows which call went wrong.
      failures.push(`${req.method} ${req.url}: ${String(error)}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { code: 'fixture_error', message: String(error) },
        }),
      );
    });
    pending.add(request);
    void request.then(() => pending.delete(request));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    sessionKey,
    scan,
    async publishInstructions(text: string) {
      const ref = await resources.publish(
        'managed-agent-instructions',
        Buffer.from(text),
      );
      refs.set(ref.resourceId, ref);
      return ref;
    },
    readResource: (ref: ManagedSessionDurableRef) => {
      const local = refs.get(ref.resourceId);
      assert(local);
      return resources.read(local);
    },
    failures,
    get seals() {
      return seals;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all(pending);
      await handle?.abort();
      handle = undefined;
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
