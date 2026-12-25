/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  postSessionPrRecord,
  type ManagedCreatedSessionPrItem,
  type SessionPrRecordClient,
} from './managed-session-pr-record.js';

describe('postSessionPrRecord', () => {
  const samplePrs: ManagedCreatedSessionPrItem[] = [
    {
      number: 42,
      url: 'https://github.com/org/repo/pull/42',
      state: 'open',
      headRefName: 'feat/42',
    },
  ];

  function makeClient(): {
    client: SessionPrRecordClient;
    ensureWriter: ReturnType<typeof vi.fn>;
    json: ReturnType<typeof vi.fn>;
  } {
    const ensureWriter = vi.fn().mockResolvedValue(undefined);
    const json = vi.fn().mockResolvedValue({ prs: samplePrs });
    const client: SessionPrRecordClient = {
      sessionKey: { workspaceId: 'ws-1' },
      writerId: 'writer-1',
      ensureWriter,
      requireGrant: () => ({ writerGeneration: 7 }),
      json,
    };
    return { client, ensureWriter, json };
  }

  it('skips network calls when prs is empty', async () => {
    const { client, ensureWriter, json } = makeClient();
    await postSessionPrRecord(client, { prs: [] });
    expect(ensureWriter).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
  });

  it('posts workspaceId, writerId, writerGeneration, and prs to /prs:record', async () => {
    const { client, ensureWriter, json } = makeClient();
    const controller = new AbortController();
    await postSessionPrRecord(client, {
      prs: samplePrs,
      signal: controller.signal,
    });
    expect(ensureWriter).toHaveBeenCalledOnce();
    expect(json).toHaveBeenCalledWith(
      '/prs:record',
      'POST',
      {
        workspaceId: 'ws-1',
        writerId: 'writer-1',
        writerGeneration: 7,
        prs: samplePrs,
      },
      undefined,
      undefined,
      controller.signal,
    );
  });

  it('aborts before calling ensureWriter when signal is already aborted', async () => {
    const { client, ensureWriter, json } = makeClient();
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      postSessionPrRecord(client, {
        prs: samplePrs,
        signal: controller.signal,
      }),
    ).rejects.toThrow('cancelled');
    expect(ensureWriter).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
  });

  it('propagates HTTP/transport errors from json()', async () => {
    const { client, json } = makeClient();
    json.mockRejectedValueOnce(new Error('HTTP 409 conflict'));
    await expect(
      postSessionPrRecord(client, { prs: samplePrs }),
    ).rejects.toThrow('HTTP 409 conflict');
  });
});
