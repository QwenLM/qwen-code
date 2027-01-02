/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonSessionClient,
  type WorktreeRestoreProgress,
} from '../../src/daemon/index.js';

const cwd = '/repo +&/one';
const url = 'http://daemon/session/s%2F1/worktree-restore';

function setup(fetchTimeoutMs?: number) {
  let finish!: (response: Response) => void;
  const post = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValueOnce(post);
  const client = new DaemonClient({
    baseUrl: 'http://daemon',
    fetch,
    token: 'test',
    fetchTimeoutMs,
  });
  const onProgress = vi.fn<(progress: WorktreeRestoreProgress) => void>();
  return { client, fetch, onProgress, finish };
}

describe('worktree restore progress', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('correlates authenticated reads on HTTP and stops after restore', async () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => bytes.fill(0),
    });
    const { client, fetch, onProgress, finish } = setup();
    const progress = { stage: 'extracting', percent: 42 };
    fetch
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json(progress));
    const result = client.restoreWorktreeSession(
      's/1',
      { workspaceCwd: cwd, onProgress },
      'ui',
    );
    const operationId = '00000000-0000-4000-8000-000000000000';
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({
      cwd,
      operationId,
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(onProgress).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      `${url}/progress?${new URLSearchParams({ cwd, operationId })}`,
      expect.objectContaining({ method: 'GET' }),
    );
    const headers = new Headers(fetch.mock.calls[1]![1]?.headers);
    expect(headers.get('authorization')).toBe('Bearer test');
    expect(headers.get('x-qwen-client-id')).toBe('ui');
    await vi.advanceTimersByTimeAsync(500);
    expect(onProgress).toHaveBeenCalledWith(progress);
    finish(Response.json({ sessionId: 's/1' }));
    await expect(result).resolves.toEqual({ sessionId: 's/1' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('rejects invalid updates and forwards only known fields', async () => {
    const { client, fetch, onProgress, finish } = setup();
    const invalid = [
      null,
      {},
      { stage: 'unknown' },
      { stage: 'loading', percent: 0 },
      ...[-1, 101, 4.5, '9', null].map((percent) => ({
        stage: 'extracting',
        percent,
      })),
    ];
    const valid = [
      { stage: 'extracting' },
      { stage: 'extracting', percent: 0 },
      { stage: 'extracting', percent: 100 },
      { stage: 'verifying' },
    ];
    for (const value of invalid)
      fetch.mockResolvedValueOnce(Response.json(value));
    for (const value of valid) {
      fetch.mockResolvedValueOnce(Response.json({ ...value, extra: 'ignore' }));
    }
    const result = client.restoreWorktreeSession('s/1', {
      workspaceCwd: cwd,
      onProgress,
    });
    await vi.advanceTimersByTimeAsync((invalid.length + valid.length) * 500);
    expect(onProgress.mock.calls).toEqual(valid.map((value) => [value]));
    finish(Response.json({}));
    await result;
  });

  it('keeps the GET timeout active during body consumption', async () => {
    const { client: timed, fetch, onProgress, finish } = setup(100);
    fetch.mockImplementationOnce(
      async (_, init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener('abort', () =>
                controller.error(new Error('timeout')),
              );
            },
          }),
        ),
    );
    fetch.mockResolvedValueOnce(Response.json({ stage: 'links' }));
    const result = timed.restoreWorktreeSession('s/1', {
      workspaceCwd: cwd,
      onProgress,
      timeoutMs: 0,
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(onProgress).toHaveBeenCalledWith({ stage: 'links' });
    finish(Response.json({}));
    await result;
  });

  it('replaces extraction progress before hydrating replay even if the observer fails', async () => {
    const { client, fetch, onProgress, finish } = setup();
    const hydrate = vi
      .spyOn(DaemonSessionClient.prototype, 'hydrateReplaySnapshot')
      .mockResolvedValue(undefined);
    try {
      fetch.mockResolvedValueOnce(
        Response.json({ stage: 'extracting', percent: 42 }),
      );
      onProgress.mockImplementation(({ stage }) => {
        if (stage === 'loading') throw new Error('observer');
      });
      const result = DaemonSessionClient.restoreWorktree(client, 's/1', {
        workspaceCwd: cwd,
        onProgress,
      });
      await vi.advanceTimersByTimeAsync(500);
      finish(
        Response.json({
          sessionId: 's/1',
          workspaceCwd: cwd,
          compactedReplay: [],
          liveJournal: [],
        }),
      );
      await result;
      expect(onProgress.mock.calls).toEqual([
        [{ stage: 'extracting', percent: 42 }],
        [{ stage: 'loading' }],
      ]);
      expect(onProgress.mock.invocationCallOrder[1]).toBeLessThan(
        hydrate.mock.invocationCallOrder[0]!,
      );
    } finally {
      hydrate.mockRestore();
    }
  });

  it('clears a stale percentage once on missing samples and resumes on a valid stage', async () => {
    const { client, fetch, onProgress, finish } = setup();
    const extraction = { stage: 'extracting', percent: 42 };
    fetch
      .mockResolvedValueOnce(Response.json(extraction))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ stage: 'unknown' }))
      .mockResolvedValueOnce(Response.json({ stage: 'verifying' }));
    const result = client.restoreWorktreeSession('s/1', {
      workspaceCwd: cwd,
      onProgress,
    });
    await vi.advanceTimersByTimeAsync(2500);
    expect(onProgress.mock.calls).toEqual([
      [extraction],
      [{ stage: 'preparing' }],
      [{ stage: 'verifying' }],
    ]);
    finish(Response.json({}));
    await result;
  });

  it('keeps the legacy request without a workspace cwd', async () => {
    const { client, fetch, onProgress, finish } = setup();
    const result = client.restoreWorktreeSession('s/1', { onProgress });
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]![1]?.body).toBe('{}');
    finish(Response.json({}));
    await result;
  });

  it('isolates read and observer errors and stops polling an old daemon on 404', async () => {
    const { client, fetch, onProgress, finish } = setup();
    const cancel = vi.fn();
    fetch
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ stage: 'loading' }))
      .mockResolvedValueOnce(
        new Response(new ReadableStream({ cancel }), { status: 404 }),
      );
    onProgress.mockImplementation(() => {
      throw new Error('observer');
    });
    const result = client.restoreWorktreeSession('s/1', {
      workspaceCwd: cwd,
      onProgress,
    });
    await vi.advanceTimersByTimeAsync(4000);
    expect(onProgress.mock.calls).toEqual([
      [{ stage: 'loading' }],
      [{ stage: 'preparing' }],
    ]);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(cancel).toHaveBeenCalledOnce();
    finish(Response.json({ sessionId: 's/1' }));
    await expect(result).resolves.toEqual({ sessionId: 's/1' });
  });

  it.each(['cancel', 'failure'])(
    'does not overlap reads or deliver late progress on %s',
    async (reason) => {
      const { client, fetch, onProgress, finish } = setup();
      let reply!: (response: Response) => void;
      fetch.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            reply = resolve;
          }),
      );
      const ctrl = new AbortController();
      const result = client.restoreWorktreeSession('s/1', {
        workspaceCwd: cwd,
        onProgress,
        signal: ctrl.signal,
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(fetch).toHaveBeenCalledTimes(2);
      const signal = fetch.mock.calls[1]![1]?.signal;
      expect(signal?.aborted).toBe(false);
      if (reason === 'cancel') {
        ctrl.abort();
        expect(signal?.aborted).toBe(true);
      }
      finish(Response.json({ error: 'failed' }, { status: 500 }));
      await expect(result).rejects.toThrow();
      expect(signal?.aborted).toBe(true);
      reply(Response.json({ stage: 'loading' }));
      await vi.advanceTimersByTimeAsync(1000);
      expect(onProgress).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );
});
