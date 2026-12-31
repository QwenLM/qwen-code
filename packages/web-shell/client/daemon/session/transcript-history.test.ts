/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonSessionClient,
  type DaemonSessionTranscriptPage,
} from '@qwen-code/sdk/daemon';
import {
  prefetchHistoryPage,
  readHistoryPage,
  type TranscriptHistory,
} from './transcript-history.js';

function setup() {
  const client = new DaemonClient({ baseUrl: 'http://daemon' });
  const session = new DaemonSessionClient({
    client,
    session: {
      sessionId: 'chat',
      workspaceCwd: '/work',
      attached: true,
      clientId: 'client',
    },
  });
  const history: TranscriptHistory = {
    sessionId: session.sessionId,
    beforeRecordId: 'recent',
    hasMore: true,
    loading: false,
    capacityReached: false,
    paginationError: false,
  };
  const page: DaemonSessionTranscriptPage = {
    v: 1,
    sessionId: session.sessionId,
    events: [],
    hasMore: false,
  };
  const raw = vi
    .spyOn(client, 'getSessionTranscriptPage')
    .mockResolvedValue(page);
  const read = vi.spyOn(session, 'getTranscriptPage');
  const hydrate = vi.spyOn(session, 'hydrateTranscriptPage');
  return { session, history, page, raw, read, hydrate };
}

describe('transcript history prefetch', () => {
  it.each(['pending', 'ready'])(
    'hydrates a %s page only on demand',
    async (state) => {
      const { session, history, page, raw, read, hydrate } = setup();
      const gate = Promise.withResolvers<DaemonSessionTranscriptPage>();
      raw.mockReturnValueOnce(gate.promise);
      prefetchHistoryPage(session, history, 0, 100, 'summary');
      if (state === 'ready') gate.resolve(page);
      await Promise.resolve();
      expect(raw).toHaveBeenCalledWith('chat', {
        beforeRecordId: 'recent',
        clientId: 'client',
        compactedReplayMode: 'summary',
        limit: 100,
      });
      expect(read).not.toHaveBeenCalled();
      expect(hydrate).not.toHaveBeenCalled();
      const result = readHistoryPage(session, history, 0, 100, 'summary');
      gate.resolve(page);
      await expect(result).resolves.toEqual(page);
      expect(raw).toHaveBeenCalledTimes(1);
      expect(hydrate).toHaveBeenCalledExactlyOnceWith(page);
    },
  );

  it.each(['failed', 'partial', 'replay error'])(
    'retries a %s page on demand',
    async (state) => {
      const { session, history, page, raw, read, hydrate } = setup();
      if (state === 'failed') raw.mockRejectedValueOnce(new Error('offline'));
      else if (state === 'partial')
        raw.mockResolvedValueOnce({ ...page, partial: true });
      else raw.mockResolvedValueOnce({ ...page, replayError: 'incomplete' });
      prefetchHistoryPage(session, history, 0, 100, 'full');
      await Promise.resolve();
      expect(raw).toHaveBeenCalledTimes(1);
      expect(hydrate).not.toHaveBeenCalled();
      await expect(
        readHistoryPage(session, history, 0, 100, 'full'),
      ).resolves.toEqual(page);
      expect(read).toHaveBeenCalledOnce();
      expect(raw).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    { capacityReached: true },
    { paginationError: true },
    { loading: true },
    { hasMore: false },
    { beforeRecordId: undefined },
    { sessionId: 'other' },
  ])('does not prefetch for %o', (changes) => {
    const { session, history, raw } = setup();
    prefetchHistoryPage(session, { ...history, ...changes }, 0, 100, 'full');
    expect(raw).not.toHaveBeenCalled();
  });

  it.each([40, 100])(
    'keeps on-demand paging for a custom size or older SDK (%i)',
    async (size) => {
      const { session, history, raw, read, page } = setup();
      if (size === 100) {
        Object.defineProperty(session, 'hydrateTranscriptPage', {
          value: undefined,
        });
        read.mockResolvedValue(page);
      }
      prefetchHistoryPage(session, history, 0, size, 'full');
      expect(raw).not.toHaveBeenCalled();
      await readHistoryPage(session, history, 0, size, 'full');
      expect(read).toHaveBeenCalledWith({
        beforeRecordId: 'recent',
        clientId: 'client',
        limit: size,
      });
    },
  );

  it.each([
    [100, 220],
    [40, 40],
  ])(
    'restores a saved position with page size %i using limit %i',
    async (size, limit) => {
      const { session, history, read } = setup();
      prefetchHistoryPage(session, history, 0, size, 'full');
      await readHistoryPage(session, history, 0, size, 'full', true);
      expect(read).toHaveBeenCalledWith({
        beforeRecordId: 'recent',
        clientId: 'client',
        limit,
      });
    },
  );

  it('reuses the same request until the pagination key changes', () => {
    const { session, history, raw } = setup();
    prefetchHistoryPage(session, history, 0, 100, 'full');
    prefetchHistoryPage(session, history, 0, 100, 'full');
    expect(raw).toHaveBeenCalledTimes(1);
    prefetchHistoryPage(session, history, 1, 100, 'full');
    expect(raw).toHaveBeenCalledTimes(2);
  });

  it('reads the new boundary after a trim and ignores the old request', async () => {
    const { session, history, raw } = setup();
    prefetchHistoryPage(session, history, 0, 100, 'full');
    history.beforeRecordId = 'retained';
    await readHistoryPage(session, history, 1, 100, 'full');
    expect(raw).toHaveBeenCalledTimes(2);
    expect(raw).toHaveBeenLastCalledWith('chat', {
      beforeRecordId: 'retained',
      clientId: 'client',
      limit: 100,
    });
  });
});
