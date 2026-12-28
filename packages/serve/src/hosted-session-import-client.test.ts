/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createHostedSessionImportByteSource } from './hosted-session-import-client.js';
import {
  TEST_PRESIGNED_URL,
  TEST_TENANT_ID,
} from './hosted-session-import.test-helper.js';

describe('Hosted Harness JSONL session import byte source', () => {
  it('rejects under-length full streams, truncated 206 Content-Range headers, and short 206 bodies', async () => {
    const shortFull = createHostedSessionImportByteSource({
      presignedUrl: new URL(TEST_PRESIGNED_URL),
      byteLength: 100,
      tenantId: TEST_TENANT_ID,
      claimGeneration: 1,
      retryDelayMs: 5,
      fetchFn: async () => new Response(new Uint8Array(60), { status: 200 }),
    });
    await expect(
      (async () => {
        for await (const _chunk of await shortFull.openStream()) {
          // drain
        }
      })(),
    ).rejects.toMatchObject({ remoteCode: 'source_length_mismatch' });

    const shortRangeHeader = createHostedSessionImportByteSource({
      presignedUrl: new URL(TEST_PRESIGNED_URL),
      byteLength: 100,
      tenantId: TEST_TENANT_ID,
      claimGeneration: 1,
      retryDelayMs: 5,
      fetchFn: async () =>
        new Response(new Uint8Array(60), {
          status: 206,
          headers: { 'content-range': 'bytes 0-59/60' },
        }),
    });
    await expect(shortRangeHeader.readRange!(0, 100)).rejects.toMatchObject({
      remoteCode: 'source_length_mismatch',
    });

    const shortRangeBody = createHostedSessionImportByteSource({
      presignedUrl: new URL(TEST_PRESIGNED_URL),
      byteLength: 100,
      tenantId: TEST_TENANT_ID,
      claimGeneration: 1,
      retryDelayMs: 5,
      fetchFn: async () =>
        new Response(new Uint8Array(60), {
          status: 206,
          headers: { 'content-range': 'bytes 0-99/100' },
        }),
    });
    await expect(shortRangeBody.readRange!(0, 100)).rejects.toMatchObject({
      remoteCode: 'source_length_mismatch',
    });

    // Legitimate clamped end-of-object 206 range still succeeds.
    const clampedTail = createHostedSessionImportByteSource({
      presignedUrl: new URL(TEST_PRESIGNED_URL),
      byteLength: 100,
      tenantId: TEST_TENANT_ID,
      claimGeneration: 1,
      fetchFn: async () =>
        new Response(new Uint8Array(10).fill(0x7a), {
          status: 206,
          headers: { 'content-range': 'bytes 90-99/100' },
        }),
    });
    const tail = await clampedTail.readRange!(90, 20);
    expect(tail.byteLength).toBe(10);
  });

  it('streams active responses longer than requestTimeoutMs without aborting mid-body', async () => {
    const payload = Buffer.alloc(4096, 0x61);
    const slowServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      let offset = 0;
      const sendNext = () => {
        if (res.destroyed) return;
        if (offset >= payload.byteLength) {
          res.end();
          return;
        }
        res.write(payload.subarray(offset, offset + 256));
        offset += 256;
        setTimeout(sendNext, 15);
      };
      sendNext();
    });
    await new Promise<void>((resolve) =>
      slowServer.listen(0, '127.0.0.1', resolve),
    );
    try {
      const slowUrl = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}/slow.jsonl`;
      const slowSource = createHostedSessionImportByteSource({
        presignedUrl: new URL(slowUrl),
        byteLength: payload.byteLength,
        tenantId: TEST_TENANT_ID,
        claimGeneration: 1,
        requestTimeoutMs: 80,
      });
      const chunks: Buffer[] = [];
      for await (const chunk of await slowSource.openStream()) {
        chunks.push(Buffer.from(chunk));
      }
      expect(Buffer.concat(chunks)).toEqual(payload);
    } finally {
      slowServer.closeAllConnections();
      await new Promise((resolve) => slowServer.close(resolve));
    }
  });
});
