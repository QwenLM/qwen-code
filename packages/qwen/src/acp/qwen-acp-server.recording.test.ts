/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import { afterEach, expect, it, vi } from 'vitest';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

const sessionId = '4c8b15a9-f86e-45b2-8e4f-429f674349ea';
const filePath = `/private/${sessionId}.jsonl`;
const failure = new Error('disk full');

afterEach(disposeCreatedQwenAcpServers);

function setup(parentCapability?: string) {
  let current: object;
  const { server, live, emitManagerEvent, extNotification } =
    setupQwenAcpServer({
      parentCapability,
      getLiveConfig: () => current,
    });
  live.add(sessionId);
  const open = () => {
    const record = vi.fn(async () => 'saved');
    const store = {
      async acquireSessionWriter(options: {
        sessionId: string;
        filePath: string;
      }) {
        return { filePath: options.filePath, recordMessages: record };
      },
    };
    current = {
      getTranscriptStore: () => store,
      getActiveSessionTranscriptPath: () => filePath,
    };
    emitManagerEvent({ type: 'sessionOpened', sessionId });
    return { store, record };
  };
  return { server, open, extNotification };
}

it('preserves write results and warns once for the current transcript', async () => {
  const { open, extNotification } = setup('secret');
  const { store, record } = open();
  const writer = await store.acquireSessionWriter({ sessionId, filePath });
  await expect(writer.recordMessages()).resolves.toBe('saved');
  record.mockRejectedValue(failure);
  const other = await store.acquireSessionWriter({
    sessionId,
    filePath: '/agent.jsonl',
  });
  await expect(other.recordMessages()).rejects.toBe(failure);
  expect(extNotification).not.toHaveBeenCalled();

  await expect(writer.recordMessages()).rejects.toBe(failure);
  await expect(writer.recordMessages()).rejects.toBe(failure);
  expect(extNotification).toHaveBeenCalledExactlyOnceWith(
    CHILD_NOTIFICATIONS.recordingDegraded,
    { v: 1, sessionId, reason: 'write_failed' },
  );
});

it('keeps the write error and can warn later if delivery fails', async () => {
  const { open, extNotification } = setup('secret');
  const { store, record } = open();
  const writer = await store.acquireSessionWriter({ sessionId, filePath });
  record.mockRejectedValue(failure);
  extNotification.mockRejectedValueOnce(new Error('disconnected'));
  await expect(writer.recordMessages()).rejects.toBe(failure);
  await expect(writer.recordMessages()).rejects.toBe(failure);
  expect(extNotification).toHaveBeenCalledTimes(2);
});

it('ignores a retired writer after reopening the same ID and after disposal', async () => {
  const { open, extNotification, server } = setup('secret');
  const old = open();
  const stale = await old.store.acquireSessionWriter({ sessionId, filePath });
  old.record.mockRejectedValue(failure);
  const next = open();
  const writer = await next.store.acquireSessionWriter({ sessionId, filePath });
  next.record.mockRejectedValue(failure);
  await expect(stale.recordMessages()).rejects.toBe(failure);
  await server.dispose();
  await expect(writer.recordMessages()).rejects.toBe(failure);
  expect(extNotification).not.toHaveBeenCalled();
});

it('leaves standalone ACP recording alone', async () => {
  const { open, extNotification } = setup();
  const { store, record } = open();
  const writer = await store.acquireSessionWriter({ sessionId, filePath });
  expect(writer.recordMessages).toBe(record);
  expect(extNotification).not.toHaveBeenCalled();
});
