/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createHttpManagedSessionStores,
  HTTP_MANAGED_SESSION_STORE_CONTRACT,
  ManagedSessionStoreHttpError,
} from './http-managed-session-store.js';

const SESSION_KEY = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId: 'session-deliverables-1',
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

describe('HttpManagedSessionStore deliverables client', () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  async function startServer(
    handler: (
      req: IncomingMessage,
      body: Buffer,
    ) => { status: number; json: unknown },
  ): Promise<string> {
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
      const result = handler(req, body);
      res.writeHead(result.status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(result.json));
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('records deliverables and streams binary content uploads', async () => {
    const requests: Array<{
      method: string | undefined;
      url: string | undefined;
      contentType: string | undefined;
      tenant: string | undefined;
      writerToken: string | undefined;
      body: Buffer;
    }> = [];
    const baseUrl = await startServer((req, body) => {
      requests.push({
        method: req.method,
        url: req.url,
        contentType: req.headers['content-type'],
        tenant: req.headers[
          HTTP_MANAGED_SESSION_STORE_CONTRACT.tenantHeader.toLowerCase()
        ] as string | undefined,
        writerToken: req.headers[
          HTTP_MANAGED_SESSION_STORE_CONTRACT.writerTokenHeader.toLowerCase()
        ] as string | undefined,
        body,
      });
      if (req.url?.includes('/deliverables:record')) {
        return {
          status: 200,
          json: {
            turnId: 'turn-1',
            deliverables: [
              {
                id: 'deliv_1',
                revision: 1,
                storage: 'workspace',
                content_status: 'none',
                workspace_path: 'reports/summary.pdf',
              },
            ],
          },
        };
      }
      return {
        status: 200,
        json: {
          deliverable: {
            id: 'deliv_1',
            revision: 1,
            storage: 'workspace',
            content_status: 'available',
            workspace_path: 'reports/summary.pdf',
            sha256: createHash('sha256').update(body).digest('hex'),
            size_bytes: body.byteLength,
            mime_type: 'application/pdf',
          },
        },
      };
    });

    const stores = createHttpManagedSessionStores({
      baseUrl,
      sessionKey: SESSION_KEY,
      writerId: 'writer-1',
      writerToken: WRITER_TOKEN,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      const recorded = await stores.deliverables!.recordDeliverables({
        promptId: 'prompt-1',
        deliverables: [
          {
            title: 'summary.pdf',
            kind: 'pdf',
            storage: 'workspace',
            source: 'tool',
            workspacePath: 'reports/summary.pdf',
            toolName: 'write_file',
            toolCallId: 'call-1',
          },
        ],
      });
      expect(recorded).toEqual({
        turnId: 'turn-1',
        deliverables: [
          {
            id: 'deliv_1',
            revision: 1,
            storage: 'workspace',
            content_status: 'none',
            workspace_path: 'reports/summary.pdf',
          },
        ],
      });

      const part1 = Buffer.from('%PDF-1.7\n');
      const part2 = Buffer.from('body-bytes');
      const expected = Buffer.concat([part1, part2]);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(part1);
          controller.enqueue(part2);
          controller.close();
        },
      });
      const uploaded = await stores.deliverables!.uploadDeliverableContent({
        deliverableId: 'deliv_1',
        body: stream,
        expectedRevision: 1,
        mimeType: 'application/pdf',
        provenance: {
          turnId: 'turn-1',
          source: 'hook',
          toolName: 'write_file',
          toolCallId: 'call:report/1',
          hookEventName: 'PostToolUse',
        },
      });
      expect(uploaded.content_status).toBe('available');
      expect(uploaded.size_bytes).toBe(expected.byteLength);
      expect(uploaded.sha256).toBe(
        createHash('sha256').update(expected).digest('hex'),
      );

      await stores.deliverables!.uploadDeliverableContent({
        deliverableId: 'deliv_1',
        body: expected,
        provenance: { turnId: 'turn-1', source: 'tool' },
      });

      expect(requests).toHaveLength(3);
      expect(requests[0]!.url).toBe(
        `/internal/managed-session-store/v1/sessions/${SESSION_KEY.sessionId}/deliverables:record`,
      );
      expect(requests[0]!.tenant).toBe(SESSION_KEY.tenantId);
      expect(requests[0]!.writerToken).toBe(WRITER_TOKEN);
      expect(JSON.parse(requests[0]!.body.toString('utf8'))).toMatchObject({
        workspaceId: SESSION_KEY.workspaceId,
        writerId: 'writer-1',
        writerGeneration: 1,
        promptId: 'prompt-1',
      });
      expect(requests[1]!.contentType).toBe('application/octet-stream');
      expect(requests[1]!.url).toContain(
        `/deliverables/deliv_1/content:upload?`,
      );
      expect(requests[1]!.url).toContain('expectedRevision=1');
      expect(requests[1]!.url).toContain('mimeType=application%2Fpdf');
      const query = new URL(requests[1]!.url!, baseUrl).searchParams;
      expect(Object.fromEntries(query)).toMatchObject({
        turnId: 'turn-1',
        source: 'hook',
        toolName: 'write_file',
        toolCallId: 'call:report/1',
        hookEventName: 'PostToolUse',
      });
      expect(requests[1]!.body.equals(expected)).toBe(true);
      const partialQuery = new URL(requests[2]!.url!, baseUrl).searchParams;
      expect(partialQuery.get('turnId')).toBe('turn-1');
      expect(partialQuery.get('source')).toBe('tool');
      expect(partialQuery.has('toolName')).toBe(false);
      expect(partialQuery.has('toolCallId')).toBe(false);
    } finally {
      await stores.stopLocal();
    }
  });

  it('surfaces HTTP 413 as ManagedSessionStoreHttpError on oversized uploads', async () => {
    const baseUrl = await startServer(() => ({
      status: 413,
      json: {
        error: {
          code: 'deliverable_content_too_large',
          message: 'Deliverable content exceeds maximum limit.',
        },
      },
    }));

    const stores = createHttpManagedSessionStores({
      baseUrl,
      sessionKey: SESSION_KEY,
      writerId: 'writer-1',
      writerToken: WRITER_TOKEN,
    });
    try {
      await stores.journalStore.open({ sessionKey: SESSION_KEY });
      await expect(
        stores.deliverables!.uploadDeliverableContent({
          deliverableId: 'deliv_oversized',
          body: Buffer.from('0123456789'),
          expectedRevision: 1,
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof ManagedSessionStoreHttpError &&
          error.status === 413 &&
          error.remoteCode === 'deliverable_content_too_large',
      );
    } finally {
      await stores.stopLocal();
    }
  });
});
