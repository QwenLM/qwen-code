/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';

interface RecordedCall {
  url: string;
  method: string;
  body: string | null;
}

function recordingFetch(handler: (call: RecordedCall) => Response): {
  fetch: typeof globalThis.fetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchFn: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : null;
    const call: RecordedCall = { url, method, body };
    calls.push(call);
    return handler(call);
  };
  return { fetch: fetchFn, calls };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('WorkspaceDaemonClient session PR actions', () => {
  it('updateSessionPrBranch POSTs expectedHeadSha and validates returned PR', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        updated: true,
        message: 'Updating pull request branch.',
        pr: {
          number: 42,
          url: 'https://github.com/o/r/pull/42',
          state: 'open',
          activity: {
            observedAt: '2026-12-13T10:00:00Z',
            headSha: 'a'.repeat(40),
            mergeStateStatus: 'clean',
          },
        },
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const res = await client
      .workspaceByCwd('/work/secondary')
      .updateSessionPrBranch('s-1', 42, { expectedHeadSha: 'b'.repeat(40) });
    expect(calls[0]).toEqual({
      url: 'http://daemon/workspaces/%2Fwork%2Fsecondary/session/s-1/prs/42/update-branch',
      method: 'POST',
      body: JSON.stringify({ expectedHeadSha: 'b'.repeat(40) }),
    });
    expect(res.updated).toBe(true);
    expect(res.pr?.activity?.mergeStateStatus).toBe('clean');
  });

  it('updateSessionPrBranch accepts omitted refreshed PR and rejects wrong-number PR', async () => {
    const okFetch = recordingFetch(() =>
      jsonResponse(200, { updated: true, message: 'Updating.' }),
    );
    const okClient = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: okFetch.fetch,
    });
    expect(
      await okClient.workspaceById('ws-1').updateSessionPrBranch('s-1', 42),
    ).toEqual({ updated: true, message: 'Updating.' });

    const badFetch = recordingFetch(() =>
      jsonResponse(200, {
        updated: true,
        message: 'Updating.',
        pr: { number: 41, url: 'https://github.com/o/r/pull/41' },
      }),
    );
    const badClient = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: badFetch.fetch,
    });
    await expect(
      badClient.workspaceById('ws-1').updateSessionPrBranch('s-1', 42),
    ).rejects.toThrow('invalid PR branch update response');
  });

  it('listSessionPrBlockingReviews GETs active blocking reviews and guards fields', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        state: 'open',
        headSha: 'c'.repeat(40),
        viewerLogin: 'wenshao',
        truncated: true,
        reviews: [
          {
            id: '6311345541',
            author: 'reviewer-a',
            submittedAt: '2026-12-13T09:00:00Z',
            commitSha: 'a'.repeat(40),
            bodyExcerpt: 'Please fix lint',
          },
        ],
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const res = await client
      .workspaceByCwd('/work/app')
      .listSessionPrBlockingReviews('s-1', 42);
    expect(calls[0]).toEqual({
      url: 'http://daemon/workspaces/%2Fwork%2Fapp/session/s-1/prs/42/blocking-reviews',
      method: 'GET',
      body: null,
    });
    expect(res).toEqual({
      state: 'open',
      headSha: 'c'.repeat(40),
      viewerLogin: 'wenshao',
      truncated: true,
      reviews: [
        {
          id: '6311345541',
          author: 'reviewer-a',
          submittedAt: '2026-12-13T09:00:00Z',
          commitSha: 'a'.repeat(40),
          bodyExcerpt: 'Please fix lint',
        },
      ],
    });
  });

  it('listSessionPrBlockingReviews rejects malformed review ids', async () => {
    const { fetch } = recordingFetch(() =>
      jsonResponse(200, {
        state: 'open',
        reviews: [
          {
            id: 'PRR_not_numeric',
            author: 'bot',
            submittedAt: '2026-12-13T09:00:00Z',
          },
        ],
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.workspaceById('ws-1').listSessionPrBlockingReviews('s-1', 42),
    ).rejects.toThrow('invalid PR blocking reviews response');
  });

  it('dismissSessionPrReview POSTs message and validates response reviewId and pr', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        dismissed: true,
        reviewId: '6311345541',
        pr: {
          number: 42,
          url: 'https://github.com/o/r/pull/42',
          state: 'open',
          activity: {
            observedAt: '2026-12-13T10:05:00Z',
            reviewDecision: 'approved',
          },
        },
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const res = await client
      .workspaceByCwd('/work/app')
      .dismissSessionPrReview('s-1', 42, '6311345541', {
        message: 'Addressed in latest commit',
      });
    expect(calls[0]).toEqual({
      url: 'http://daemon/workspaces/%2Fwork%2Fapp/session/s-1/prs/42/reviews/6311345541/dismiss',
      method: 'POST',
      body: JSON.stringify({ message: 'Addressed in latest commit' }),
    });
    expect(res.dismissed).toBe(true);
    expect(res.pr?.activity?.reviewDecision).toBe('approved');
  });

  it('dismissSessionPrReview rejects non-numeric reviewId before sending HTTP', async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client
        .workspaceById('ws-1')
        .dismissSessionPrReview('s-1', 42, '../other', { message: 'Fixed' }),
    ).rejects.toThrow('reviewId must be a positive numeric GitHub review id');
    expect(calls).toHaveLength(0);
  });

  it('passes an explicit 60s timeout budget to updateSessionPrBranch and dismissSessionPrReview', async () => {
    const { fetch } = recordingFetch((call) =>
      call.url.endsWith('/update-branch')
        ? jsonResponse(200, { updated: true, message: 'Updating.' })
        : jsonResponse(200, { dismissed: true, reviewId: '6311345541' }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const reqSpy = vi.spyOn(client, 'workspaceJsonRequest');

    await client.workspaceById('ws-1').updateSessionPrBranch('s-1', 42);
    await client
      .workspaceById('ws-1')
      .dismissSessionPrReview('s-1', 42, '6311345541', { message: 'Fixed' });

    expect(reqSpy).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      '/session/s-1/prs/42/update-branch',
      expect.any(String),
      expect.objectContaining({ timeoutMs: 60_000 }),
    );
    expect(reqSpy).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      '/session/s-1/prs/42/reviews/6311345541/dismiss',
      expect.any(String),
      expect.objectContaining({ timeoutMs: 60_000 }),
    );
  });
});
